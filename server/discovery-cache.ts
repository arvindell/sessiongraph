import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { statement } from './session-rows';
import type { SessionAdapter } from './adapters/types';

type Update = [kind: string, path: string, data: string];
const context = new AsyncLocalStorage<{ db: DatabaseSync; source: string; updates: Update[] }>();

/** Only imports persist metadata. Probes and standalone adapter tests are read-only.
 * Keep writes on the coordinator even when discovery runs in another thread. */
export async function discover(db: DatabaseSync, adapter: SessionAdapter) {
  const updates: Update[] = [];
  const result = await context.run({ db, source: adapter.id, updates }, async () => {
    if (!await adapter.detect()) throw new Error('Source unavailable.');
    return adapter.discover();
  });
  return { result, updates };
}

export function cachedMetadata<T>(kind: string, path: string): T | undefined {
  const cache = context.getStore();
  if (!cache) return;
  const row = statement(cache.db, 'SELECT data FROM discovery_cache WHERE source=? AND kind=? AND path=?')
    .get(cache.source, kind, JSON.stringify(path));
  if (row) {
    try { return JSON.parse(String(row.data)); } catch { /* Rebuild from source. */ }
  }
}
export function rememberMetadata(kind: string, path: string, value: unknown) {
  context.getStore()?.updates.push([kind, JSON.stringify(path), JSON.stringify(value)]);
}
export function saveMetadata(db: DatabaseSync, source: string, updates: Update[]) {
  const put = statement(db, 'INSERT OR REPLACE INTO discovery_cache VALUES (?,?,?,?)');
  for (const update of updates) put.run(source, ...update);
}
