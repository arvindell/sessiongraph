import type { DatabaseSync } from 'node:sqlite';
import type { Session } from '@sessiongraph/core/types';
import type { TimelineItem, TimelineSummary } from '@sessiongraph/core/timeline';
import type { CommitIndex, SessionCommit, SessionCommits } from '@sessiongraph/core/commits';
import { abbreviatedSHA } from '@sessiongraph/core/commits';
import { COMMIT_EXTRACTOR_VERSION, extractCommit } from './commit-extraction';
import { fingerprint, nextCursor, pageLimit, pageOffset, type PageOptions } from './library-query';

export const COMMIT_SCHEMA = `CREATE TABLE IF NOT EXISTS session_commits (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  sha TEXT NOT NULL, repository_path TEXT NOT NULL, operation TEXT NOT NULL,
  occurred_at REAL, evidence_event_id TEXT NOT NULL,
  PRIMARY KEY(session_id,repository_path,sha,operation),
  FOREIGN KEY(session_id,evidence_event_id) REFERENCES timeline_items(session_id,id) ON DELETE CASCADE);
  CREATE INDEX IF NOT EXISTS session_commits_time ON session_commits(session_id,occurred_at);`;
const supported = new Set(['opencode', 't3-code', 'codex', 'claude-code']);
export const pendingCommits = (): CommitIndex => ({ version: 0, state: 'pending', count: null, note: 'Refresh sources to index recorded commit operations.' });

/** Examine each tool event as it is derived. Retain only signatures and
 * extracted evidence until later duplicate calls/results can be ruled out. */
export function commitWriter(db: DatabaseSync, session: Session, previous?: CommitIndex) {
  const enabled = supported.has(session.source || '');
  if (!previous) db.prepare('DELETE FROM session_commits WHERE session_id=?').run(session.id);
  const calls = new Map<string, TimelineItem | null>();
  const results = new Map<string, string | null>();
  const seen = new Set<string>();
  const completed = new Set<string>();
  const paired = new Set<string>();
  const evidence: (Pick<SessionCommit, 'sha' | 'operation' | 'repositoryPath'> & {
    time: number | null; id: string; callID?: string; standalone: boolean;
  })[] = [];
  let tools = false, partial = session.coverage?.history !== 'complete' || previous?.state === 'partial';
  function add(item: TimelineItem) {
    if (!enabled || seen.has(item.id)) return;
    seen.add(item.id);
    tools = true;
    if (item.kind === 'tool_call') {
      if (item.callID) {
        if (paired.has(item.callID)) partial = true;
        calls.set(item.callID, calls.has(item.callID) ? null : item);
      }
      return;
    }
    if (item.callID) {
      const signature = fingerprint([item.output, item.exitCode, item.status, item.gitCommit]);
      results.set(item.callID, results.has(item.callID) && results.get(item.callID) !== signature ? null : signature);
    }
    const call = item.input ? item : item.callID ? calls.get(item.callID) : undefined;
    if (!call || item.callID && results.get(item.callID) === null) { partial = true; return; }
    if (item.callID) completed.add(item.callID);
    if (item.callID && call !== item) paired.add(item.callID);
    const extracted = extractCommit(call, item);
    if (!extracted.candidate) return;
    const time = item.endTime ?? item.time;
    // Forks can contain copied ancestors. Unknown ownership/time must not turn
    // copied executions into newly attributed child actions.
    if (time !== null && time < session.created || session.forkID && (time === null || time <= session.created || call.time === null || call.time < session.created)) { partial = true; return; }
    if (!extracted.commit) { partial = true; return; }
    evidence.push({ ...extracted.commit, time, id: item.id, callID: item.callID, standalone: Boolean(item.input) });
  }
  function finish(): CommitIndex {
    if (!tools && previous?.state === 'unavailable') return previous;
    const base = { version: COMMIT_EXTRACTOR_VERSION, indexedAt: Date.now() };
    if (!enabled || !tools && !previous) return { ...base, state: 'unavailable', count: null,
      note: enabled ? 'No tool executions recorded.' : 'Commit history unavailable for this source.' };
    partial ||= Boolean(db.prepare('SELECT partial FROM timeline_coverage WHERE session_id=?').get(session.id)?.partial);
    const insert = db.prepare('INSERT OR IGNORE INTO session_commits VALUES (?,?,?,?,?,?)');
    for (const e of evidence) {
      if (e.callID && (results.get(e.callID) === null || !e.standalone && !calls.get(e.callID))) continue;
      insert.run(session.id, e.sha, e.repositoryPath, e.operation, e.time, e.id);
    }
    for (const [id, call] of calls) if (call && !completed.has(id) && /\bgit\b[\s\S]*\b(?:commit|cherry-pick)\b/.test(call.input || '')) partial = true;
    const count = Number(db.prepare('SELECT count(*) AS n FROM session_commits WHERE session_id=?').get(session.id)!.n);
    return { ...base, state: partial ? 'partial' : 'indexed', count,
      note: partial ? 'Some commits may be missing.' : count ? 'Confirmed commits from saved tool results.' : 'No recorded commits found.' };
  }
  return { add, finish };
}
function commit(row: Record<string, unknown>): SessionCommit {
  return { sessionID: String(row.session_id), sha: String(row.sha), repositoryPath: String(row.repository_path), operation: row.operation as SessionCommit['operation'], occurredAt: row.occurred_at === null ? null : Number(row.occurred_at), evidenceEventID: String(row.evidence_event_id) };
}
export function readCommits(db: DatabaseSync, session: Session, options: PageOptions = {}): SessionCommits {
  let coverage = session.commits || pendingCommits();
  if (session.coverage?.note?.startsWith('Latest import failed:')) coverage = { ...coverage, state: coverage.count === null ? coverage.state : 'partial', note: `${session.coverage.note} ${coverage.note}` };
  const revision = String(db.prepare('SELECT revision FROM timeline_coverage WHERE session_id=?').get(session.id)?.revision || 'pending');
  const key = fingerprint(['commits', session.id, revision, coverage]), offset = pageOffset(options.cursor, key), limit = pageLimit(options.limit);
  const total = Number(db.prepare('SELECT count(*) AS n FROM session_commits WHERE session_id=?').get(session.id)!.n);
  const items = db.prepare('SELECT * FROM session_commits WHERE session_id=? ORDER BY occurred_at IS NULL,occurred_at,repository_path,sha,operation LIMIT ? OFFSET ?').all(session.id, limit, offset).map(commit);
  return { sessionID: session.id, revision, coverage, items, total, nextCursor: offset + limit < total ? nextCursor(key, offset + limit) : null };
}
export function commitMarkers(db: DatabaseSync, session: Session): TimelineSummary[] {
  const end = Math.max(session.created, session.activity?.lastMessageAt || session.created);
  return db.prepare('SELECT * FROM session_commits WHERE session_id=? AND occurred_at>=? AND occurred_at<=? ORDER BY occurred_at,sha LIMIT 2000').all(session.id, session.created, end).map((row, ordinal) => {
    const value = commit(row);
    return { id: value.evidenceEventID, kind: 'commit', name: `${value.operation} ${value.sha}`, time: value.occurredAt, timeSource: 'recorded', ordinal,
      preview: `${value.repositoryPath}\n${abbreviatedSHA(value.sha) ? 'Abbreviated SHA · ' : ''}Open recorded execution evidence` };
  });
}
