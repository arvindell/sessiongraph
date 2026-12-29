import { open, stat } from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, sep } from 'node:path';
import { addText, blankMessage, blankSession, digest, identity, project, toolText } from './common';
import { readJSONL, transcriptFiles } from './jsonl';
import type { Candidate, SessionAdapter } from './types';
import { blockEvents, eventFor, eventText, userBlockEvents } from '../events';
import { sourceEnv, sourceHome, sourcePath } from '../source-paths';
import { executionFields } from '../commit-extraction';
import { messageMetadata, openAIUsage } from '../usage';
import { recordedAttachments } from './attachments';
import { cachedMetadata, rememberMetadata } from '../discovery-cache';

const root = () => sourcePath('codex') || sourceEnv().CODEX_HOME || join(sourceHome(), '.codex');
// The native session ID survives moves. The cache key must not survive
// switching homes or replacing a rollout with a same-size, same-mtime copy.
const revision = (path: string, s: Stats) => digest([14, path, s.dev, s.ino, s.ctimeMs, s.mtimeMs, s.size]);
function changedPaths(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const changes = Array.isArray(value) ? value : Object.entries(value).map(([path, change]) => ({ ...(change && typeof change === 'object' ? change : {}), path }));
  return changes.flatMap((change) => [change.path, change.move_path, change.kind?.move_path].filter((path): path is string => typeof path === 'string'));
}

export function codexUserText(value: unknown): string {
  if (typeof value !== 'string') return '';
  let text = value.trim();
  // Desktop app context arrives in user-role messages too. These wrappers are
  // protocol scaffolding, not the user's prompt or a useful session title.
  for (;;) {
    const context = text.match(/^<(environment_context|permissions|user_instructions|turn_aborted|system_instruction|recommended_plugins|external_codex_[\w-]+)(?:\s[^>]*)?>/i);
    if (!context) break;
    const end = text.toLowerCase().indexOf(`</${context[1].toLowerCase()}>`, context[0].length);
    if (end < 0) return ''; // An incomplete context block is not a human prompt.
    text = text.slice(end + context[1].length + 3).trim();
  }
  if (/^# (?:AGENTS\.md|Instructions for)/i.test(text)) return '';
  return text;
}

async function sessionNames() {
  const names = new Map<string, string>();
  let cursor: number | undefined;
  try {
    do {
      const page = await readJSONL(join(root(), 'session_index.jsonl'), cursor, 2_000_000, 1000);
      for (const { value } of page.rows) if (typeof value.id === 'string' && typeof value.thread_name === 'string' && value.thread_name.trim()) names.set(value.id, value.thread_name.trim().slice(0, 300));
      cursor = page.cursor;
    } while (cursor !== undefined);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return names;
}

export function codexRecord(raw: any, offset: number, candidate: Candidate) {
  const p = raw.payload;
  if (!p || typeof p !== 'object') return;
  if (raw.type === 'session_meta' || raw.type === 'turn_context') candidate.locator.executionCwd = typeof p.cwd === 'string' ? p.cwd : '';
  if (raw.type === 'turn_context' && typeof p.model === 'string') candidate.session.model = p.model;
  if ((raw.type === 'turn_context' || raw.type === 'event_msg' && p.type === 'task_started') && typeof p.turn_id === 'string') candidate.locator.turnID = p.turn_id;
  // Some rollouts name the model only in a full world_state snapshot; it never overrides a reported model.
  if (raw.type === 'world_state' && typeof p.state?.model === 'string' && p.state.model && candidate.session.model === 'Unknown model') candidate.session.model = p.state.model;
  if (raw.type === 'event_msg' && p.type === 'item_completed' && ['FileChange', 'fileChange'].includes(p.item?.type)) {
    const msg = blankMessage(`event:${p.item.id || raw.ordinal || offset}`, p.completed_at_ms || Date.parse(raw.timestamp) || 0, 'tool');
    msg.events = [eventFor(msg, 'change', 'event', 'File-change result', eventText(p.item), { nativeType: p.type, status: ['completed', 'Completed'].includes(p.item.status) ? 'completed' : 'unknown' })];
    if (['completed', 'Completed'].includes(p.item.status)) for (const path of changedPaths(p.item.changes)) {
      msg.files.push({ path, source: 'file change', steps: 1 }); addText(msg, path, 'File');
    }
    return msg;
  }
  // response_item is the canonical transcript. event_msg mirrors user/assistant
  // text; importing both would duplicate it. Keep only completed edit evidence.
  if (raw.type === 'event_msg' && p.type === 'patch_apply_end') {
    const msg = blankMessage(`event:${p.call_id || raw.ordinal || offset}`, Date.parse(raw.timestamp) || 0, 'tool');
    msg.events = [eventFor(msg, 'patch', 'tool_result', 'apply_patch', '', { callID: p.call_id, output: eventText(p), nativeType: p.type, status: p.success === true ? 'completed' : p.success === false ? 'failed' : 'unknown' })];
    if (p.success === true) for (const [path, change] of Object.entries(p.changes || {})) {
      msg.files.push({ path, source: 'file change', steps: 1 }); addText(msg, path, 'File');
      if ((change as any)?.move_path) { msg.files.push({ path: (change as any).move_path, source: 'file change', steps: 1 }); addText(msg, (change as any).move_path, 'File'); }
    }
    return msg;
  }
  if (raw.type !== 'response_item') {
    // These event_msg records mirror canonical response items. Keep lifecycle,
    // compaction and unfamiliar events without duplicating conversation text.
    if (raw.type === 'session_meta' || (raw.type === 'event_msg' && ['user_message', 'agent_message', 'agent_reasoning', 'agent_reasoning_raw_content'].includes(p.type))) return;
    const msg = blankMessage(`event:${raw.ordinal ?? offset}`, Date.parse(raw.timestamp) || 0, 'system');
    msg.turnID = candidate.locator.turnID || undefined;
    if (raw.type === 'event_msg' && p.type === 'token_count') {
      msg.usage = openAIUsage(p.info?.total_token_usage, undefined, 'session');
      msg.eventOnly = true;
    }
    msg.events = [eventFor(msg, 'event', /compact/.test(p.type || raw.type) ? 'compaction' : p.type === 'error' ? 'error' : 'event', p.type || raw.type, eventText(p), { nativeType: `${raw.type}:${p.type || ''}` })];
    return msg;
  }
  const role = p.role === 'user' ? 'user' : p.role === 'assistant' ? 'assistant' : p.type === 'message' ? 'system' : 'tool';
  // Reused call_id across request/response isn't a unique message ID.
  const id = p.type === 'message' && typeof p.id === 'string' && p.id ? `message:${p.id}` : `item:${raw.ordinal ?? offset}`;
  const msg = blankMessage(id, Date.parse(raw.timestamp) || 0, role);
  msg.metadata = messageMetadata(p);
  msg.turnID = candidate.locator.turnID || undefined;
  msg.attachments = recordedAttachments(p.content);
  if (role === 'assistant') msg.usage = openAIUsage(p.usage, p.id);
  let input = p.arguments ?? p.input;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* Native plain shell input. */ } }
  const fields = { nativeID: p.id, nativeType: p.type, callID: p.call_id, ...executionFields(input, { cwd: candidate.locator.executionCwd }) };
  msg.events = p.type === 'message' ? role === 'user' ? userBlockEvents(msg, p.content, codexUserText) : blockEvents(msg, p.content)
    : ['function_call', 'custom_tool_call'].includes(p.type) ? [eventFor(msg, 'call', 'tool_call', p.name || 'Tool call', '', { ...fields, role: 'assistant', input: eventText(p.arguments ?? p.input), status: 'unknown' })]
    : ['function_call_output', 'custom_tool_call_output'].includes(p.type) ? [eventFor(msg, 'result', 'tool_result', 'Tool result', '', { ...fields, output: eventText(p.output), status: 'unknown' })]
    : [eventFor(msg, 'event', p.type === 'reasoning' ? 'reasoning' : 'event', p.type === 'reasoning' ? 'Recorded reasoning summary' : p.type || 'Unknown event', eventText(p.type === 'reasoning' ? p.summary : p), { ...fields, partial: p.type === 'reasoning' })];
  if (p.type === 'message') {
    for (const part of Array.isArray(p.content) ? p.content : []) if (['input_text', 'output_text', 'text'].includes(part.type)) addText(msg, role === 'user' ? codexUserText(part.text) : part.text, role === 'user' ? 'You' : 'Assistant');
  } else if (['function_call', 'custom_tool_call'].includes(p.type)) {
    msg.tools.push(p.name || 'tool'); addText(msg, p.name, 'Tool'); toolText(msg, p.arguments || p.input);
  } else if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) toolText(msg, p.output);
  else if (p.type === 'file_change' || p.type === 'fileChange') {
    if (p.status === 'completed') for (const path of changedPaths(p.changes)) { msg.files.push({ path, source: 'file change', steps: 1 }); addText(msg, path, 'File'); }
  }
  return msg;
}

// Cache only discovery metadata. Full reads mutate the candidate's model and locator.
const previews = new Map<string, Candidate>();
async function preview(path: string): Promise<Candidate | undefined> {
  const stats = await stat(path);
  const rev = revision(path, stats);
  const cached = previews.get(path) ?? cachedMetadata<Candidate>('preview:1', path);
  if (cached?.revision === rev) return structuredClone(cached);
  const first = await readJSONL(path, 0, 2_000_000, 100);
  const meta = first.rows.find((r) => r.value.type === 'session_meta')?.value.payload;
  if (!meta?.id || typeof meta.id !== 'string') return;
  const session = blankSession('codex', meta.id, meta.cwd);
  session.title = typeof meta.name === 'string' ? meta.name : 'Untitled session';
  const source = meta.source?.subagent?.thread_spawn || meta.source?.sub_agent?.thread_spawn;
  if (meta.source?.subagent || meta.source?.sub_agent) session.origin = 'automated';
  const parent = meta.parent_thread_id || source?.parent_thread_id;
  const fork = meta.forked_from_id || meta.forkedFromId;
  Object.assign(session, { created: Date.parse(meta.timestamp) || stats.birthtimeMs || stats.mtimeMs, updated: stats.mtimeMs,
    archived: path.includes(`${sep}archived_sessions${sep}`), provider: meta.model_provider || '', agent: 'Codex',
    parentID: parent ? identity('codex', parent) : undefined, forkID: fork ? identity('codex', fork) : undefined });
  const candidate = { session, locator: { path }, revision: rev };
  for (const row of first.rows) {
    const msg = codexRecord(row.value, row.offset, candidate);
    if (session.title === 'Untitled session' && msg?.role === 'user') {
      const text = msg.fragments.find((f) => f.kind === 'You')?.text;
      if (text) session.title = text.replace(/\s+/g, ' ').slice(0, 180);
    }
  }
  if (session.title === 'Untitled session') session.title = 'Codex session';
  // A prefix cannot establish the final turn's model.
  if (first.cursor !== undefined) session.model = 'Unknown model';
  if (previews.size >= 20_000) previews.delete(previews.keys().next().value!);
  previews.set(path, structuredClone(candidate));
  rememberMetadata('preview:1', path, candidate);
  return candidate;
}

export const codexAdapter: SessionAdapter = {
  id: 'codex', name: 'Codex', description: 'Local active and archived transcripts',
  capabilities: { history: true, forks: true, children: true, files: true },
  async detect() { try { return (await stat(root())).isDirectory(); } catch { return false; } },
  async checkpoint(candidate, prior) {
    const { path } = candidate.locator;
    if (!path?.endsWith('.jsonl')) return false;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const stats = await file.stat();
      if (!stats.isFile() || revision(path, stats) !== candidate.revision || !stats.size) return false;
      // A larger file with the same inode can still contain edits. Verify every
      // previous byte and require a record boundary before resuming the parser.
      const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(Math.min(stats.size, 512 * 1024));
      let offset = 0, verified = false, newline = false;
      const prefix = prior && prior.bytes <= stats.size ? prior.bytes : 0;
      while (offset < stats.size) {
        const end = offset < prefix ? prefix : stats.size;
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
        if (!bytesRead) throw new Error('Transcript changed while verifying history.');
        hash.update(buffer.subarray(0, bytesRead));
        newline = buffer[bytesRead - 1] === 10;
        offset += bytesRead;
        if (offset === prefix) verified = newline && hash.copy().digest('hex') === prior?.digest;
      }
      if (newline) candidate.checkpoint = { bytes: offset, digest: hash.digest('hex') };
      return verified && newline;
    } finally { await file.close(); }
  },
  async discover() {
    const found = new Map<string, Candidate>(), warnings: string[] = [];
    const names = await sessionNames();
    const match = (name: string) => /\.jsonl(?:\.[\w.-]+)?$/.test(name);
    const paths = [...await transcriptFiles(join(root(), 'sessions'), undefined, match), ...await transcriptFiles(join(root(), 'archived_sessions'), undefined, match)];
    let unsupported = 0;
    for (const path of paths) {
      try {
        const candidate = await preview(path);
        if (!candidate) { unsupported++; continue; }
        const { session } = candidate;
        session.title = names.get(session.nativeID!) || session.title;
        const old = found.get(session.id);
        const rank = (c: Candidate) => (c.session.archived ? 0 : 2) + Number(c.locator.path.endsWith('.jsonl'));
        if (!old || rank(candidate) > rank(old) || rank(candidate) === rank(old) && session.updated > old.session.updated) found.set(session.id, candidate);
      } catch { unsupported++; }
    }
    if (unsupported) warnings.push(`Codex: Skipped ${unsupported} unreadable, oversized, or unsupported transcript files.`);
    const sessions = [...found.values()];
    return { sessions, projects: [...new Map(sessions.map((c) => { const p = project('codex', c.session.directory); return [p.id, p]; })).values()], warnings };
  },
  async read(candidate, cursor) {
    if (!cursor) { candidate.locator.executionCwd = ''; candidate.locator.turnID = ''; }
    const page = await readJSONL(candidate.locator.path, Number(cursor || 0));
    if (page.cursor === undefined && revision(candidate.locator.path, await stat(candidate.locator.path)) !== candidate.revision) throw new Error('Session changed during import; import again to capture the latest messages.');
    return { messages: page.rows.flatMap((r) => { const msg = codexRecord(r.value, r.offset, candidate); return msg ? [msg] : []; }), cursor: page.cursor === undefined ? undefined : String(page.cursor), partial: page.partial };
  },
};
