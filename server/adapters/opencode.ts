import { lstat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Project } from '@sessiongraph/core/types';
import { summarizeMessages, type RawMessage } from '../opencode';
import { extractContent } from '../search';
import { blankSession, digest, identity, project } from './common';
import type { Candidate, ImportedMessage, SessionAdapter } from './types';
import { opencodeEvents } from './opencode-events';
import { messageMetadata, openCodeUsage, sessionUsage, tokenCount } from '../usage';
import { recordedAttachments } from './attachments';
import { todoInput } from '../todos';
import { dataPath } from './harness-paths';
import { sourceEnv, sourcePath } from '../source-paths';
import { columns, historyRows, optionalJSON, sqliteJSON } from './sqlite-histories';
import { hasTable, sqliteRevision, withLargeSqliteSnapshot } from './sqlite-snapshot';
import { object, text, time, type Raw } from './local-files';
import { openCodeV1Message } from './opencode-v1';
import { iterate } from '../sqlite';
import { HISTORY_RECORD_BYTES, HISTORY_SNAPSHOT_BYTES } from '../history-limits';
import { cachedMetadata, rememberMetadata } from '../discovery-cache';

export function openCodeMessage(raw: RawMessage, sessionID: string): ImportedMessage {
  const content = extractContent([raw], true), detail = summarizeMessages(sessionID, [raw], null);
  const message: ImportedMessage = { id: raw.id, time: raw.time?.created || 0, role: raw.type === 'user' ? 'user' : raw.type === 'assistant' ? 'assistant' : 'system',
    fragments: content.fragments, files: detail.files, tools: detail.tools.map(tool => tool.name), snapshots: detail.snapshotSteps, partial: content.truncated };
  message.metadata = messageMetadata({ ...raw, stopReason: raw.finish });
  message.attachments = recordedAttachments(((raw as any).files || []).map((file: Raw) => ({ type: 'file', ...file })));
  if (raw.type === 'assistant') message.usage = openCodeUsage(raw.tokens, raw.cost, raw.id);
  if (detail.locations.length) message.locations = detail.locations;
  message.events = opencodeEvents(raw, message);
  return message;
}

const PAGE = 60;
const PAGE_TARGET_BYTES = 8_000_000;
const MAX_JSON = HISTORY_RECORD_BYTES;
type Schema = { version: '1' | '2'; session: string; message: string; part?: string; nullablePosition: boolean };
const sessionFields = ['id', 'project_id', 'parent_id', 'fork_session_id', 'directory', 'title', 'time_created', 'time_updated', 'time_archived',
  'model', 'agent', 'cost', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write', 'idle_outcome',
  'fork_boundary', 'summary_additions', 'summary_deletions', 'summary_files'];

/** OpenCode uses XDG data paths on every OS, including macOS and Windows. */
export async function openCodeDatabases(): Promise<string[]> {
  const override = sourcePath('opencode') || sourceEnv().SESSIONGRAPH_OPENCODE_HISTORY_DIR || sourceEnv().OPENCODE_DB;
  const root = override || dataPath('opencode');
  try {
    const info = await lstat(root);
    if (info.isFile()) return [root];
    if (!info.isDirectory()) return [];
    const files = (await readdir(root)).filter(name => /^opencode(?:[-.][\w.-]+)?\.db$/.test(name)).sort((a, b) => a === 'opencode.db' ? -1 : b === 'opencode.db' ? 1 : a.localeCompare(b));
    const paths: string[] = [];
    for (const file of files) { const path = join(root, file); if ((await lstat(path)).isFile()) paths.push(path); }
    return paths;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

const snapshotSchemas = new WeakMap<DatabaseSync, Schema[]>();
function schemas(db: DatabaseSync): Schema[] {
  const cached = snapshotSchemas.get(db);
  if (cached) return cached;
  const result: Schema[] = [];
  for (const version of ['2', '1'] as const) {
    const session = version === '2' ? 'session_v2' : 'session', message = version === '2' ? 'session_message' : 'message', part = version === '2' ? 'session_part' : 'part';
    if (!hasTable(db, session)) continue;
    for (const [table, required] of [[session, ['id', 'time_created', 'time_updated']], [message, ['id', 'session_id', 'data', 'time_created', ...(version === '2' ? ['type', 'seq'] : [])]]] as const) {
      const names = columns(db, table);
      if (required.some(name => !names.has(name))) throw new Error('Unsupported OpenCode database schema.');
    }
    if (hasTable(db, part)) {
      const names = columns(db, part);
      if (['message_id', 'data', version === '2' ? 'ordinal' : 'id'].some(name => !names.has(name))) throw new Error('Unsupported OpenCode part schema.');
    } else if (version === '1') throw new Error('OpenCode V1 parts are unavailable.');
    const position = version === '2' ? 'seq' : 'time_created';
    const nullablePosition = !db.prepare(`PRAGMA table_info("${message}")`).all().find(row => row.name === position)?.notnull;
    result.push({ version, session, message, part: hasTable(db, part) ? part : undefined, nullablePosition });
  }
  if (!result.length) throw new Error('Unsupported OpenCode database schema.');
  snapshotSchemas.set(db, result);
  return result;
}

/**
 * OpenCode V2 is event-sourced: each durable session event applies its
 * projections (messages, parts, session row) and advances that session's
 * `event_sequence.seq` in one immediate transaction, including transfers and
 * the V1 migration. The sequence is therefore an exact change marker that costs
 * one small table read instead of aggregating every message and part row.
 */
function eventSequences(db: DatabaseSync): Map<string, unknown> | undefined {
  if (!hasTable(db, 'event_sequence')) return undefined;
  const names = columns(db, 'event_sequence');
  if (!names.has('aggregate_id') || !names.has('seq')) return undefined;
  const result = new Map<string, unknown>();
  for (const row of iterate(db, 'SELECT aggregate_id, seq FROM event_sequence')) result.set(text(row.aggregate_id), row.seq);
  return result;
}

/**
 * Per-session fallback marker: row counts and latest update time of the
 * session's own messages and parts, read through their session_id indexes.
 * Only sessions without an event sequence pay for it (V1 or pre-event V2).
 */
function contentRevision(db: DatabaseSync, schema: Schema) {
  const queries = [schema.message, schema.part].filter((table): table is string => Boolean(table)).flatMap(table => {
    const names = columns(db, table);
    if (!names.has('session_id')) return [];
    return [db.prepare(`SELECT COUNT(*) AS count, ${names.has('time_updated') ? 'MAX(time_updated)' : 'NULL'} AS updated FROM "${table}" WHERE session_id=?`)];
  });
  return (id: string) => queries.flatMap(query => { const row = query.get(id); return [row?.count, row?.updated]; });
}

function discoverDatabase(db: DatabaseSync, path: string, snapshot: string) {
  const sessions = new Map<string, Candidate>(), projects = new Map<string, Project>(), errors: string[] = [];
  const seen = new Set<string>();
  if (hasTable(db, 'project')) {
    for (const row of historyRows(db, 'project', ['id', 'name', 'worktree', 'sandboxes'], undefined, 'id')) {
      try {
        const p = project('opencode', text(row.worktree)), sandboxes = optionalJSON(row.sandboxes);
        p.id = identity('opencode', text(row.id)); p.name = text(row.name) || p.name;
        p.worktrees = Array.isArray(sandboxes) ? sandboxes.filter(value => typeof value === 'string') : [];
        projects.set(p.id, p);
      } catch { errors.push('OpenCode: Skipped unreadable project metadata.'); }
    }
  }
  // A migrated V2 row wins over the retained V1 row with the same native identity.
  const sequences = eventSequences(db);
  for (const schema of schemas(db)) {
    const content = contentRevision(db, schema);
    const todoTable = schema.version === '2' && hasTable(db, 'todo_v2') ? 'todo_v2' : 'todo';
    const todoColumns = hasTable(db, todoTable) ? columns(db, todoTable) : new Set<string>();
    const readTodos = ['session_id', 'content', 'status', 'position'].every(name => todoColumns.has(name));
    const revision = (nativeID: string) => schema.version === '2' && sequences?.has(nativeID) ? ['events', sequences.get(nativeID)] : ['content', ...content(nativeID)];
    // Only V2 event projections have a reliable per-session sequence. Fork
    // boundaries also depend on the parent; recheck them on each new snapshot.
    type Saved = { stamp: string; candidate: Candidate };
    const cache = schema.version === '2' && sequences;
    const prior = cache ? new Map(cachedMetadata<[string, Saved][]>('events:9', path)) : undefined;
    const stamps = new Map<string, string>(), changed: string[] = [];
    const projectVersion = digest([Array.from(projects.keys()), todoTable, readTodos]);
    // Todos and the session header can change without advancing the message
    // sequence. Read the small projections together, including removed todos.
    const plans = new Map<string, Raw[]>();
    if (readTodos) for (const { session_id, ...todo } of historyRows(db, todoTable, ['session_id', 'content', 'status', 'priority'], undefined, 'position')) {
      const id = text(session_id);
      if (!plans.has(id)) plans.set(id, []);
      plans.get(id)!.push(todo);
    }
    const available = columns(db, schema.session);
    const fields = sessionFields.filter(name => available.has(name));
    const header = fields.map(name => `CASE WHEN length(CAST("${name}" AS BLOB))>${MAX_JSON} THEN NULL ELSE "${name}" END AS "${name}"`);
    if (cache) for (const row of iterate(db, `SELECT ${header.join(',')} FROM session_v2 ORDER BY id`)) {
      const native = text(row.id), saved = prior?.get(native);
      if (!native || native.length > 512) { errors.push('OpenCode: Skipped invalid session metadata.'); continue; }
      const stamp = digest([projectVersion, cache.get(native), row, plans.get(native)]);
      stamps.set(native, stamp);
      if (!saved || saved.stamp !== stamp || !cache.has(native) || saved.candidate.session.forkID) {
        changed.push(native);
        continue;
      }
      const c = saved.candidate;
      c.locator.snapshot = snapshot;
      if (!projects.has(c.session.projectID)) {
        const p = project('opencode', c.session.directory);
        projects.set(p.id, p);
      }
      sessions.set(c.session.id, c);
      seen.add(c.session.id);
    }
    for (const row of historyRows(db, schema.session, sessionFields, cache ? ['id', changed] : undefined, 'id')) {
      const nativeID = text(row.id), id = identity('opencode', nativeID);
      if (seen.has(id)) continue;
      seen.add(id);
      if (!nativeID || nativeID.length > 512 || !time(row.time_created)) { errors.push('OpenCode: Skipped invalid session metadata.'); continue; }
      const session = { ...blankSession('opencode', nativeID, text(row.directory)), title: text(row.title) || 'Untitled session',
        created: time(row.time_created), updated: time(row.time_updated) || time(row.time_created), archived: Boolean(row.time_archived),
        parentID: text(row.parent_id) ? identity('opencode', text(row.parent_id)) : undefined,
        forkID: text(row.fork_session_id) ? identity('opencode', text(row.fork_session_id)) : undefined };
      try {
        const model = object(optionalJSON(row.model));
        session.model = text(model.id) || 'Unknown model'; session.provider = text(model.providerID);
        session.agent = text(row.agent) || 'build'; session.outcome = text(row.idle_outcome) || undefined;
        if (schema.version === '1') {
          // V1 has no session model column. Inspect only the latest message's
          // structured metadata, without loading its parts during discovery.
          const valid = `length(CAST(data AS BLOB))<=${MAX_JSON} AND json_valid(data)`;
          const latest = db.prepare(`SELECT
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.modelID'),1,256) END AS model,
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.providerID'),1,256) END AS provider,
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.model.modelID'),1,256) END AS user_model,
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.model.providerID'),1,256) END AS user_provider,
            CASE WHEN ${valid} THEN substr(json_extract(data,'$.agent'),1,256) END AS agent
            FROM message WHERE session_id=? ORDER BY time_created DESC, id DESC LIMIT 1`).get(nativeID);
          session.model = text(latest?.model || latest?.user_model) || session.model;
          session.provider = text(latest?.provider || latest?.user_provider);
          session.agent = text(latest?.agent) || session.agent;
        }
        if (schema.version === '2') {
          session.usage = sessionUsage(openCodeUsage({ input: row.tokens_input, output: row.tokens_output, reasoning: row.tokens_reasoning,
            cache: { read: row.tokens_cache_read, write: row.tokens_cache_write } }, row.cost));
          session.tokens = session.usage?.total ?? null; session.cost = session.usage?.cost ?? null;
        }
        const diff = { additions: tokenCount(row.summary_additions), deletions: tokenCount(row.summary_deletions), files: tokenCount(row.summary_files) };
        if (Object.values(diff).some(value => value !== null)) Object.assign(session, { diff });
        const todos = readTodos ? todoInput(JSON.stringify({ todos: plans.get(nativeID) ?? [] }))?.items : undefined;
        const boundary = object(optionalJSON(row.fork_boundary));
        let inheritedThrough: number | undefined;
        if (schema.version === '2' && row.fork_session_id && ['before', 'through'].includes(boundary.type) && text(boundary.messageID)) {
          const parent = db.prepare('SELECT seq FROM session_message WHERE session_id=? AND id=?').get(text(row.fork_session_id), boundary.messageID);
          if (typeof parent?.seq === 'number') inheritedThrough = parent.seq - (boundary.type === 'before' ? 1 : 0);
        }
        const nativeProject = identity('opencode', text(row.project_id));
        const p = projects.get(nativeProject) || project('opencode', session.directory);
        session.projectID = p.id; projects.set(p.id, p);
        const inputs = [9, schema.version, row, revision(nativeID), todos];
        if (row.fork_session_id) inputs.push(inheritedThrough);
        sessions.set(id, { session, todos, revision: digest(inputs),
          locator: { path, snapshot, version: schema.version, ...(inheritedThrough !== undefined ? { inheritedThrough: String(inheritedThrough), forkBoundary: JSON.stringify(boundary) } : {}) } });
      } catch { errors.push('OpenCode: Skipped unreadable session metadata.'); }
    }
    if (cache && !errors.length) {
      const records = [...sessions.values()].map(c => [c.session.nativeID!, { candidate: c, stamp: stamps.get(c.session.nativeID!) }]);
      if (changed.length || prior?.size !== records.length) rememberMetadata('events:9', path, records);
    }
  }
  return { sessions: [...sessions.values()], projects: [...projects.values()], warnings: [], errors };
}

/** Fetch a page's related rows together. If a page has large outputs or
 * attachments, switch to one message at a time to bound retained payloads. */
function relatedRows(db: DatabaseSync, sql: string, args: string[], ids: string[]) {
  const query = db.prepare(sql);
  const read = (keys: string[], limit: number) => {
    const rows = new Map<string, Raw[]>();
    let bytes = 0;
    for (const row of query.iterate(...args, JSON.stringify(keys))) {
      bytes += typeof row.data === 'string' ? Buffer.byteLength(row.data) : row.data instanceof Uint8Array ? row.data.byteLength : 0;
      if (bytes > limit) return;
      const id = text(row.message_id);
      if (!rows.has(id)) rows.set(id, []);
      rows.get(id)!.push(row);
    }
    return rows;
  };
  const batch = read(ids, PAGE_TARGET_BYTES);
  return (id: string) => {
    const result = batch ?? read([id], HISTORY_SNAPSHOT_BYTES);
    if (!result) throw new Error('OpenCode history page exceeds the 512 MB safety limit.');
    return result.get(id) ?? [];
  };
}

export const opencodeAdapter: SessionAdapter = {
  id: 'opencode', name: 'OpenCode', description: 'Local SQLite history · V1 and V2',
  capabilities: { history: true, forks: true, children: true, files: true },
  async changeMarker() { return (await openCodeDatabases()).map(sqliteRevision).join(':'); },
  async detect() { return (await openCodeDatabases()).length > 0; },
  async discover() {
    const sessions = new Map<string, Candidate>(), projects = new Map<string, ReturnType<typeof project>>(), errors: string[] = [];
    for (const path of await openCodeDatabases()) {
      try {
        const found = await withLargeSqliteSnapshot(path, (db, snapshot) => discoverDatabase(db, path, snapshot));
        for (const candidate of found.sessions) {
          const previous = sessions.get(candidate.session.id);
          if (!previous || candidate.locator.version > previous.locator.version ||
            candidate.locator.version === previous.locator.version && candidate.session.updated > previous.session.updated) sessions.set(candidate.session.id, candidate);
        }
        for (const p of found.projects) projects.set(p.id, p);
        errors.push(...found.errors);
      } catch (error) { errors.push(`OpenCode: ${error instanceof Error ? error.message : 'Could not read a history database.'}`); }
    }
    return { sessions: [...sessions.values()], projects: [...projects.values()], warnings: [], errors: [...new Set(errors)] };
  },
  async read(candidate, cursor) {
    const boundary = cursor && /^(null|-?\d+):([\s\S]+)$/.exec(cursor);
    if (cursor && (!boundary || boundary[1] !== 'null' && !Number.isSafeInteger(Number(boundary[1])))) throw new Error('Invalid OpenCode history cursor.');
    return withLargeSqliteSnapshot(candidate.locator.path, db => {
      const schema = schemas(db).find(value => value.version === candidate.locator.version);
      if (!schema) throw new Error('OpenCode history schema changed.');
      const data = `CASE WHEN length(CAST(data AS BLOB))<=${MAX_JSON} THEN data END AS data`;
      const messages: ImportedMessage[] = [];
      const position = schema.version === '2' ? 'seq' : 'time_created';
      // SQLite sorts missing positions last, but a tuple comparison with
      // NULL never succeeds. Older exports can have an entire untimed tail.
      const after = !boundary ? '' : boundary[1] === 'null' ? `AND ${position} IS NULL AND id < ?`
        : `AND ((${position}, id) < (?, ?)${schema.nullablePosition ? ` OR ${position} IS NULL` : ''})`;
      const params = !boundary ? [] : boundary[1] === 'null' ? [boundary[2]] : [Number(boundary[1]), boundary[2]];
      let bytes = 0, more = false, last: string | undefined;
      const page: Raw[] = [];
      for (const row of iterate(db, `SELECT id, time_created, ${schema.version === '2' ? 'type, seq' : 'NULL AS type'}, ${data}
        FROM "${schema.message}" WHERE session_id=? ${after}
        ORDER BY ${position} DESC, id DESC LIMIT ${PAGE + 1}`,
      candidate.session.nativeID!, ...params)) {
        if (page.length >= PAGE || bytes >= PAGE_TARGET_BYTES) { more = true; break; }
        if (typeof row.data !== 'string') throw new Error('OpenCode history contains a missing or oversized JSON field (64 MB safety limit).');
        page.push(row);
        bytes += Buffer.byteLength(row.data);
      }
      const ids = page.map(row => text(row.id));
      const attachments = hasTable(db, 'blob_ref') && hasTable(db, 'blob') ? relatedRows(db, `SELECT r.message_id, b.hash, b.mime, b.bytes,
        ${candidate.storeAttachments ? `CASE WHEN b.bytes<=${MAX_JSON} THEN b.data END` : 'NULL'} AS data
        FROM blob_ref r JOIN blob b ON b.hash=r.hash WHERE r.session_id=? AND r.message_id IN (SELECT value FROM json_each(?))
        ORDER BY r.message_id,r.seq,b.hash`, [candidate.session.nativeID!], ids) : undefined;
      const order = schema.version === '2' ? 'ordinal' : 'id';
      const readParts = schema.part && relatedRows(db, `SELECT message_id,${order},${data} FROM "${schema.part}"
        WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id,${order}`, [], ids);
      bytes = 0;
      for (const row of page) {
        if (bytes >= PAGE_TARGET_BYTES) { more = true; break; }
        const budget = { bytes: Buffer.byteLength(row.data) };
        const body = object(sqliteJSON(row.data));
        if (schema.version === '1' && !['user', 'assistant'].includes(body.role)) throw new Error('Unsupported OpenCode V1 message.');
        if (schema.version === '2' && !text(row.type)) throw new Error('Missing OpenCode message type.');
        const parts = readParts ? readParts(text(row.id)).map(part => {
          if (typeof part.data !== 'string') throw new Error('OpenCode history contains a missing or oversized JSON field (64 MB safety limit).');
          budget.bytes += Buffer.byteLength(part.data);
          if (budget.bytes > HISTORY_SNAPSHOT_BYTES) throw new Error('OpenCode history page exceeds the 512 MB safety limit.');
          return { ...object(sqliteJSON(part.data)), ...(schema.version === '1' ? { id: part.id } : {}) };
        }) : [];
        const raw = schema.version === '1' ? openCodeV1Message(body, parts)
          : { ...body, type: row.type, content: [...parts, ...(Array.isArray(body.content) ? body.content : [])] };
        const message = openCodeMessage({ ...raw, id: text(row.id), time: { ...object(raw.time), created: time(raw.time?.created) || time(row.time_created) } } as RawMessage, candidate.session.id);
        if (candidate.locator.inheritedThrough !== undefined && typeof row.seq === 'number') message.inherited = row.seq <= Number(candidate.locator.inheritedThrough);
        if (attachments) {
          const refs = attachments(message.id);
          for (const ref of refs) {
            if (ref.data instanceof Uint8Array) budget.bytes += ref.data.byteLength;
            if (budget.bytes > HISTORY_SNAPSHOT_BYTES) throw new Error('OpenCode attachments exceed the 512 MB page safety limit.');
            if (candidate.storeAttachments && Number(ref.bytes) > MAX_JSON) throw new Error('OpenCode attachment exceeds the 64 MB safety limit.');
            const existing = message.attachments?.find(file => file.sha256 === ref.hash || file.data !== undefined
              && createHash('sha256').update(typeof file.data === 'string' ? Buffer.from(file.data, 'base64') : file.data).digest('hex') === ref.hash);
            const attachment = { sha256: text(ref.hash), mime: text(ref.mime), bytes: Number(ref.bytes),
              ...(ref.data instanceof Uint8Array ? { data: ref.data } : {}) };
            if (existing) Object.assign(existing, attachment); else (message.attachments ??= []).push(attachment);
          }
        }
        if (schema.version === '1' && candidate.session.model === 'Unknown model' && message.metadata?.model) {
          candidate.session.model = message.metadata?.model || candidate.session.model;
          candidate.session.provider = message.metadata?.provider || candidate.session.provider;
        }
        messages.push(message);
        last = `${row[position]}:${row.id}`;
        bytes += budget.bytes;
      }
      return { messages, cursor: more ? last : undefined };
    }, candidate.locator.snapshot);
  },
};
