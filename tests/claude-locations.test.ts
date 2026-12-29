import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, opendir, rm, symlink, writeFile } from 'node:fs/promises';
import type { Dir } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claudeLocations, computerRoots, createClaudeLocationScanner, excludedScanPaths, searchClaudeHomes } from '../server/adapters/claude-locations';
import { createClaudeAdapter } from '../server/adapters/claude';
import { Importer } from '../server/importer';
import { SessionGraphStore } from '../server/store';
import { blankSession } from '../server/adapters/common';
import { withSourcePaths } from '../server/source-paths';

test('explicit search respects pinned overrides and persists new homes across restarts', async t => {
  const root = await fixture(t), db = join(root, 'library.sqlite'), home = join(root, 'archive', '.claude');
  await mkdir(join(home, 'projects'), { recursive: true });
  const store = new SessionGraphStore(db);
  try {
    store.setting('sourceRoots', { 'claude-code': { HOME: root, CLAUDE_CONFIG_DIR: home } });
    const blocked = await searchClaudeHomes(store, async () => assert.fail('unexpected scan'));
    assert.match(blocked.warnings.join(' '), /CLAUDE_CONFIG_DIR/);
    store.setting('sourceRoots', { 'claude-code': { HOME: root } });
    const result = await searchClaudeHomes(store, async () => [root]);
    assert.deepEqual(result, { count: 1, pending: false, warnings: [] });
  } finally { store.close(); }
  const reopened = new SessionGraphStore(db);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.setting('claudeHomes'), [home]);
});

test('ordinary Claude discovery checks default, saved and previously imported homes only', async t => {
  const root = await fixture(t);
  const store = new SessionGraphStore(':memory:');
  t.after(() => store.close());
  store.setting('sourceRoots', { 'claude-code': { HOME: root } });
  store.setting('claudeHomes', [join(root, 'remembered')]);
  for (const name of ['.claude', 'remembered', 'previous', 'unrelated/.claude']) {
    await mkdir(join(root, name, 'projects'), { recursive: true });
  }
  store.upsert({ session: blankSession('claude-code', 'previous'), revision: 'v1',
    locator: { path: join(root, 'previous', 'projects', 'app', `${randomUUID()}.jsonl`) } });
  let locations: string[] = [];
  const adapter = withSourcePaths({ ...createClaudeAdapter(), async detect() {
    const found = await claudeLocations();
    locations = found.homes;
    assert.equal(found.pending, false);
    return true;
  } }, store);
  await adapter.detect();
  assert.deepEqual(locations, ['.claude', 'remembered', 'previous'].map(name => join(root, name)));
  store.setting('sourcePaths', { 'claude-code': join(root, 'custom') });
  await adapter.detect();
  assert.deepEqual(locations, [join(root, 'custom')]);
});

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'sessiongraph-claude-locations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function file(path: string, content = '') {
  await mkdir(dirname(path), { recursive: true }); await writeFile(path, content);
}

test('computer-wide discovery finds all readable users, mounted drives, and renamed homes without opening files', async t => {
  const root = await fixture(t), current = join(root, 'Users', 'alice', '.claude'), bob = join(root, 'Users', 'bob', '.claude');
  const external = join(root, 'Volumes', 'Archive', 'custom-agent-home'), legacy = join(root, 'opt', 'other-user', '.claude');
  await file(join(current, 'projects', 'app', `${randomUUID()}.jsonl`), 'not read during directory discovery');
  await file(join(bob, 'projects', 'app', `${randomUUID()}.jsonl`));
  await file(join(external, 'projects', 'app', `${randomUUID()}.jsonl`));
  await file(join(legacy, 'transcripts', 'old-export.jsonl'));
  await file(join(root, 'unrelated', 'projects', 'app', 'not-a-session.jsonl'));
  await file(join(current, 'settings.json'), 'not JSON and must never be parsed');
  const scan = createClaudeLocationScanner({ roots: async () => [root], preferredHome: () => current, now: () => 0 });
  const found = await scan();
  assert.deepEqual(new Set(found.homes), new Set([current, bob, external, legacy]));
  assert.equal(found.pending, false); assert.deepEqual(found.warnings, []);
});

test('computer-wide discovery resumes bounded slices, shares concurrent requests, and closes directory handles', async t => {
  const root = await fixture(t), current = join(root, 'alice', '.claude'), remote = join(root, 'archive', 'deep', '.claude');
  await file(join(current, 'projects', 'app', `${randomUUID()}.jsonl`));
  await file(join(remote, 'projects', 'app', `${randomUUID()}.jsonl`));
  let clock = 0, opened = 0;
  const handles: Dir[] = [];
  const scan = createClaudeLocationScanner({
    roots: async () => [root], preferredHome: () => current, now: () => clock, maxEntries: 1,
    openDirectory: (async (...args: Parameters<typeof opendir>) => { opened++; const handle = await opendir(...args); handles.push(handle); return handle; }) as typeof opendir,
  });
  const firstJob = scan(), sameJob = scan();
  assert.equal(firstJob, sameJob);
  let found = await firstJob;
  assert.equal(found.pending, true); assert.ok(found.warnings.some(w => w.includes('still in progress')));
  const before = opened; assert.equal(await scan(), found); assert.equal(opened, before);
  for (let i = 0; i < 100 && found.pending; i++) { clock += 1_001; found = await scan(); }
  assert.equal(found.pending, false); assert.ok(found.homes.includes(remote));
  assert.ok(!found.warnings.some(w => w.includes('still in progress')));
  for (const handle of handles) await assert.rejects(async () => handle.read(), { code: 'ERR_DIR_CLOSED' });
});

test('time budgets pause directory enumeration without capping discovery depth', async t => {
  const root = await fixture(t), current = join(root, 'alice', '.claude');
  await mkdir(join(current, 'projects'), { recursive: true });
  let clock = 0;
  const timed = createClaudeLocationScanner({
    roots: async () => [root], preferredHome: () => current, now: () => clock,
    openDirectory: (async (path: string) => { clock += 2_001; return opendir(path); }) as typeof opendir,
  });
  assert.equal((await timed()).pending, true);
  const deep = join(root, ...Array.from({ length: 130 }, () => 'd'), '.claude', 'projects');
  await mkdir(deep, { recursive: true });
  const scan = createClaudeLocationScanner({ roots: async () => [root], preferredHome: () => current, now: () => 0 });
  const found = await scan();
  assert.equal(found.pending, false);
  assert.ok(found.homes.includes(dirname(deep)));
});

test('a stalled directory cannot hold the import lock or start overlapping Claude scans', async t => {
  const root = await fixture(t), current = join(root, 'alice', '.claude');
  await mkdir(join(current, 'projects'), { recursive: true });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let opened = 0;
  const scan = createClaudeLocationScanner({
    roots: async () => [root], preferredHome: () => current, sliceMs: 50, now: () => 0,
    openDirectory: (async (path: string) => {
      opened++;
      entered();
      await blocked;
      return opendir(path);
    }) as typeof opendir,
  });
  const store = new SessionGraphStore(':memory:');
  const importer = new Importer(store, [createClaudeAdapter(scan, () => current)]);
  t.after(() => store.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  importer.start(['claude-code']);
  try {
    await started;
    t.mock.timers.tick(51);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal((await Promise.race([scan(), Promise.resolve(null)]))?.pending, true);
    assert.deepEqual((await scan()).homes, [current]);
    await importer.settled();
    assert.equal(store.importActive(), false);
    assert.match(importer.status.warnings!.join(' '), /still in progress/);
    assert.equal(opened, 1);
  } finally {
    release();
    await importer.settled();
  }
});

test('detect alone expires an empty scan so a newly available home can be imported', async t => {
  const root = await fixture(t), home = join(root, 'a', '.claude');
  let clock = 0, scans = 0;
  const scan = createClaudeLocationScanner({ roots: async () => { scans++; return [root]; }, preferredHome: () => home, now: () => clock });
  const adapter = createClaudeAdapter(scan, () => home);
  assert.equal(await adapter.detect(), false);
  await mkdir(join(root, 'b', '.claude', 'projects'), { recursive: true });
  clock = 299_999;
  assert.equal(await adapter.detect(), false);
  clock++;
  assert.equal(await adapter.detect(), true);
  assert.equal(scans, 2);
});

test('completed scans restart after five minutes even when sources are checked frequently', async t => {
  const root = await fixture(t), current = join(root, 'alice', '.claude'), added = join(root, 'new-user', '.claude');
  await mkdir(join(current, 'projects'), { recursive: true });
  let clock = 0;
  const scan = createClaudeLocationScanner({ roots: async () => [root], preferredHome: () => current, now: () => clock });
  assert.equal((await scan()).pending, false);
  await mkdir(join(added, 'projects'), { recursive: true });
  for (clock = 60_000; clock < 300_000; clock += 60_000) assert.ok(!(await scan()).homes.includes(added));
  assert.ok((await scan()).homes.includes(added));
});

test('permission failures, disappearing directories, and virtual paths do not block other histories', async t => {
  const root = await fixture(t), current = join(root, 'alice', '.claude'), blocked = join(root, 'protected'), virtual = join(root, 'proc');
  await mkdir(join(current, 'projects'), { recursive: true });
  await mkdir(blocked); await mkdir(join(virtual, '.claude', 'projects'), { recursive: true });
  const scan = createClaudeLocationScanner({
    roots: async () => [root, join(root, 'missing')], preferredHome: () => current, now: () => 0, excluded: [virtual],
    openDirectory: (async (path: string) => {
      if (path === blocked) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      return opendir(path);
    }) as typeof opendir,
  });
  const found = await scan();
  assert.deepEqual(found.homes, [current]); assert.equal(found.pending, false);
  assert.ok(found.warnings.some(w => w.includes('1 unreadable or protected')));
  assert.deepEqual(excludedScanPaths('linux'), ['/dev', '/proc', '/sys', '/run']);
  assert.ok(excludedScanPaths('darwin').includes('/System/Volumes'));
  assert.deepEqual(await computerRoots('linux'), ['/']);
});

test('symlink cycles, linked homes, and linked transcript files are not traversed', { skip: process.platform === 'win32' }, async t => {
  const root = await fixture(t), outside = await fixture(t), current = join(root, 'alice', '.claude');
  await mkdir(join(current, 'projects'), { recursive: true });
  await file(join(outside, '.claude', 'projects', 'app', `${randomUUID()}.jsonl`));
  await symlink(root, join(root, 'cycle'));
  await symlink(join(outside, '.claude'), join(root, '.claude'));
  await mkdir(join(root, 'custom', 'projects', 'app'), { recursive: true });
  await symlink(join(outside, 'missing.jsonl'), join(root, 'custom', 'projects', 'app', `${randomUUID()}.jsonl`));
  const scan = createClaudeLocationScanner({ roots: async () => [root], preferredHome: () => current, now: () => 0 });
  assert.deepEqual((await scan()).homes, [current]);
});

test('pending searches remain importable and disclose progress even before finding any history', async t => {
  const root = await fixture(t);
  const adapter = createClaudeAdapter(async () => ({ homes: [], pending: true, warnings: ['Search is still in progress.'] }), () => root);
  const store = new SessionGraphStore(':memory:'); t.after(() => store.close());
  const importer = new Importer(store, [adapter]);
  assert.equal((await importer.sources())[0].available, true);
  importer.start(['claude-code']); await importer.settled();
  assert.equal(importer.status.failed, 0); assert.deepEqual(importer.status.warnings, ['Search is still in progress.']);
});

test('computer-wide discovery skips dependency and Git internals, and availability checks reuse the last pass', async t => {
  const root = await fixture(t), current = join(root, 'alice', '.claude'), later = join(root, 'bob', '.claude');
  await file(join(current, 'projects', 'app', `${randomUUID()}.jsonl`));
  await file(join(root, 'app', 'node_modules', 'pkg', '.claude', 'projects', 'p', `${randomUUID()}.jsonl`));
  await file(join(root, 'app', '.git', 'objects', '.claude', 'projects', 'p', `${randomUUID()}.jsonl`));
  let clock = 0;
  const scan = createClaudeLocationScanner({ roots: async () => [root], preferredHome: () => current, now: () => clock });
  assert.deepEqual((await scan()).homes, [current]);
  await file(join(later, 'projects', 'app', `${randomUUID()}.jsonl`));
  clock = 400_000;
  assert.deepEqual((await scan(true)).homes, [current], 'reuse answers from the last pass without scanning');
  assert.deepEqual(new Set((await scan()).homes), new Set([current, later]));
});
