/** End-to-end operations on an isolated synthetic transcript and library.
 * Run `pnpm benchmark:refresh`; PERF_MESSAGES and PERF_RUNS adjust sample size. */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { codexAdapter } from '../server/adapters/codex';
import { blankSession } from '../server/adapters/common';
import { Importer } from '../server/importer';
import { LibraryWorker } from '../server/library-worker';
import { SemanticService } from '../server/semantic/service';
import { startupView } from '../server/startup-view';
import { SessionGraphStore } from '../server/store';

const messages = Number(process.env.PERF_MESSAGES ?? 2048);
const runs = Number(process.env.PERF_RUNS ?? 5);
assert(Number.isSafeInteger(messages) && messages >= 512 && messages % 8 === 0);
assert(Number.isSafeInteger(runs) && runs > 0);
const samples = new Map<string, number[]>();
const start = Date.UTC(2026, 2, 1);
const head = JSON.stringify({ type: 'session_meta', payload: { id: 'perf', timestamp: new Date(start).toISOString(), cwd: '/example' } }) + '\n';
function record(i: number) {
  const part = i % 8;
  const timestamp = new Date(start + i * 1000).toISOString();
  const text = !part ? `Inspect module ${i} and identify the issue in the supplied code`
    : `Result ${i}. We checked the implementation, compared the data from this version and fixed the issue. `.repeat(7);
  const payload = part === 2 || part === 4
    ? { type: 'function_call', call_id: `c${i}`, name: 'shell', arguments: JSON.stringify({ command: `cat lib/module${i}.ts` }) }
    : part === 3 || part === 5
      ? { type: 'function_call_output', call_id: `c${i - 1}`, output: Array.from({ length: 150 }, (_, j) => `const status_${i}_${j} = "test result for action ${j}";`).join('\n') }
      : { type: 'message', id: `msg${i}`, role: part ? 'assistant' : 'user', content: [{ type: part ? 'output_text' : 'input_text', text }] };
  return JSON.stringify({ type: 'response_item', timestamp, payload }) + '\n';
}
const transcript = head + Array.from({ length: messages }, (_, i) => record(i)).join('');
async function measure<T>(key: string, task: () => T | Promise<T>) {
  const t = performance.now(), result = await task();
  const sample = samples.get(key) ?? [];
  sample.push(performance.now() - t);
  samples.set(key, sample);
  return result;
}

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'sessiongraph-refresh-'));
  const path = join(root, 'library.sqlite'), source = join(root, 'sessions', 'test.jsonl');
  const store = new SessionGraphStore(path);
  const search = new LibraryWorker(path, 'search'), writer = new LibraryWorker(path, 'import');
  try {
    mkdirSync(join(root, 'sessions'));
    writeFileSync(source, transcript);
    store.setting('sourcePaths', { codex: root });
    store.setting('selected', ['codex']);
    const sync = async (importer: Importer, expected = 1) => {
      const status = importer.sync(['codex']);
      await importer.settled();
      assert.deepEqual(status.errors, []);
      assert.equal(status.imported, expected);
    };
    const importer = new Importer(store, [codexAdapter]);
    await measure('initial import including keywords', () => sync(importer));
    await measure('unchanged sync', () => sync(importer, 0));
    for (let i = 0; i < 3; i++) {
      appendFileSync(source, record(messages + i));
      await measure('one appended message', () => sync(importer));
    }
    assert.equal(store.db.prepare('SELECT count(*) n FROM messages').get()?.n, messages + 3);
    store.rebuildDerived();
    await measure('facts and keyword rebuild', () => store.deriveStale());
    const query = () => search.call({ type: 'search', args: ['"module"', { mode: 'keyword' }] });
    assert.equal((await query()).total, 1);
    const background = new Importer(store, [codexAdapter], writer);
    await sync(background, 0);
    writeFileSync(join(root, 'sessions', 'second.jsonl'), transcript.replace('"perf"', '"second"'));
    const importing = sync(background);
    const result = await measure('search during worker import', query);
    assert.equal(result.hits[0].id, 'codex:perf');
    await importing;
    assert.equal(store.derivedStatus().indexed, 1);
    await measure('deferred keywords', () => store.deriveStale());
    assert.equal((await query()).total, 2);

    store.setting('viewState', { days: 0 });
    store.prepareBatch(Array.from({ length: 4000 }, (_, i) => ({
      session: { ...blankSession('codex', `session${i}`), created: start + i }, locator: {}, revision: '1',
    })));
    const view = (s: SessionGraphStore, since: string | null = null) => startupView(s, new SemanticService(s), [], false, true, since);
    const preview = JSON.parse(String(await measure('uncached preview', () => view(store))));
    assert.equal(preview.sessions.length, 40);
    await setImmediate();
    const reopened = await measure('reopen and serve preview', () => {
      const fresh = new SessionGraphStore(path);
      try { return view(fresh); } finally { fresh.close(); }
    });
    assert.equal(JSON.parse(String(reopened)).previewTotal, preview.previewTotal);
    const refresh = await measure('unchanged response', () => view(store, preview.catalogRevision));
    assert.deepEqual(JSON.parse(String(refresh)).sessions, []);
  } finally {
    await Promise.all([search.close(), writer.close()]);
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}
for (let i = 0; i < runs; i++) await run();
console.log(`${runs} runs, ${messages} messages, ${Buffer.byteLength(transcript)} bytes`);
console.table([...samples].map(([operation, times]) => {
  times.sort((a, b) => a - b);
  return { operation, medianMs: +times[Math.floor(times.length / 2)].toFixed(2), p95Ms: +times[Math.floor(times.length * .95)].toFixed(2) };
}));
