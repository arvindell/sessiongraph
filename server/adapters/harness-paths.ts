import { join } from 'node:path';
import { sourceEnv, sourceHome, sourcePath } from '../source-paths';

export const homePath = (...parts: string[]) => join(sourceHome(), ...parts);
export const dataPath = (...parts: string[]) => join(sourceEnv().XDG_DATA_HOME || homePath('.local/share'), ...parts);
export const configPath = (...parts: string[]) => join(sourceEnv().XDG_CONFIG_HOME || homePath('.config'), ...parts);
export const appPath = (...parts: string[]) => join(process.platform === 'darwin' ? homePath('Library/Application Support') : process.platform === 'win32' ? sourceEnv().APPDATA || homePath('AppData/Roaming') : sourceEnv().XDG_CONFIG_HOME || homePath('.config'), ...parts);
export const tokscalePath = (...parts: string[]) => join(sourceEnv().TOKSCALE_CONFIG_DIR || (process.platform === 'win32' ? appPath('tokscale') : configPath('tokscale')), ...parts);
export const envHome = (env: string, fallback: string, ...parts: string[]) => join(sourceEnv()[env]?.trim() || homePath(fallback), ...parts);
/** Each additional source accepts an explicit history directory, without scanning arbitrary projects. */
export const harnessRoots = (id: string, defaults: () => string[]) => () => {
  const override = sourcePath(id) || sourceEnv()[`SESSIONGRAPH_${id.replace(/-/g, '_').toUpperCase()}_HISTORY_DIR`]?.trim();
  return override ? [override] : defaults();
};
