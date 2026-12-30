import { setTimeout as delay } from 'node:timers/promises';
import type { ImportStatus } from '@sessiongraph/core/types';
import type { Importer, SourceProgress } from './importer';
import { LibraryError } from './library-query';

export interface FollowOptions {
  report?: SourceProgress;
  message?: (text: string) => void;
  signal?: AbortSignal;
}
type Progress = NonNullable<ImportStatus['progress']>;
type Result = Pick<ImportStatus, 'discovered' | 'imported' | 'unchanged' | 'failed' | 'errors' | 'warnings'> &
  { progress: Progress; timing: NonNullable<ImportStatus['timings']>['sources'][string] };

function add(status: ImportStatus, result: Result | ImportStatus) {
  for (const key of ['discovered', 'imported', 'unchanged', 'failed'] as const) status[key] += result[key];
  status.errors.push(...result.errors);
  (status.warnings ??= []).push(...result.warnings ?? []);
}

/** Observe a specific writer, even if another pass starts between polls. Only
 * completed sources count toward the requested refresh. */
export async function followImport(importer: Importer, owner: string, ids: string[], status: ImportStatus,
  { report, message, signal }: FollowOptions) {
  const { store, adapters } = importer;
  const started = performance.now();
  const timings: NonNullable<ImportStatus['timings']> = { totalMs: 0, sources: {} };
  status.timings = timings;
  const pending = new Set(ids);
  const name = (id: string) => adapters.find(a => a.id === id)?.name ?? id;
  const read = store.db.prepare('SELECT progress,results FROM import_runs WHERE owner=?');
  message?.('Following existing sync…');
  const detach = () => {
    if (status.source && status.progress) report?.(name(status.source), status.progress, 'detached');
    delete status.source; delete status.progress;
  };
  try {
    while (pending.size) {
      signal?.throwIfAborted();
      // Read the lease first: once it changes, the old writer can no longer publish results.
      const active = store.liveImport();
      const row = read.get(owner);
      const results: Record<string, Result> = JSON.parse(String(row?.results ?? '{}'));
      for (const [id, result] of Object.entries(results)) {
        if (!pending.delete(id)) continue;
        detach();
        add(status, result);
        timings.sources[id] = result.timing;
        report?.(name(id), result.progress, result.failed ? 'failed' : 'done');
      }
      if (!pending.size) break;
      if (active === owner) {
        const current: { source: string; progress: Progress } | null = JSON.parse(String(row?.progress ?? null));
        if (current && current.source !== status.source) {
          detach();
          status.source = current.source;
          status.progress = current.progress;
          report?.(name(current.source), current.progress, 'running');
        } else if (current && status.progress) Object.assign(status.progress, current.progress);
        await delay(250, undefined, { signal });
        continue;
      }
      detach();
      if (active) {
        owner = active;
        continue;
      }
      const selected = store.selected();
      if ([...pending].some(id => !selected.includes(id))) throw new Error('Source selection changed.');
      delete status.following;
      message?.('Syncing remaining local sources…');
      try {
        const local = importer.sync([...pending], report);
        await importer.settled();
        add(status, local);
        Object.assign(timings.sources, local.timings?.sources);
        break;
      } catch (error) {
        if (!(error instanceof LibraryError && error.code === 'IMPORT_BUSY')) throw error;
        status.following = true;
        await delay(250, undefined, { signal });
      }
    }
  } finally {
    detach();
    timings.totalMs = performance.now() - started;
  }
}
