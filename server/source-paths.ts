import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { SessionAdapter } from './adapters/types';
import type { SessionGraphStore } from './store';

// A login job has a different environment from the approving terminal. Save
// only directory inputs, including the absence of overrides, per source.
const overrides: Record<string, string[]> = {
  codex: ['CODEX_HOME'], 'claude-code': ['CLAUDE_CONFIG_DIR'], 't3-code': ['T3CODE_HOME'], opencode: ['OPENCODE_DB'],
  cursor: ['SESSIONGRAPH_CURSOR_HOME', 'SESSION_ATLAS_CURSOR_HOME', 'SESSIONGRAPH_CURSOR_USER_DATA_DIR', 'SESSION_ATLAS_CURSOR_USER_DATA_DIR'],
  gemini: ['SESSIONGRAPH_GEMINI_HOME', 'GEMINI_CLI_HOME'], 'qwen-code': ['SESSIONGRAPH_QWEN_HOME', 'QWEN_RUNTIME_DIR', 'QWEN_HOME'],
  pi: ['SESSIONGRAPH_PI_SESSIONS_DIR', 'PI_CODING_AGENT_DIR'], copilot: ['SESSIONGRAPH_COPILOT_HOME'],
  'copilot-chat': ['SESSIONGRAPH_COPILOT_CHAT_USER_DATA_DIR'], continue: ['SESSIONGRAPH_CONTINUE_HOME', 'CONTINUE_GLOBAL_DIR'],
  cline: ['SESSIONGRAPH_CLINE_HOME', 'CLINE_SESSION_DATA_DIR', 'CLINE_DATA_DIR', 'CLINE_DIR'],
  'roo-code': ['SESSIONGRAPH_ROO_HOME'], 'kilo-code': ['SESSIONGRAPH_KILO_HOME'],
  'prime-agent': ['PRIME_AGENT_SESSION_DIR', 'PRIME_AGENT_CODING_AGENT_SESSION_DIR', 'PRIME_AGENT_CODING_AGENT_DIR'],
  omp: ['PI_CODING_AGENT_DIR_OMP'], senpi: ['SENPI_CODING_AGENT_DIR'], kimchi: ['KIMCHI_CODING_AGENT_DIR'],
  gajae: ['GJC_CODING_AGENT_DIR', 'GJC_CONFIG_DIR', 'PI_CONFIG_DIR'], openclaw: ['OPENCLAW_STATE_DIR'],
  mux: ['MUX_ROOT'], amp: ['TOKSCALE_CONFIG_DIR'], droid: ['FACTORY_HOME'], codebuff: ['CODEBUFF_DATA_DIR'],
  freebuff: ['FREEBUFF_DATA_DIR', 'CODEBUFF_DATA_DIR'], kimi: ['KIMI_HOME', 'KIMI_CODE_HOME'], grok: ['GROK_HOME'],
  jcode: ['JCODE_HOME'], qoder: ['QODER_CONFIG_DIR', 'QODERCN_CONFIG_DIR'], 'deepseek-harness': ['DSH_HOME'],
  vibe: ['VIBE_HOME'], 'minimax-code': ['MINIMAX_DATA_DIR', 'MAVIS_DATA_DIR'], hermes: ['HERMES_HOME'],
  goose: ['GOOSE_PATH_ROOT'], crush: ['CRUSH_GLOBAL_DATA'], unsloth: ['UNSLOTH_STUDIO_HOME'],
  'antigravity-cli': ['GEMINI_CLI_HOME'], 'antigravity-extension': ['GEMINI_CLI_HOME'],
};
type Roots = Record<string, Record<string, string>>;
export function pinSourceRoots(store: SessionGraphStore, ids: string[], reset: string[] = []) {
  const roots = store.setting<Roots>('sourceRoots') ?? {};
  for (const id of reset) delete roots[id];
  for (const id of ids) {
    if (roots[id]) continue;
    const keys = ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA',
      `SESSIONGRAPH_${id.toUpperCase().replaceAll('-', '_')}_HISTORY_DIR`, ...(overrides[id] ?? [])];
    const env: Record<string, string> = { HOME: homedir() };
    for (const key of keys) if (process.env[key]) env[key] = resolve(process.env[key]);
    roots[id] = env;
  }
  store.setting('sourceRoots', roots);
}

interface Context { paths: Record<string, string>; env?: NodeJS.ProcessEnv; store?: SessionGraphStore }
const paths = new AsyncLocalStorage<Context>();
export const sourceEnv = () => paths.getStore()?.env ?? process.env;
export const sourceHome = () => paths.getStore()?.env?.HOME ?? homedir();
/** Per-library overrides, isolated across concurrent discovery and imports. */
export const sourcePath = (id: string) => paths.getStore()?.paths[id];
export const sourceLibrary = () => paths.getStore()?.store;
export function pinnedSourceEnvironment(store: SessionGraphStore, id: string) {
  return store.setting<Roots>('sourceRoots')?.[id];
}
export function withSourcePaths(adapter: SessionAdapter, source: SessionGraphStore | (() => Record<string, string>)): SessionAdapter {
  const configured = (): Context => typeof source === 'function' ? { paths: source() }
    : { store: source, paths: source.setting('sourcePaths') ?? {}, env: pinnedSourceEnvironment(source, adapter.id) };
  return { ...adapter,
    changeMarker: adapter.changeMarker && (() => paths.run(configured(), () => adapter.changeMarker!())),
    detect: () => paths.run(configured(), () => adapter.detect()),
    discover: () => paths.run(configured(), async () => {
      const result = await adapter.discover();
      if (!sourcePath(adapter.id)) return result;
      // An archive can be imported without existing in the harness's active home.
      return { ...result, sessions: result.sessions.map(candidate => ({ ...candidate, session: { ...candidate.session, nativeResume: false } })) };
    }),
    read: (candidate, cursor) => paths.run(configured(), async () => {
      const result = await adapter.read(candidate, cursor);
      if (sourcePath(adapter.id)) candidate.session.nativeResume = false;
      return result;
    }),
  };
}

export function sourcePathHint(id: string) {
  const hints: Record<string, string> = {
    opencode: 'OpenCode data directory or SQLite file (normally ~/.local/share/opencode/opencode.db). Supports V1 and V2 offline.',
    'claude-code': 'Automatic checks the default and remembered Claude homes. A custom path or CLAUDE_CONFIG_DIR restricts imports to one home containing projects/ or transcripts/.',
    codex: 'Codex home containing sessions/ and archived_sessions/ (normally ~/.codex).',
    't3-code': 'T3 home containing its local server history (normally ~/.t3).',
    cursor: 'Cursor CLI home (normally ~/.cursor); IDE data still uses SESSIONGRAPH_CURSOR_USER_DATA_DIR.',
    gemini: 'Gemini home containing tmp/ (normally ~/.gemini).',
    'qwen-code': 'Qwen home containing projects/ (normally ~/.qwen).',
    pi: 'Pi sessions directory (normally ~/.pi/agent/sessions).',
    copilot: 'Copilot home containing session-state/ (normally ~/.copilot).',
    'copilot-chat': 'VS Code user-data directory containing User/.',
    cline: 'Extension home containing tasks/, or CLI home containing data/sessions/.',
    'roo-code': 'Extension global-storage directory containing tasks/.',
    'kilo-code': 'Extension global-storage directory containing tasks/.',
    continue: 'Continue home containing sessions/ (normally ~/.continue).',
  };
  return hints[id] || 'History root, as for SESSIONGRAPH_<SOURCE_ID>_HISTORY_DIR; native formats and discovery bounds still apply.';
}
