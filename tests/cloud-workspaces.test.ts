import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { blankMessage, blankSession } from '../server/adapters/common';
import { BackgroundCloud, backgroundStatus, configureCloud, deviceProjects, syncCheckpoints } from '../server/background-cloud';
import { runCli } from '../server/cli';
import { LibraryService } from '../server/library-service';
import { codexAdapter } from '../server/adapters/codex';
import { connections, credential, identifyLegacy, progressKey, saveGrants, workspaceList } from '../server/cloud-workspaces';
import { fingerprint } from '../server/library-query';
import { SessionGraphStore } from '../server/store';
import { semanticVersion } from '../server/semantic/text';
import { MODEL_KEY } from '../server/semantic/model';
import { cloudClient, cloudConnect } from '../server/cloud-sync';
import { setupPlan } from '../server/sync-setup';

const random = () => randomBytes(32).toString('base64url');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const grant = (slug: string) => ({
  id: random(), slug, label: slug.toUpperCase(), token: `${random()}.${random()}`, expires: Date.now() + 86400000,
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'sessiongraph-workspaces-'));
  const env = process.env.SESSIONGRAPH_CLOUD_TOKEN;
  delete process.env.SESSIONGRAPH_CLOUD_TOKEN;
  t.after(async () => {
    if (env === undefined) delete process.env.SESSIONGRAPH_CLOUD_TOKEN;
    else process.env.SESSIONGRAPH_CLOUD_TOKEN = env;
    await rm(dir, { recursive: true, force: true });
  });
  const open = () => new SessionGraphStore(join(dir, 'sessiongraph.sqlite'));
  const worker: string[] = [];
  const io = {
    openLibrary: () => new LibraryService(open(), [{ ...codexAdapter, async detect() { return true; },
      async discover() { return { projects: [], sessions: [], warnings: [] }; } }]),
    async manageWorker(_path: string, action: string) { worker.push(action); },
  };
  async function cli(...args: string[]) {
    let output = '';
    const exit = await runCli([...args, '--json', '--data-dir', dir], {
      ...io, stdout: text => { output += text; }, stderr() {},
    });
    return { exit, ...JSON.parse(output) };
  }
  return { dir, cli, open, io, worker };
}

function history(store: SessionGraphStore, name = 'one', directory = '', source = 'codex') {
  const c = { session: blankSession(source, name, directory), revision: '1', locator: {} };
  store.upsert(c);
  store.replace(c, [blankMessage('prompt', 10, 'user')], false);
  return store.getSession(c.session.id)!;
}

test('a widened project policy cancels setup before sending session IDs or enabling the worker', async t => {
  const { open, cli, dir, worker } = await fixture(t);
  const store = open(), path = join(dir, 'one');
  t.after(() => store.close());
  saveGrants(store, undefined, [grant('work')]);
  store.setting('selected', ['codex']);
  history(store, 'one', path);
  history(store, 'two', join(dir, 'two'));
  const routes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    routes.push(url.split('/').at(-1)!);
    const { selection } = JSON.parse(String(init.body));
    return Response.json(selection
      ? { version: random(), mode: 'selected', ids: selection.projects.map((p: { id: string }) => p.id) }
      : { version: random(), mode: 'all', ids: [] });
  });
  const result = await cli('sync', '--to', 'work', '--include', path, '--auto', '--yes');
  assert.match(result.error.message, /selection changed/);
  assert.deepEqual(routes, ['projects', 'projects', 'projects']);
  assert.deepEqual(worker, []);
  assert.equal(connections(store)[0].auto, undefined);
});

test('rejected setup restores prior restrictions using the version of its own write', async t => {
  const { open, cli } = await fixture(t);
  const store = open(), id = 'b'.repeat(64);
  t.after(() => store.close());
  saveGrants(store, undefined, [grant('work')]);
  store.setting('selected', ['codex']);
  let policy = { version: random(), mode: 'selected', ids: [id] };
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { version, selection } = JSON.parse(String(init.body));
    if (selection) {
      assert.equal(version, policy.version);
      store.setting('selected', []);
      policy = { version: random(), mode: selection.mode, ids: selection.projects?.map((p: { id: string }) => p.id) ?? [] };
    }
    return Response.json(policy);
  });
  const result = await cli('sync', '--to', 'work', '--all', '--yes');
  assert.equal(result.exit, 2);
  assert.deepEqual(policy.ids, [id]);
  assert.equal(policy.mode, 'selected');
  assert.equal(connections(store)[0].manual, undefined);
});

test('logout invalidates remote settings in flight', async t => {
  const { io, cli } = await fixture(t);
  const service = io.openLibrary(), { store } = service;
  t.after(() => service.close());
  saveGrants(store, undefined, [grant('work')]);
  store.setting('selected', ['codex']);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ revoked: true }));
  await assert.rejects(cloudConnect(service, { once: true }, async () => {
    assert.equal((await cli('logout', 'work')).exit, 0);
    return { settings: { selected: [], autoImport: true, access: 'conversation' } };
  }), /connection changed/);
  assert.deepEqual(store.selected(), ['codex']);
  assert.equal(store.autoImportEnabled(), false);
});

test('a Git origin change invalidates preview and automatic acknowledgements without a new message', async t => {
  const { open, cli, dir } = await fixture(t);
  const store = open(), version = random();
  t.after(() => store.close());
  saveGrants(store, undefined, [grant('work')]);
  store.setting('selected', ['codex']);
  const policy = { version, mode: 'all' as const, ids: [] };
  await configureCloud(store, ['codex'], false, undefined, async () => policy);
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args]);
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://example.org/team/one.git');
  history(store, 'one', dir);
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') return new Response();
    if (url.endsWith('/projects')) return Response.json(policy);
    if (url.endsWith('/check')) return Response.json({ projectVersion: version, revisions: [null] });
    if (url.endsWith('/start')) {
      sent.push(JSON.parse(String(init.body)).session.repository);
      return Response.json({ ticket: 't', uploads: [{ url: 'https://test.s3.us-east-1.amazonaws.com/part', headers: {} }] });
    }
    return Response.json({ saved: true });
  });
  const watch = async () => { const cloud = new BackgroundCloud(store); cloud.check(); await cloud.idle(); };
  await watch(); await watch();
  git('remote', 'set-url', 'origin', 'https://example.org/team/two.git');
  await watch();
  assert.deepEqual(sent, ['one', 'two']);
  git('remote', 'set-url', 'origin', 'https://example.org/team/three.git');
  assert.equal((await cli('sync', '--dry-run')).data.workspaces[0].unchanged, 0);
});

test('a full wave of rejected uploads cannot starve a later healthy snapshot', async t => {
  const { open } = await fixture(t);
  const store = open(), version = random();
  t.after(() => store.close());
  saveGrants(store, undefined, [grant('work')]);
  store.setting('selected', ['codex']);
  const policy = { version, mode: 'all' as const, ids: [] };
  await configureCloud(store, ['codex'], false, undefined, async () => policy);
  for (let i = 0; i < 9; i++) history(store, `item${i}`);
  const attempts: string[] = [];
  let healthy = '';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') return new Response();
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/projects')) return Response.json(policy);
    if (url.endsWith('/check')) {
      healthy ||= body.ids.at(-1);
      return Response.json({ projectVersion: version, revisions: body.ids.map(() => null) });
    }
    if (url.endsWith('/start')) {
      attempts.push(body.session.id);
      if (body.session.id !== healthy) return new Response(null, { status: 413 });
      return Response.json({ ticket: 't', uploads: [{ url: 'https://test.s3.us-east-1.amazonaws.com/part', headers: {} }] });
    }
    return Response.json({ saved: true });
  });
  for (let i = 0; i < 2; i++) {
    const cloud = new BackgroundCloud(store);
    cloud.check(); await cloud.idle();
    assert.match(backgroundStatus(store).cloud!.error!, /8 failed/);
  }
  assert.equal(attempts.filter(id => id === healthy).length, 1);
  assert.equal(attempts.length, 17);
});

test('Local only withdraws saved approvals for future plain syncs and the login worker', async t => {
  const { open, cli, io, worker } = await fixture(t);
  const store = open();
  t.after(() => store.close());
  store.setting('selected', ['codex']);
  saveGrants(store, undefined, [grant('work')]);
  await configureCloud(store, ['codex'], false, undefined, async () => ({ version: random(), mode: 'all', ids: [] }));
  history(store);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected upload'); });
  const exit = await runCli(['sync', '--configure'], { ...io, stdout() {}, stderr() {},
    async ask(question) { assert.match(question, /2\. Local only/); return '2'; } });
  assert.equal(exit, 0);
  assert.deepEqual(worker, ['disable']);
  assert.equal(workspaceList(store)[0].configured, false);
  assert.deepEqual((await cli('sync')).data.workspaces, []);
  const cloud = new BackgroundCloud(store); cloud.check(); await cloud.idle();
  assert.equal(fetch.mock.callCount(), 0);
});

test('doctor identifies an unsupported selection and it can be deselected without purging', async t => {
  const { open, cli } = await fixture(t);
  const store = open();
  t.after(() => store.close());
  store.setting('selected', ['codex', 'retired-adapter']);
  history(store, 'old', '', 'retired-adapter');
  const report = await cli('doctor');
  assert.equal(report.exit, 1);
  assert.ok(report.data.checks.some((c: any) => c.name === 'retired-adapter' && !c.ok));
  assert.equal((await cli('sources', 'remove', 'retired-adapter')).exit, 0);
  assert.equal((await cli('doctor')).exit, 0);
  assert.ok(store.getSession('retired-adapter:old'));
});

test('the custom project picker counts only histories from the chosen sources', async t => {
  const { open, dir } = await fixture(t);
  const store = open(), work = grant('work');
  t.after(() => store.close());
  store.setting('selected', ['codex', 'cursor']);
  history(store, 'a', join(dir, 'apple'));
  history(store, 'b', join(dir, 'berry'), 'cursor');
  history(store, 'c', join(dir, 'apple'), 'cursor');
  const answers = ['4', '1', '2', '1', '2', 'y'], questions: string[] = [];
  const plan = await setupPlan(store, { ...work, key: 'k' }, {
    ...cloudClient(work.token), async projects() { return { version: random(), mode: 'all', ids: [] }; },
  }, { configure: true }, async q => {
    questions.push(q);
    assert.ok(answers.length);
    return answers.shift()!;
  });
  assert.match(questions[3], /apple · 1 history/);
  assert.doesNotMatch(questions[3], /berry/);
  assert.deepEqual(plan?.config?.sources, ['codex']);
  assert.equal(plan?.config?.projects, 1);
});

test('the app picker updates the saved project count only for the edited workspace', async t => {
  const { open, dir, cli } = await fixture(t);
  const store = open(), path = join(dir, 'one');
  t.after(() => store.close());
  store.setting('selected', ['codex']);
  history(store, 'one', path);
  saveGrants(store, undefined, [grant('work'), grant('personal')]);
  const all = { mode: 'all' as const, version: random(), ids: [] };
  for (const slug of ['work', 'personal']) await configureCloud(store, ['codex'], false, undefined, async () => all, undefined, slug);
  const id = fingerprint(['directory', path]);
  let policy: { mode: string; version: string; ids: string[] } = all;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { selection } = JSON.parse(String(init.body));
    if (selection) policy = { version: random(), mode: selection.mode, ids: selection.projects?.map((p: { id: string }) => p.id) ?? [] };
    return Response.json(policy);
  });
  await deviceProjects(store, { workspace: 'work', mode: 'selected', version: policy.version, ids: [id] });
  assert.deepEqual((await cli('status')).data.workspaces.map((w: any) => w.projects), [1, 'all']);
  await deviceProjects(store, { workspace: 'work', mode: 'all', version: policy.version, confirmed: true });
  assert.equal((await cli('status', '--to', 'work')).data.workspaces[0].projects, 'all');
});

test('one-time uploads recheck source approval after receiving remote checkpoints', async t => {
  const { open, cli } = await fixture(t);
  const store = open(), work = grant('work'), version = random();
  t.after(() => store.close());
  process.env.SESSIONGRAPH_CLOUD_TOKEN = work.token;
  store.setting('selected', ['codex']);
  history(store);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/workspace')) return Response.json(work);
    if (url.endsWith('/projects')) return Response.json({ version, mode: 'all', ids: [] });
    calls.push(url.split('/').at(-1)!);
    store.setting('selected', []);
    return Response.json({ projectVersion: version, revisions: [null] });
  });
  const result = await cli('sync', '--to', 'work', '--yes');
  assert.match(result.data.workspaces[0].error, /settings changed/);
  assert.deepEqual(calls, ['check']);
});

test('disabling semantic search while committing a conversation stops vector export', async t => {
  const { open, cli } = await fixture(t);
  const store = open(), version = random();
  t.after(() => store.close());
  saveGrants(store, undefined, [grant('work')]);
  store.setting('selected', ['codex']);
  store.setting('semantic', { enabled: true });
  const s = history(store);
  store.db.prepare('INSERT INTO semantic_sessions VALUES (?,?,?,?,?)').run(s.id, semanticVersion(s), MODEL_KEY, 1, 1);
  store.db.prepare('INSERT INTO semantic_chunks VALUES (?,?,?,?)').run(s.id, 0, 'excerpt', Buffer.from(new Float32Array(768).fill(1).buffer));
  const policy = { version, mode: 'all' as const, ids: [] };
  await configureCloud(store, ['codex'], false, undefined, async () => policy);
  let indexed = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') return new Response();
    if (url.endsWith('/projects')) return Response.json(policy);
    if (url.endsWith('/check')) return Response.json({ projectVersion: version, revisions: [null], indexed: [null] });
    if (url.endsWith('/start')) return Response.json({ ticket: 't', uploads: [{ url: 'https://test.s3.us-east-1.amazonaws.com/part', headers: {} }] });
    if (url.endsWith('/commit')) store.setting('semantic', { enabled: false });
    if (url.endsWith('/index')) indexed = true;
    return Response.json({ saved: true, indexed: 1 });
  });
  const result = await cli('sync', '--to', 'work', '--semantic');
  assert.match(result.data.workspaces[0].error, /settings changed/);
  assert.equal(indexed, false);
  assert.equal(store.db.prepare('SELECT * FROM workspace_checkpoints').get(), undefined);
});

test('browser login verifies callback state and exchanges a verifier only with Cloud; a second login reuses the device', async t => {
  const { dir, cli } = await fixture(t);
  const personal = grant('personal'), work = grant('work');
  const fetchLocal = globalThis.fetch;
  let challenge = '', calls = 0;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, 'https://app.sessiongraph.ai/api/v1/cli/exchange');
    assert.equal(init.redirect, 'error');
    const { verifier, known } = JSON.parse(String(init.body));
    assert.equal(hash(verifier), challenge);
    calls++;
    assert.equal(known.length, calls === 1 ? 0 : 2);
    return Response.json({ workspaces: [personal, work].map(({ token, ...w }) =>
      calls === 1 ? { ...w, token } : { ...w, digest: hash(token) }) });
  });
  for (const action of ['connected', 'connected', 'canceled', 'failed']) {
    let output = '';
    let show!: (url: URL) => void;
    const link = new Promise<URL>(resolve => { show = resolve; });
    const result = runCli(['login', '--json', '--no-browser', '--data-dir', dir], {
      stdout: text => { output += text; },
      stderr: text => { show(new URL(text.trim().split('\n').at(-1)!)); },
    });
    const url = await link;
    assert.equal(url.origin, 'https://app.sessiongraph.ai');
    assert.equal(url.pathname, '/login/cli');
    const params = url.searchParams;
    assert.equal(params.has('verifier'), false);
    challenge = params.get('challenge')!;
    const callback = new URL(`http://127.0.0.1:${params.get('port')}/callback`);
    callback.searchParams.set('code', `cli_${random()}.${random()}`);
    assert.equal((await fetchLocal(callback)).status, 400);
    callback.searchParams.set('state', params.get('state')!);
    if (action === 'canceled') callback.searchParams.set('error', 'denied');
    if (action === 'failed') t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
    const response = await fetchLocal(callback, { redirect: 'manual' });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), `https://app.sessiongraph.ai/login/cli/${action}`);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(await result, action === 'connected' ? 0 : 1);
    for (const w of [personal, work]) assert.ok(!output.includes(w.token));
    const files = (await readdir(dir)).filter(name => name.endsWith('.cloud'));
    assert.equal(files.length, 2);
    if (process.platform !== 'win32') for (const file of files)
      assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
  }
  assert.equal(calls, 2);
  const list = await cli('workspaces');
  assert.deepEqual(list.data.workspaces.map((w: any) => [w.slug, w.automatic]), [['personal', false], ['work', false]]);
  assert.equal((await cli('sync')).exit, 2);
  assert.equal((await cli('sync', '--to', 'unknown')).exit, 2);
  assert.equal(calls, 2, 'no uploads or network requests without setup');
});

test('legacy automatic sync keeps its approvals; independent workspaces filter before sending IDs and checkpoint separately', async t => {
  const { dir, cli, open } = await fixture(t);
  const personal = grant('personal'), work = grant('work');
  const store = open();
  t.after(() => store.close());
  store.setting('selected', ['codex']);
  const ids = ['office', 'private', 'unassigned'];
  for (const name of ids) {
    const session = blankSession('codex', name, name === 'unassigned' ? '' : join(dir, name));
    const candidate = { session, revision: 'v1', locator: {} };
    store.upsert(candidate);
    store.replace(candidate, [blankMessage('msg', 1, 'user')], false);
  }
  const version = random();
  const all = { mode: 'all' as const, version, ids: [] };
  await configureCloud(store, ['codex'], false, personal.token, async () => all);
  const checked = new Map<string, string[][]>([['personal', []], ['work', []]]);
  const revisions = new Map<string, string>();
  let workIDs: string[] = [], failWork = true;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'PUT') return new Response();
    const auth = new Headers(init.headers).get('Authorization');
    const space = [personal, work].find(w => auth === `Bearer ${w.token}`)!;
    assert.ok(space);
    const body = JSON.parse(String(init.body));
    const route = path.split('/').at(-1);
    if (route === 'workspace') return Response.json(personal);
    if (route === 'projects') {
      if (body.selection) {
        assert.equal(space, work);
        workIDs = body.selection.projects.map((p: any) => p.id);
      }
      return Response.json(space === personal ? all : { version, mode: 'selected', ids: workIDs });
    }
    if (route === 'check') {
      if (space === work && failWork) throw new Error('offline');
      checked.get(space.slug)!.push(body.ids);
      return Response.json({ projectVersion: version, revisions: body.ids.map(() => null) });
    }
    if (route === 'start') {
      const ticket = `${space.slug}:${body.session.id}`;
      revisions.set(ticket, body.revision);
      return Response.json({ ticket, uploads: [{ url: 'https://test.s3.us-east-1.amazonaws.com/part', headers: {} }] });
    }
    if (route === 'commit') return Response.json({ saved: revisions.has(body.ticket) });
    if (route === 'logout') return Response.json({ revoked: space === work });
    throw new Error('Unexpected request');
  });
  await identifyLegacy(store);
  assert.equal(workspaceList(store)[0].automatic, true);
  saveGrants(store, store.setting('cloudGeneration'), [work]);
  process.env.SESSIONGRAPH_CLOUD_TOKEN = personal.token;
  assert.equal((await cli('sync', '--all', '--yes')).exit, 2);
  const workSetup = await cli('sync', '--to', 'work', '--include', join(dir, 'office'), '--auto', '--yes');
  assert.equal(workSetup.exit, 1, 'initial transfer failed, saved settings remain retryable');
  assert.deepEqual(workIDs, [fingerprint(['directory', join(dir, 'office')])]);
  assert.equal((await cli('sync', '--to', 'work', '--dry-run')).data.workspaces[0].selected, 1);
  const sync = async () => { const cloud = new BackgroundCloud(store); cloud.check(); await cloud.idle(); };
  await sync();
  assert.equal(checked.get('personal')![0].length, 3);
  assert.equal((await cli('status', '--to', 'personal')).data.workspaces[0].error, undefined);
  assert.match((await cli('status', '--to', 'work')).data.workspaces[0].error, /interrupted/);
  failWork = false;
  await sync();
  await sync();
  assert.deepEqual(checked.get('work'), [[fingerprint(['session', 'codex:office'])]]);
  assert.equal(checked.get('personal')!.length, 1);
  assert.equal(revisions.size, 4);
  assert.equal((await cli('sync', '--no-auto', '--to', 'work')).exit, 0);
  assert.deepEqual(workspaceList(store).map(w => w.automatic), [true, false]);
  assert.equal((await cli('logout', 'work')).exit, 0);
  assert.deepEqual(workspaceList(store).map(w => w.slug), ['personal']);
  assert.equal((await readdir(dir)).filter(name => name.endsWith('.cloud')).length, 1);
  await sync();
  assert.equal(checked.get('personal')!.length, 1);
});

test('first sync guides setup; later runs reuse only approved destinations and hand off checkpoints to one worker', async t => {
  const { dir, cli, open, io, worker } = await fixture(t);
  const personal = grant('personal'), work = grant('work'), store = open();
  t.after(() => store.close());
  saveGrants(store, undefined, [personal, work]);
  for (const name of ['office', 'scratch']) {
    const session = blankSession('codex', name, name === 'scratch' ? '' : join(dir, name));
    const c = { session, revision: 'v1', locator: {} };
    store.upsert(c);
    store.replace(c, [blankMessage('msg', 1, 'user')], false);
  }
  const policies = new Map(), saved = new Map();
  const requests: string[] = [];
  let commits = 0, checks = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') return new Response();
    const auth = new Headers(init.headers).get('Authorization');
    const w = [personal, work].find(w => auth === `Bearer ${w.token}`)!;
    requests.push(w.slug);
    const body = JSON.parse(String(init.body));
    const route = url.split('/').at(-1);
    if (route === 'projects') {
      if (body.selection) policies.set(w.slug, { version: random(), mode: body.selection.mode,
        ids: body.selection.projects?.map((p: { id: string }) => p.id) ?? [] });
      return Response.json(policies.get(w.slug) ?? { version: random(), mode: 'unconfigured', ids: [] });
    }
    if (route === 'check') {
      checks++;
      return Response.json({ projectVersion: policies.get(w.slug).version, revisions: body.ids.map((id: string) => saved.get(w.slug + id) ?? null) });
    }
    if (route === 'start') {
      saved.set(w.slug + body.session.id, body.revision);
      return Response.json({ ticket: random(), uploads: [{ url: 'https://test.s3.us-east-1.amazonaws.com/part', headers: {} }] });
    }
    if (route === 'commit') { commits++; return Response.json({ saved: true }); }
    if (route === 'logout') return Response.json({ revoked: true });
    throw Error(route);
  });
  async function terminal(args: string[], answers: string[]) {
    let text = '';
    const code = await runCli(['sync', ...args], { ...io, stdout: s => { text += s; }, stderr() {},
      async ask(question) { text += question; assert.ok(answers.length, question); return answers.shift()!; } });
    assert.equal(code, 0, text);
    assert.deepEqual(answers, []);
    return text;
  }
  const cancelled = await terminal([], ['1', '1', '1', '1', 'n']);
  assert.match(cancelled, /2 histories.*partial/);
  assert.equal(policies.size, 0);
  assert.equal(commits, 0);
  assert.deepEqual(worker, []);
  assert.match(await terminal([], ['1', '1', '1', 'yes']), /2 uploaded/);
  assert.deepEqual(worker, ['enable']);
  assert.equal(commits, 2);
  assert.equal(checks, 1);
  const cloud = new BackgroundCloud(store);
  cloud.check(); await cloud.idle();
  assert.equal(checks, 1, 'no repeated background uploads on restart');
  assert.match(await terminal([], []), /2 unchanged/);
  assert.deepEqual([...new Set(requests)], ['personal']);
  const before = requests.length;
  await terminal(['--local'], []);
  assert.equal(requests.length, before);
  await terminal(['--configure'], ['2', '2', '1', '2', 'y']);
  assert.equal(commits, 3);
  assert.deepEqual(worker, ['enable']);
  const result = await cli('sync');
  assert.equal(result.exit, 0);
  assert.deepEqual(result.data.workspaces.map((w: any) => [w.slug, w.mode, w.unchanged]),
    [['personal', 'automatic', 2], ['work', 'manual', 1]]);
  assert.equal(commits, 3);
  const count = checks;
  const preview = await cli('sync', '--dry-run');
  assert.equal(preview.exit, 0);
  assert.deepEqual(preview.data.workspaces.map((w: any) => [w.slug, w.unchanged]), [['personal', 2], ['work', 1]]);
  assert.equal((await cli('sync', '--to', 'personal', '--no-auto')).exit, 0);
  assert.equal(checks, count);
  assert.deepEqual(worker, ['enable', 'disable']);
  assert.equal((await cli('sync', '--to', 'work', '--auto', '--yes')).exit, 0);
  assert.equal((await cli('logout', 'work')).exit, 0);
  assert.deepEqual(worker, ['enable', 'disable', 'enable', 'disable']);
  assert.equal((await cli('status')).data.workspaces[0].mode, 'manual');
});

test('the CLI and app ignore upload progress abandoned by a previous lease owner', async t => {
  const { open, cli } = await fixture(t);
  const store = open(), personal = grant('personal');
  t.after(() => store.close());
  saveGrants(store, undefined, [personal]);
  store.setting('selected', ['codex']);
  await configureCloud(store, ['codex'], false, undefined, async () => ({ mode: 'all', version: random(), ids: [] }));
  const lease = { owner: random(), pid: process.pid, at: Date.now() };
  store.setting('backgroundOwner', lease);
  store.setting(progressKey(personal.id), { syncedAt: 123 });
  const checkpoints = syncCheckpoints(store, personal.id, connections(store)[0].key, false, () => true);
  checkpoints.pending(blankSession('codex', 'stream'), 'revision');
  assert.equal((await cli('status')).data.workspaces[0].state, 'syncing');
  assert.equal(backgroundStatus(store).cloud?.uploading, true);
  store.setting('backgroundOwner', { ...lease, owner: random() });
  const status = (await cli('status')).data.workspaces[0];
  assert.equal(status.state, 'ready');
  assert.equal(status.syncedAt, 123);
  assert.ok(!backgroundStatus(store).cloud?.uploading);
});

test('a source-filtered sync skips unrelated workspaces without marking them unhealthy', async t => {
  const { open, cli } = await fixture(t);
  const store = open(), personal = grant('personal'), work = grant('work');
  t.after(() => store.close());
  saveGrants(store, undefined, [personal, work]);
  store.setting('selected', ['codex', 'cursor']);
  const policy = async () => ({ mode: 'all' as const, version: random(), ids: [] });
  await configureCloud(store, ['codex'], false, undefined, policy, undefined, 'personal');
  await configureCloud(store, ['cursor'], false, undefined, policy, undefined, 'work');
  const result = await cli('sync', '--source', 'codex');
  assert.equal(result.exit, 0);
  assert.deepEqual(result.data.workspaces.map((w: any) => w.slug), ['personal']);
  assert.notEqual((await cli('sync', '--to', 'work', '--source', 'codex')).exit, 0);
  assert.equal((await cli('status', '--to', 'work')).data.workspaces[0].error, undefined);
});

test('previews reject unknown and unselected sources just like a real refresh', async t => {
  const { open, cli } = await fixture(t);
  const store = open();
  t.after(() => store.close());
  store.setting('selected', []);
  for (const id of ['codez', 'codex']) {
    const preview = await cli('sync', '--source', id, '--dry-run');
    const sync = await cli('sync', '--source', id);
    assert.equal(preview.exit, 2);
    assert.deepEqual(preview.error, sync.error);
  }
});

test('a local preview with all sources removed excludes retained histories', async t => {
  const { open, cli } = await fixture(t);
  const store = open();
  t.after(() => store.close());
  store.upsert({ session: blankSession('codex', 'one'), revision: '1', locator: {} });
  store.setting('selected', []);
  assert.equal((await cli('sync', '--local', '--dry-run')).data.preview.selected, 0);
  assert.equal(store.allSessions().length, 1);
});

test('guided setup uses the final choice about sharing prompt vectors, including the first upload', async t => {
  const { open, io } = await fixture(t);
  const store = open(), work = grant('work');
  t.after(() => store.close());
  saveGrants(store, undefined, [work]);
  store.setting('selected', ['codex']);
  store.setting('semantic', { enabled: true });
  const c = { session: blankSession('codex', 'one'), revision: '1', locator: {} };
  store.upsert(c);
  store.replace(c, [blankMessage('prompt', 10, 'user')], false);
  const version = random(), requests: boolean[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') return new Response();
    if (url.endsWith('/projects')) return Response.json({ version, mode: 'all', ids: [] });
    if (url.endsWith('/check')) {
      requests.push(JSON.parse(String(init.body)).semantic);
      return Response.json({ projectVersion: version, revisions: [null], indexed: [null] });
    }
    if (url.endsWith('/start')) return Response.json({ ticket: 't', uploads: [{ url: 'https://test.s3.us-east-1.amazonaws.com/part', headers: {} }] });
    return Response.json({ saved: true });
  });
  const answers = ['1', '1', '2', 'y']; // Keep projects, no vectors, manual, confirm.
  let confirmation = '', output = '';
  const exit = await runCli(['sync', '--to', 'work', '--semantic'], {
    ...io, stdout(text) { output += text; }, stderr(text) { output += text; },
    async ask(question) { confirmation = question; assert.ok(answers.length, question); return answers.shift()!; },
  });
  assert.equal(exit, 0, output + confirmation);
  assert.equal(connections(store)[0].manual?.semantic, false);
  assert.deepEqual(requests, [false]);
  assert.doesNotMatch(confirmation, /prompt vectors/);
});

test('logout stops the last automatic workspace even when its credential file disappeared', async t => {
  const { open, cli, worker } = await fixture(t);
  const store = open(), personal = grant('personal'), work = grant('work');
  t.after(() => store.close());
  saveGrants(store, undefined, [personal, work]);
  store.setting('selected', ['codex']);
  await configureCloud(store, ['codex'], false, undefined, async () => ({ mode: 'all', version: random(), ids: [] }), undefined, 'personal');
  await rm(credential(store, connections(store)[0].key));
  const status = (await cli('status', '--to', 'personal')).data.workspaces[0];
  assert.equal(status.state, 'error');
  assert.match(status.error, /saved credential.*ssg login/);
  const doctor = await cli('doctor');
  assert.equal(doctor.exit, 1);
  assert.ok(doctor.data.checks.some((c: any) => c.name === 'personal' && !c.ok && /credential/.test(c.message)));
  assert.doesNotMatch(JSON.stringify(doctor), new RegExp(work.token));
  const result = await cli('logout', 'personal');
  assert.equal(result.exit, 1);
  assert.match(result.error.message, /Disconnected locally.*revoke/);
  assert.deepEqual(worker, ['disable']);
  assert.deepEqual(workspaceList(store).map(w => w.slug), ['work']);
});
