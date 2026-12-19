import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { codexAdapter } from '../server/adapters/codex';
import { LibraryService } from '../server/library-service';
import { SessionGraphStore } from '../server/store';

const prompt = (text: string, id?: string) => ({ type: 'response_item', payload: {
  type: 'message', role: 'user', id, content: [{ type: 'input_text', text }],
} });
const transcript = (cwd: string, ...rows: unknown[]) =>
  [{ type: 'session_meta', payload: { id: 'one', cwd } }, ...rows].map(r => JSON.stringify(r) + '\n').join('');
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'sg-rollouts-'));
  const open = () => new LibraryService(new SessionGraphStore(join(dir, 'sessiongraph.sqlite')), [codexAdapter]);
  const library = open();
  t.after(async () => {
    library.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function rollout(home: string, ...rows: unknown[]) {
    await mkdir(join(home, 'sessions'), { recursive: true });
    const file = join(home, 'sessions', 'rollout.jsonl');
    await writeFile(file, transcript(home, ...rows));
    return file;
  }
  return { dir, library, store: library.store, open, rollout };
}

test('a same-size rollout in another home cannot inherit the previous project’s prompt', async t => {
  const { dir, library, store, rollout } = await fixture(t);
  for (const body of ['first', 'other']) {
    const home = join(dir, body);
    const file = await rollout(home, prompt(body, 'm'));
    await utimes(file, 1767312000, 1767312000);
    await library.setupSources(['codex'], { path: home });
    assert.equal((await library.importSessions()).imported, 1);
    assert.equal(store.getSession('codex:one')?.directory, home);
    assert.equal(store.messages('codex:one').messages[0].fragments[0].text, body);
    assert.equal(store.allSessions().length, 1);
  }
});

test('a truncated reimport retains the saved tail and retries when the rollout is complete', async t => {
  const { dir, library, store, rollout } = await fixture(t);
  const file = await rollout(dir, prompt('first'), prompt('last'));
  await library.setupSources(['codex'], { path: dir });
  await library.importSessions();
  const revision = store.revision('codex:one');
  await writeFile(file, transcript(dir, prompt('first')) + '{"type":"response_item","payload":');
  for (let i = 0; i < 2; i++) {
    assert.equal((await library.importSessions()).failed, 1);
    assert.equal(store.revision('codex:one'), revision);
    assert.equal(store.getSession('codex:one')?.activity?.userMessages, 2);
    assert.match(store.getSession('codex:one')?.coverage?.note ?? '', /previous saved history/);
  }
  await rollout(dir, prompt('first'), prompt('last'), prompt('more'));
  assert.equal((await library.importSessions()).imported, 1);
  assert.equal(store.getSession('codex:one')?.activity?.userMessages, 3);
  assert.equal(store.getSession('codex:one')?.coverage?.history, 'complete');
});

test('unchanged discovery keeps the latest model beyond the preview window', async t => {
  const { dir, library, store, rollout } = await fixture(t);
  const turn = (model: string) => ({ type: 'turn_context', payload: { model } });
  await rollout(dir, turn('early'), ...Array.from({ length: 100 }, (_, i) => prompt(String(i))), turn('latest'));
  await library.setupSources(['codex'], { path: dir });
  await library.importSessions();
  assert.equal(store.getSession('codex:one')?.model, 'latest');
  assert.equal((await library.importSessions()).unchanged, 1);
  assert.equal(store.getSession('codex:one')?.model, 'latest');
});

test('Codex deduplicates native replays across pages but preserves identical independent prompts', async t => {
  const { dir, library, store, rollout } = await fixture(t);
  const row = prompt('again', 'native');
  await rollout(dir, row, ...Array.from({ length: 201 }, () => prompt('again')), row, prompt('again', 'different'));
  await library.setupSources(['codex'], { path: dir });
  await library.importSessions();
  assert.equal(store.getSession('codex:one')?.activity?.userMessages, 203);
});

test('data-prefixed prompts survive while inline media stays out of conversation fragments', async t => {
  const { dir, library, store, rollout } = await fixture(t);
  const text = 'data: please compare the two columns';
  await rollout(dir, prompt(text), prompt('data:image/png;base64,AQID'), prompt('DATA:;base64,AQID'));
  await library.setupSources(['codex'], { path: dir });
  await library.importSessions();
  assert.equal(store.getSession('codex:one')?.activity?.userMessages, 1);
  assert.deepEqual(store.messages('codex:one').messages.flatMap(m => m.fragments.map(f => f.text)), [text]);
});

test('a worker inherits the approved history location without inheriting shell credentials', async t => {
  const { dir, library, open, rollout } = await fixture(t);
  const before = process.env.CODEX_HOME;
  t.after(() => { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before; });
  const approved = join(dir, 'approved'), other = join(dir, 'unrelated');
  await rollout(approved, prompt('approved'));
  await rollout(other, prompt('unrelated'));
  process.env.CODEX_HOME = approved;
  await library.setupSources(['codex'], { autoImport: true });
  process.env.CODEX_HOME = other;
  const worker = open();
  try {
    worker.importer.automatic(['codex']);
    await worker.importer.settled();
    assert.equal(worker.store.getSession('codex:one')?.directory, approved);
    assert.doesNotMatch(JSON.stringify(worker.store.setting('sourceRoots')), /TOKEN|SECRET|PASSWORD/);
    await worker.setupSources(['codex'], { defaultPath: true });
    assert.equal((await worker.importer.adapters[0].discover()).sessions[0].session.directory, other);
  } finally { worker.close(); }
});
