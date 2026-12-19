import { lstat, opendir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { sourceEnv, sourceHome, sourcePath } from '../source-paths';
import { claudeSessionID } from './claude-transcripts';

export interface ClaudeLocations {
  homes: string[];
  warnings: string[];
  pending: boolean;
}

/** All filesystem roots, not just the current user's home. No shell or agents. */
export async function computerRoots(platform: NodeJS.Platform = process.platform) {
  if (platform !== 'win32') return ['/'];
  const drives = Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`);
  return (await Promise.all(drives.map(async drive => (await lstat(drive).catch(() => undefined))?.isDirectory() ? drive : undefined))).filter((p): p is string => Boolean(p));
}

export function excludedScanPaths(platform: NodeJS.Platform = process.platform) {
  if (platform === 'linux') return ['/dev', '/proc', '/sys', '/run'];
  // APFS exposes the same writable volume again here; /Users, /private, etc.
  // already expose its contents. Avoid duplicate mounts and virtual devices.
  if (platform === 'darwin') return ['/dev', '/System/Volumes'];
  return [];
}

interface ScanOptions {
  roots: () => Promise<string[]>;
  preferredHome: () => string;
  excluded?: string[];
  sliceMs?: number;
  maxEntries?: number;
  refreshMs?: number;
  now?: () => number;
  openDirectory?: typeof opendir;
  /** Directory names that never hold Claude homes (dependency and Git internals). */
  pruned?: string[];
}

const pendingWarning = 'Claude Code: Computer-wide history search is still in progress. Refresh sessions to continue; known locations are imported now.';

async function hasHistory(home: string, skipped?: Set<string>) {
  const directory = async (path: string) => {
    try { return (await lstat(path)).isDirectory(); }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) skipped?.add(path);
      return false;
    }
  };
  return await directory(home) && (await directory(join(home, 'projects')) || await directory(join(home, 'transcripts')));
}

/**
 * Directory names only: never opens settings, credentials, or arbitrary files.
 * A cached, resumable walk bounds each request without silently restricting
 * discovery to user homes. Refresh/import requests continue unfinished scans.
 */
export function createClaudeLocationScanner(options: ScanOptions) {
  const now = options.now || Date.now, openDirectory = options.openDirectory || opendir;
  const excluded = new Set((options.excluded || []).map(p => resolve(p)));
  const pruned = new Set(options.pruned ?? ['node_modules', '.git']);
  const homes = new Set<string>();
  let queue: { path: string; offset: number }[] = [], index = 0;
  let visited = new Set<string>(), skipped = new Set<string>(), initialized = false, finishedAt: number | undefined;
  let last: ClaudeLocations | undefined, lastAt = -Infinity, job: Promise<ClaudeLocations> | undefined;
  const sliceMs = options.sliceMs ?? 2_000;
  const expired = (at: number) => finishedAt !== undefined && at - finishedAt >= (options.refreshMs ?? 300_000);
  async function scan(found: string[]): Promise<ClaudeLocations> {
    const started = now();
    const restart = !initialized || expired(started);
    if (restart) skipped = new Set();
    // Revalidate known locations first, so even a slow volume cannot delay
    // imports from homes already found on earlier passes.
    homes.add(resolve(options.preferredHome()));
    const known = new Set(homes);
    for (const home of known) if (await hasHistory(home, skipped)) found.push(home);
    if (restart) {
      queue = [...new Set([dirname(options.preferredHome()), ...await options.roots()])].map(path => ({ path: resolve(path), offset: 0 }));
      index = 0; visited = new Set(); initialized = true; finishedAt = undefined;
    }
    let entries = 0;
    const budget = options.maxEntries ?? 100_000, deadline = started + sliceMs;
    while (index < queue.length && entries < budget && now() < deadline) {
      const item = queue[index], path = item.path;
      if (excluded.has(path)) { index++; continue; }
      let complete = true;
      try {
        const info = await lstat(path);
        if (!info.isDirectory()) { index++; continue; } // Includes symlinks.
        const key = `${info.dev}:${info.ino}`;
        if (!item.offset && visited.has(key)) { index++; continue; }
        let offset = 0;
        for await (const entry of await openDirectory(path)) {
          // A slice closes its directory handle. Resume by skipping the prefix,
          // rather than holding OS handles open between import requests.
          if (offset++ < item.offset) continue;
          if (entry.isDirectory()) {
            const child = join(path, entry.name);
            if (entry.name === '.claude') addHome(child);
            if (!pruned.has(entry.name)) queue.push({ path: child, offset: 0 });
          } else if (entry.isFile() && entry.name.endsWith('.jsonl') && claudeSessionID(entry.name.slice(0, -6)) && basename(dirname(path)) === 'projects') {
            // Also find renamed/custom Claude homes, not only ".claude".
            addHome(dirname(dirname(path)));
          }
          entries++;
          item.offset = offset;
          if (entries >= budget || now() >= deadline) { complete = false; break; }
        }
        if (complete) visited.add(key);
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) skipped.add(path);
      }
      if (!complete) break;
      index++;
    }
    queue = queue.slice(index);
    index = 0;
    const pending = queue.length > 0;
    if (!pending && finishedAt === undefined) finishedAt = now();
    for (const home of homes) if (!known.has(home) && await hasHistory(home, skipped)) found.push(home);
    const warnings: string[] = [];
    if (pending) warnings.push(pendingWarning);
    if (skipped.size) warnings.push(`Claude Code: Computer-wide search skipped ${skipped.size} unreadable or protected locations. OS permissions were not changed; use an accessible copy or a custom history path for missing sessions.`);
    return { homes: found, warnings, pending };
  }
  function addHome(home: string) {
    homes.add(home);
  }
  /** `reuse` answers availability checks from the last slice instead of scanning again. */
  return (reuse = false) => {
    if (job) return job;
    // Share a slice between detection, discovery, and concurrent libraries.
    const at = now();
    // A positive detection leads to discovery, which refreshes the scan.
    // A negative detection skips discovery, so it must expire on its own.
    if (reuse && last?.homes.length) return Promise.resolve(last);
    if (last && !expired(at) && (reuse || at - lastAt < 1_000)) return Promise.resolve(last);
    // A filesystem call itself can outlast the slice. Return a snapshot at
    // the deadline, but keep just one walk until that call actually settles.
    const found: string[] = [];
    let timer: NodeJS.Timeout;
    const deadline = new Promise<ClaudeLocations>(resolve => {
      timer = setTimeout(() => resolve({ homes: [...found], warnings: [pendingWarning], pending: true }), sliceMs);
    });
    const walk = scan(found).then(result => { last = result; lastAt = now(); return result; })
      .finally(() => { clearTimeout(timer); job = undefined; });
    job = Promise.race([walk, deadline]);
    return job;
  };
}

export const activeClaudeHome = () => resolve(sourceEnv().CLAUDE_CONFIG_DIR || join(sourceHome(), '.claude'));
const scanComputer = createClaudeLocationScanner({
  roots: computerRoots, preferredHome: activeClaudeHome, excluded: excludedScanPaths(),
});

export async function claudeLocations(reuse = false): Promise<ClaudeLocations> {
  // Explicit configuration narrows the scan and remains library-isolated.
  const configured = sourcePath('claude-code') || sourceEnv().CLAUDE_CONFIG_DIR;
  if (configured) return { homes: [resolve(configured)], warnings: [], pending: false };
  // Availability checks (including doctor) only need one usable home.
  if (reuse && await hasHistory(activeClaudeHome())) return { homes: [activeClaudeHome()], warnings: [], pending: false };
  return scanComputer(reuse);
}
