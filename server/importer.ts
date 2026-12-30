import { setImmediate as yieldToIO } from 'node:timers/promises';
import type { ImportStatus, SourceStatus } from '@sessiongraph/core/types';
import type { Candidate, SessionAdapter } from './adapters/types';
import { SessionGraphStore } from './store';
import { pinSourceRoots, withSourcePaths } from './source-paths';
import { LibraryError } from './library-query';
import { storageFailure } from './local-errors';
import { discover, saveMetadata } from './discovery-cache';
import { IMPORT_METADATA_VERSION } from './usage';
import { COMMIT_EXTRACTOR_VERSION } from './commit-extraction';
import type { LibraryWorker } from './library-worker';
import { followImport, type FollowOptions } from './import-progress';

type SourceTiming = NonNullable<ImportStatus['timings']>['sources'][string];
export type SourceProgress = (name: string, progress: Readonly<NonNullable<ImportStatus['progress']>>, state: 'running' | 'done' | 'failed' | 'detached') => void;

export class Importer {
  status: ImportStatus = { running: false, discovered: 0, imported: 0, unchanged: 0, failed: 0, errors: [], warnings: [] };
  private job?: Promise<void>;
  private observer?: { status: ImportStatus; done: Promise<void>; controller: AbortController };
  get visibleStatus() { return this.observer?.status.following ? this.observer.status : this.status; }
  detach() { this.observer?.controller.abort(); }
  /** Only refreshes may join. Explicit source changes still require exclusive ownership. */
  refresh(ids: string[], options: FollowOptions = {}) {
    if (this.observer) return this.observer.status;
    let owner = this.store.liveImport();
    if (!owner) {
      try { return this.sync(ids, options.report); }
      catch (error) {
        if (!(error instanceof LibraryError && error.code === 'IMPORT_BUSY')) throw error;
        owner = this.store.liveImport();
        if (!owner) throw error;
      }
    }
    if (!this.store.db.prepare('SELECT 1 FROM import_runs WHERE owner=?').get(owner))
      throw new LibraryError('IMPORT_BUSY', 'Another import is running. Try again when it finishes.');
    const status: ImportStatus = { running: true, following: true, discovered: 0, imported: 0, unchanged: 0, failed: 0, errors: [] };
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const done = followImport(this, owner, ids, status, { ...options, signal }).catch(error => {
      status.failed++;
      status.errors.push(signal.aborted ? 'Stopped following the import.' : storageFailure(error)?.message ?? 'Could not follow the import.');
    }).finally(() => {
      status.running = false;
      delete status.following; delete status.source; delete status.progress;
      this.observer = undefined;
      if (!this.job) this.status = status;
      this.afterImport?.();
    });
    this.observer = { status, done, controller };
    return status;
  }
  async refreshed() { await (this.observer?.done ?? this.job); }
  readonly adapters: SessionAdapter[];
  constructor(readonly store: SessionGraphStore, adapters: SessionAdapter[], private worker?: LibraryWorker,
    private afterImport?: () => void) {
    this.adapters = adapters.map(adapter => withSourcePaths(adapter, store));
  }
  async sources(ids?: string[]): Promise<SourceStatus[]> {
    return Promise.all(this.adapters.filter(adapter => !ids || ids.includes(adapter.id)).map(async (adapter) => ({ id: adapter.id, name: adapter.name, description: adapter.description, capabilities: adapter.capabilities, available: await adapter.detect().catch(() => false), selected: this.store.selected().includes(adapter.id), ...this.store.sourceInfo(adapter.id) })));
  }
  start(ids?: string[], automatic = false) {
    return this.begin(ids, automatic, true);
  }
  /** A one-off subset refresh never replaces the saved source selection. */
  sync(ids?: string[], report?: SourceProgress) { return this.begin(ids, false, false, report); }
  automatic(ids: string[]) { return this.begin(ids, true, false); }
  private begin(ids: string[] | undefined, automatic: boolean, save: boolean, report?: SourceProgress) {
    if (this.job) return this.status;
    if (automatic && (!this.store.autoImportEnabled() || !this.store.selected().length)) return this.status;
    if (ids?.some((id) => !this.adapters.some((a) => a.id === id))) throw new LibraryError('INVALID_ARGUMENT', 'Unknown session source.', 2);
    if (!this.store.acquireImport(true)) throw new LibraryError('IMPORT_BUSY', 'Another import is running. Try again when it finishes.');
    // A different process may have changed the selection during the file check.
    if (automatic) {
      ids = this.store.selected().filter(id => !ids || ids.includes(id));
      if (!this.store.autoImportEnabled() || !ids.length) { this.store.releaseImport(); return this.status; }
    } else if (ids && save) {
      const selected = [...new Set(ids)];
      try {
        this.store.importWrite(() => {
          pinSourceRoots(this.store, selected, this.store.selected().filter(id => !selected.includes(id)));
          this.store.setting('selected', selected);
        });
      } catch (error) { this.store.releaseImport(); throw error; }
    }
    const started = performance.now();
    this.status = { running: true, discovered: 0, imported: 0, unchanged: 0, failed: 0, errors: [], warnings: [], timings: { totalMs: 0, sources: {} } };
    const heartbeat = setInterval(() => {
      // A worker can hold SQLite's write lock across a very large session.
      // Its next transaction still has to verify the parent's lease.
      try { this.store.heartbeat(); }
      catch (error) {
        const failure = storageFailure(error);
        if (failure?.code !== 'LIBRARY_BUSY') this.report('warnings', failure?.message ?? 'Could not refresh the import lock.');
      }
    }, 5000);
    const selected = ids || this.store.selected();
    const job = this.worker && selected.length
      ? this.worker.call({ type: 'import', ids: selected, owner: this.store.importOwner() }, status => Object.assign(this.status, status)).then(() => {})
      : this.run(selected, undefined, report);
    this.job = job.catch(error => {
      this.status.failed++;
      this.report('errors', error instanceof LibraryError ? error.message : storageFailure(error)?.message ?? 'Import failed. Try again.');
    }).finally(() => {
      clearInterval(heartbeat);
      try { this.store.releaseImport(); } catch (error) { this.status.failed++; this.report('errors', storageFailure(error)?.message ?? 'Could not release the import lock.'); }
      this.status.running = false; this.status.source = undefined; this.status.progress = undefined; this.job = undefined;
      this.status.timings!.totalMs = performance.now() - started;
      this.afterImport?.();
    });
    return this.status;
  }
  async settled() { await this.job; }
  private report(kind: 'errors' | 'warnings', message: string) {
    const messages = this.status[kind] ??= [];
    if (!messages.includes(message)) messages.push(message);
  }
  private async discovery(adapter: SessionAdapter, reader?: LibraryWorker) {
    const start = performance.now();
    try {
      // Only these two adapters have complete, WAL-aware file markers.
      const mark = ['opencode','t3-code'].includes(adapter.id) && await adapter.changeMarker?.().catch(() => undefined);
      const key = mark && JSON.stringify([1, mark, IMPORT_METADATA_VERSION, COMMIT_EXTRACTOR_VERSION,
        this.store.storesAttachments(), this.store.setting('sourcePaths')]);
      if (key) {
        const row = this.store.db.prepare("SELECT data FROM discovery_cache WHERE source=? AND kind='completed' AND path=?").get(adapter.id, key);
        if (row && !this.store.sourceInfo(adapter.id).error) {
          const { count, warnings } = JSON.parse(String(row.data));
          return { skipped: { count, warnings }, elapsed: performance.now() - start };
        }
      }
      // Keep the two large SQLite snapshots with their paged readers.
      const found = reader && !adapter.changeMarker
        ? await reader.call({ type: 'discover', source: adapter.id }) : await discover(this.store.db, adapter);
      return { found, key, elapsed: performance.now() - start };
    } catch (error) { return { error, elapsed: performance.now() - start }; }
  }
  /** The parent owns the lease and heartbeat. A single writer consumes one
   * discovery at a time, with at most one additional source in flight. */
  async run(ids: string[], reader?: LibraryWorker, report?: SourceProgress) {
    const selected = this.adapters.filter((a) => ids.includes(a.id));
    let pending: ReturnType<Importer['discovery']> | undefined;
    for (const [index, adapter] of selected.entries()) {
      let changed = false;
      const timing = this.status.timings!.sources[adapter.id] = { discoveryMs: 0, readMs: 0, stageMs: 0, commitMs: 0 };
      this.status.source = adapter.id;
      const progress: NonNullable<ImportStatus['progress']> = { sourceNumber: index + 1, sourceCount: selected.length, processed: 0 };
      this.status.progress = progress;
      const failedBefore = this.status.failed;
      const before = { ...this.status, errors: this.status.errors.length, warnings: this.status.warnings?.length ?? 0 };
      const owner = this.store.importOwner();
      const publish = () => this.store.db.prepare('UPDATE import_runs SET progress=? WHERE owner=?')
        .run(JSON.stringify({ source: adapter.id, progress }), owner);
      let lastUpdate = performance.now();
      report?.(adapter.name, progress, 'running');
      try {
        publish();
        const next = selected[index + 1];
        const current = pending ?? this.discovery(adapter, reader);
        pending = reader && next && Boolean(next.changeMarker) !== Boolean(adapter.changeMarker)
          ? this.discovery(next, reader) : undefined;
        const prepared = await current;
        if (!pending && reader && next && !next.changeMarker) pending = this.discovery(next, reader);
        timing.discoveryMs = prepared.elapsed;
        if ('error' in prepared) throw prepared.error;
        if (prepared.skipped) {
          const { count, warnings } = prepared.skipped;
          progress.processed = progress.total = count;
          this.status.discovered += count; this.status.unchanged += count;
          for (const warning of warnings) this.report('warnings', warning);
          this.store.recordSource(adapter.id);
          continue;
        }
        const { result: discovery, updates } = prepared.found;
        if (updates.length) this.store.importWrite(() => saveMetadata(this.store.db, adapter.id, updates));
        const discoveryErrors = [...new Set(discovery.errors)];
        const seen = new Map(discovery.sessions.map((candidate) => [candidate.session.id, candidate]));
        progress.total = seen.size;
        publish();
        this.status.discovered += seen.size;
        for (const warning of discovery.warnings) this.report('warnings', warning);
        for (const error of discoveryErrors) this.report('errors', error);
        if (discovery.unavailable && !discoveryErrors.length) {
          discoveryErrors.push(`${adapter.name}: History unavailable.`);
          this.report('errors', discoveryErrors[0]);
        }
        this.store.saveProjects(discovery.projects, adapter.id);
        const candidates = [...seen.values()];
        for (let at = 0; at < candidates.length; at += 100) {
          const batch = candidates.slice(at, at + 100);
          const states = this.store.prepareBatch(batch);
          for (const [i, candidate] of batch.entries()) {
            const { unchanged, hadConversation, metadataChanged } = states[i];
            if (!unchanged || metadataChanged) changed = true;
            if (unchanged) this.status.unchanged++;
            else await this.importHistory(adapter, candidate, hadConversation, timing, Boolean(reader));
            progress.processed++;
            if (performance.now() - lastUpdate >= 500) {
              publish();
              lastUpdate = performance.now();
            }
          }
          await yieldToIO();
        }
        const failed = this.status.failed - failedBefore;
        if (discoveryErrors.length) this.status.failed++;
        const key = prepared.key;
        if (!failed && !discoveryErrors.length && key) {
          this.store.importWrite(() => {
            this.store.db.prepare("DELETE FROM discovery_cache WHERE source=? AND kind='completed'").run(adapter.id);
            this.store.db.prepare("INSERT INTO discovery_cache VALUES (?,'completed',?,?)")
              .run(adapter.id, key, JSON.stringify({ count: seen.size, warnings: discovery.warnings }));
          });
        }
        this.store.recordSource(adapter.id, [...discoveryErrors, failed ? `${failed} ${failed === 1 ? 'session' : 'sessions'} failed to import. Run sync to retry.` : ''].filter(Boolean).join(' ') || undefined, changed);
      } catch (error) {
        if (error instanceof LibraryError && error.code === 'IMPORT_BUSY') throw error;
        const detail = storageFailure(error)?.message ?? (error instanceof Error ? error.message : 'Import failed.');
        const message = `${adapter.name}: ${detail}`;
        this.report('errors', message); this.status.failed++; this.store.recordSource(adapter.id, message, changed);
      } finally {
        report?.(adapter.name, progress, this.status.failed > failedBefore || progress.processed !== progress.total ? 'failed' : 'done');
        const result = { discovered: this.status.discovered - before.discovered, imported: this.status.imported - before.imported,
          unchanged: this.status.unchanged - before.unchanged, failed: this.status.failed - failedBefore,
          errors: this.status.errors.slice(before.errors), warnings: this.status.warnings?.slice(before.warnings), progress, timing };
        this.store.db.prepare(`UPDATE import_runs SET progress=NULL, results=json_set(results,?,json(?))
          WHERE owner=? AND owner=(SELECT owner FROM import_lock WHERE id=1)`)
          .run(`$."${adapter.id}"`, JSON.stringify(result), owner);
      }
    }
  }
  private async importHistory(adapter: SessionAdapter, candidate: Candidate, hadConversation: boolean, timing: SourceTiming,
    backgroundIndex: boolean, replay = false): Promise<void> {
    try {
      candidate.storeAttachments = this.store.storesAttachments();
      const prior = adapter.checkpoint && !replay ? this.store.appendState(candidate) : undefined;
      const resume = !replay && await adapter.checkpoint?.(candidate, prior?.checkpoint) ? prior : undefined;
      const original = resume && structuredClone(candidate);
      if (resume) {
        candidate.session.model = resume.model;
        candidate.locator.executionCwd = resume.executionCwd ?? '';
        candidate.locator.turnID = resume.turnID ?? '';
      }
      this.store.beginHistory(candidate, resume);
      const cursors = new Set<string>();
      let cursor = resume ? String(resume.checkpoint.bytes) : undefined, partial = false, count = 0, conversation = false, note: string | undefined;
      do {
        const readStarted = performance.now();
        const page = await adapter.read(candidate, cursor).finally(() => { timing.readMs += performance.now() - readStarted; });
        partial ||= Boolean(page.partial) || page.messages.some(message => Boolean(message.partial));
        note = page.note || note;
        conversation ||= page.messages.some(message => Boolean(message.id) && message.role !== 'system');
        const stageStarted = performance.now();
        try { count = this.store.stageHistory(page.messages, count); }
        finally { timing.stageMs += performance.now() - stageStarted; }
        cursor = page.cursor;
        if (cursor && cursors.has(cursor)) throw new Error('Source returned a repeated history cursor.');
        if (cursor) cursors.add(cursor);
        await yieldToIO();
      } while (cursor);
      if (resume && original) {
        const start = performance.now();
        const appended = !partial && this.store.finishAppend(candidate, resume);
        timing.commitMs += performance.now() - start;
        if (!appended) return await this.importHistory(adapter, original, hadConversation, timing, backgroundIndex, true);
        this.status.imported++;
        return;
      }
      // A lifecycle-only export must never erase a previously saved conversation.
      if (hadConversation && !conversation) throw new Error('No readable conversation.');
      const commitStarted = performance.now();
      // OpenCode lists newest first; preserve other adapters' order for untimed messages.
      try { this.store.finishHistory(candidate, partial, note, adapter.id === 'opencode', backgroundIndex && count >= 512); }
      finally { timing.commitMs += performance.now() - commitStarted; }
      this.status.imported++;
    } catch (error) {
      if (error instanceof LibraryError && error.code === 'IMPORT_BUSY') throw error;
      this.status.failed++;
      const detail = storageFailure(error)?.message ?? (error instanceof Error ? error.message : 'Session import failed.');
      if (this.status.errors.length < 30) this.report('errors', `${adapter.name}: ${detail}`);
      this.store.failed(candidate.session.id, detail);
    } finally { this.store.discardHistory(); }
  }
}
