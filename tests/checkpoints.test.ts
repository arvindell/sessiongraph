import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { makeGraph } from '@sessiongraph/core/layout';
import type { SessionGraphData } from '@sessiongraph/core/types';
import { codexAdapter } from '../server/adapters/codex';
import { opencodeAdapter } from '../server/adapters/opencode';
import { blankMessage, blankSession } from '../server/adapters/common';
import { Importer } from '../server/importer';
import { HistoryIndexer } from '../server/history-indexer';
import { LibraryService } from '../server/library-service';
import { LibraryWorker } from '../server/library-worker';
import { SemanticService } from '../server/semantic/service';
import { startupView } from '../server/startup-view';
import { SessionGraphStore } from '../server/store';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'sessiongraph-checkpoints-'));
  await mkdir(join(root, 'sessions'));
  const path = join(root, 'library.sqlite'), file = join(root, 'sessions', 'test.jsonl');
  const store = new SessionGraphStore(path);
  store.setting('sourcePaths', { codex: root });
  t.after(async () => {
    if (store.db.isOpen) store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { path, file, store };
}

const candidate = (id: string) => ({ session: blankSession('codex', id), locator: {}, revision: 'r' });

test('startup cache retries after a competing write and preserves the connection timeout', async t => {
  const { store, path } = await fixture(t);
  const writer = new SessionGraphStore(path);
  const read = (since: string | null) => JSON.parse(String(startupView(store, new SemanticService(store), [], false, true, since)));
  try {
    store.db.exec('PRAGMA busy_timeout=1234');
    writer.db.exec('BEGIN IMMEDIATE');
    const first = read(null);
    await setImmediate();
    assert.equal(store.db.prepare('SELECT version FROM startup_view').get(), undefined);
    assert.equal(store.db.prepare('PRAGMA busy_timeout').get()!.timeout, 1234);
    writer.db.exec('COMMIT');
    assert.deepEqual(read(first.catalogRevision).sessions, []);
    await setImmediate();
    assert.equal(store.db.prepare('SELECT version FROM startup_view').get()?.version, first.catalogRevision);
  } finally { writer.close(); }
});

test('completed source checks survive reopen but invalidate on library changes, errors and WAL changes', async t => {
  const { store, path } = await fixture(t);
  let marker = 'first', discoveries = 0, reads = 0;
  const sync = async (library: SessionGraphStore) => {
    const importer = new Importer(library, [{
      ...opencodeAdapter, detect: async () => true, changeMarker: async () => marker,
      async discover() {
        discoveries++;
        return { sessions: [{ session: blankSession('opencode', 'one'), revision: marker, locator: {} }],
          projects: [], warnings: ['Coverage warning'] };
      },
      async read() { reads++; return { messages: [blankMessage('message', 1, 'assistant')] }; },
    }]);
    importer.sync(['opencode']); await importer.settled();
    assert.deepEqual(importer.status.errors, []);
    assert.deepEqual(importer.status.warnings, ['Coverage warning']);
  };
  await sync(store);
  store.close();
  const next = new SessionGraphStore(path);
  try {
    await sync(next);
    assert.deepEqual([discoveries, reads], [1, 1]);
    next.recordSource('opencode', 'Transient failure');
    await sync(next);
    assert.deepEqual([discoveries, reads], [2, 1]);
    next.db.exec('UPDATE sessions SET import_version=NULL');
    await sync(next);
    assert.deepEqual([discoveries, reads], [3, 2]);
    marker = 'second';
    await sync(next);
    assert.deepEqual([discoveries, reads], [4, 3]);
  } finally { next.close(); }
});

test('v12 upgrade preserves keyword results and maps interleaved, split and reused message rowids exactly', async t => {
  const { store, path } = await fixture(t);
  for (const id of ['one', 'two']) {
    const c = candidate(id);
    store.upsert(c);
    store.replace(c, [1, 2, 3].map(i => ({
      ...blankMessage(String(i), i, 'user'), events: [], fragments: [{ kind: 'You', text: 'lemongrass', time: i }],
    })), false);
  }
  store.db.exec(`DROP TRIGGER owner_insert; DROP TRIGGER owner_delete; DROP TABLE message_owners;
    CREATE VIRTUAL TABLE search_messages USING fts5(body);
    INSERT INTO messages VALUES ('codex:one','4',3,'{}',NULL,0);
    PRAGMA user_version=12;`);
  store.close();
  const reopened = new SessionGraphStore(path);
  try {
    const { db } = reopened;
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 13);
    const service = new LibraryService(reopened, []);
    const search = () => service.searchView('lemongrass', { mode: 'keyword' });
    const early = await search();
    assert.equal(early.hits.length, 2);
    const indexer = new HistoryIndexer(reopened, { worker: new LibraryWorker(path, 'derive') });
    try { indexer.start(); await indexer.idle(); assert.equal(indexer.error, undefined); }
    finally { await indexer.close(); }
    assert.deepEqual((await search()).hits, early.hits);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='search_messages'").get(), undefined);
    assert.equal(db.prepare("SELECT count(*) n FROM search_sessions WHERE search_sessions MATCH 'lemongrass'").get()?.n, 6);
    const check = () => {
      const rows = db.prepare('SELECT rowid,session_id FROM messages ORDER BY rowid').all();
      const owners = db.prepare('SELECT * FROM message_owners ORDER BY hi').all();
      const expanded = owners.flatMap(row => Array.from({ length: Number(row.hi) - Number(row.lo) + 1 }, (_, i) => [Number(row.lo) + i, row.id]));
      assert.deepEqual(expanded, rows.map(row => [row.rowid, row.session_id]));
    };
    check();
    db.exec('DELETE FROM messages WHERE rowid IN (2,4,7)');
    check();
    db.exec("INSERT INTO messages VALUES ('codex:two','again',4,'{}',NULL,0)");
    check();
    db.exec("DELETE FROM sessions WHERE id='codex:two'");
    check();
  } finally { reopened.close(); }
});

test('startup previews persist, filter settings stay fresh, deltas retain unchanged graph nodes and purges remove cached data', async t => {
  const { store, path } = await fixture(t);
  store.setting('selected', ['codex']);
  store.setting('viewState', { days: 0 });
  store.prepareBatch(Array.from({ length: 600 }, (_, i) => {
    const c = candidate(String(i));
    Object.assign(c.session, { title: 'Long title '.repeat(24), created: i + 1, archived: i % 2 === 0 });
    return c;
  }));
  const read = (s: SessionGraphStore, initial = false, since: string | null = null): SessionGraphData =>
    JSON.parse(String(startupView(s, new SemanticService(s), [], false, initial, since)));
  const first = read(store, true);
  assert.equal(first.previewTotal, 300);
  assert.equal(first.sessions.length, 40);
  assert.equal(first.sessions[0].id, 'codex:599');
  await setImmediate();
  assert.ok(store.db.prepare('SELECT preview FROM startup_view').get()?.preview);
  const other = new SessionGraphStore(path);
  try {
    assert.deepEqual(read(other, true).sessions, first.sessions);
    other.setting('viewState', { days: 0, includeArchived: true });
    assert.equal(read(other, true).previewTotal, 600);
    const full = read(store);
    const same = read(store, false, full.catalogRevision);
    assert.equal(same.viewState?.includeArchived, true);
    assert.deepEqual(same.sessions, []);
    other.db.exec("UPDATE sessions SET title='Changed' WHERE id='codex:1'");
    const delta = read(store, false, full.catalogRevision);
    assert.equal(delta.sessions.length, 1);
    assert.equal(delta.sessions[0].title, 'Changed');
    const byID = new Map([...full.sessions, ...delta.sessions].map(s => [s.id, s]));
    const next = delta.sessionOrder!.map(id => byID.get(id)!);
    assert.deepEqual(next, read(store).sessions);
    const graph = makeGraph(full.sessions, []), refreshed = makeGraph(next, [], graph);
    assert.equal(refreshed.nodes.filter((node, i) => graph.nodes[i] === node).length, 599);
    other.importWrite(() => other.purgeSources(['codex'], false));
    await setImmediate();
    assert.equal(store.db.prepare('SELECT * FROM startup_view').get(), undefined);
    assert.deepEqual(read(store, true).sessions, []);
  } finally { other.close(); }
});

const line = (payload: object, type = 'response_item') =>
  JSON.stringify({ type, payload, timestamp: '2026-01-02T00:01:00Z' }) + '\n';
const head = line({ id: 'test', cwd: '/example', timestamp: '2026-01-02T00:00:00Z' }, 'session_meta');
const prompt = (id: string) => line({ type: 'message', id, role: 'user', content: [{ type: 'input_text', text: `lemongrass ${id}` }] });
const reply = (id: string) => line({ type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text: `done ${id}` }],
  usage: { input_tokens: 21, output_tokens: 5, total_tokens: 26 } });

test('verified Codex appends match full replay across turns, usage, reasoning, late results, duplicate IDs and prefix edits', async t => {
  const { store, file } = await fixture(t);
  const offsets: (string | undefined)[] = [];
  const importer = new Importer(store, [{ ...codexAdapter, read: async (c, cursor) => {
    offsets.push(cursor); return codexAdapter.read(c, cursor);
  } }]);
  let source = head + prompt('first') + reply('r1');
  await writeFile(file, source);
  const sync = async (suffix: string, expectedResume: boolean, replay = false) => {
    const bytes = Buffer.byteLength(source);
    source += suffix;
    if (suffix) await appendFile(file, suffix);
    offsets.length = 0;
    importer.sync(['codex']); await importer.settled();
    assert.deepEqual(importer.status.errors, []);
    assert.deepEqual(offsets, replay ? [String(bytes), undefined] : [expectedResume ? String(bytes) : undefined]);
    const full = new SessionGraphStore(':memory:');
    try {
      full.setting('sourcePaths', store.setting('sourcePaths'));
      const reference = new Importer(full, [codexAdapter]);
      reference.sync(['codex']); await reference.settled();
      assert.deepEqual(reference.status.errors, []);
      for (const table of ['messages', 'message_facts', 'turns', 'usage_records', 'timeline_items', 'tool_calls', 'session_commits', 'file_changes', 'message_variants']) {
        const sql = `SELECT * FROM ${table} ORDER BY 1,2`;
        assert.deepEqual(store.db.prepare(sql).all(), full.db.prepare(sql).all(), table);
      }
      const summary = (s: SessionGraphStore) => {
        const { activity, usage, model, commits } = s.getSession('codex:test')!;
        return { activity, usage, model, commits: { ...commits, indexedAt: 0 },
          coverage: s.db.prepare('SELECT partial,note FROM timeline_coverage').get() };
      };
      assert.deepEqual(summary(store), summary(full));
    } finally { full.close(); }
  };
  await sync('', false);
  await sync(line({ turn_id: 't2', model: 'example', cwd: '/example' }, 'turn_context') + prompt('second') + reply('r2'), true);
  await sync(line({ type: 'reasoning', summary: 'summary' }) + line({ type: 'token_count', info: { total_token_usage: { total_tokens: 99 } } }, 'event_msg'), true);
  await sync(line({ type: 'function_call', call_id: 'c', name: 'shell', arguments: '{"command":"git commit -m Save"}' }), true);
  await sync(line({ type: 'function_call_output', call_id: 'c', output: '[main abc1234] Save\nProcess exited with code 0\n' }), true, true);
  await sync(reply('r2'), true, true);
  source = source.replace('lemongrass first', 'peppermint first');
  await writeFile(file, source);
  await sync(reply('r3'), false);
});

test('worker imports expose history before deferred search, then search and derive on independent connections', async t => {
  const { store, path, file } = await fixture(t);
  await writeFile(file, head + Array.from({ length: 550 }, (_, i) => prompt(String(i))).join(''));
  const writer = new LibraryWorker(path, 'import'), search = new LibraryWorker(path, 'search'), derive = new LibraryWorker(path, 'derive');
  const importer = new Importer(store, [codexAdapter], writer);
  try {
    importer.sync(['codex']);
    assert.equal(store.importActive(), true);
    const result = search.call({ type: 'search', args: ['lemongrass', { mode: 'keyword' }] });
    await Promise.all([result, importer.settled()]);
    assert.deepEqual(importer.status.errors, []);
    assert.equal(store.importActive(), false);
    assert.equal(store.getSession('codex:test')?.activity?.userMessages, 550);
    assert.deepEqual(store.derivedStatus(), { indexed: 0, total: 1 });
    const detail = new LibraryService(store, []).getSessionDetails('codex:test', ['files']);
    assert.equal(detail.files?.partial, undefined, 'file evidence is ready while keywords are pending');
    assert.equal(await derive.call({ type: 'derive' }), 1);
    const hits = await search.call({ type: 'search', args: ['lemongrass', { mode: 'keyword' }] });
    assert.equal(hits.hits[0].id, 'codex:test');
    assert.deepEqual(store.derivedStatus(), { indexed: 1, total: 1 });
    assert.ok(store.db.prepare("SELECT 1 FROM discovery_cache WHERE source='codex'").get());
    importer.sync(['codex']); await importer.settled();
    assert.equal(importer.status.unchanged, 1);
  } finally { await Promise.all([writer.close(), search.close(), derive.close()]); }
});
