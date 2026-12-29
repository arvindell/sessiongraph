import { setImmediate as yieldToIO, setTimeout as sleep } from 'node:timers/promises';
import type { SessionGraphStore } from './store';
import { storageFailure } from './local-errors';
import type { LibraryWorker } from './library-worker';
import { searchUpgradePending } from './checkpoints';

/**
 * Brings derived facts and the keyword index up to date from saved history,
 * one session per transaction, most recent first. It pauses while any process
 * imports (imports derive their own sessions) and never reads a source.
 */
export class HistoryIndexer {
  private loop?: Promise<void>;
  private closed = false;
  error?: string;
  constructor(private store: SessionGraphStore, private options: { pauseMs?: number; worker?: LibraryWorker } = {}) {}
  get active() { return Boolean(this.loop); }
  /** Active only while saved history remains to index, so a status check that starts a pass with nothing to do reports idle. */
  status() {
    const coverage = this.store.derivedStatus();
    return { ...coverage, active: this.active && coverage.indexed < coverage.total, ...(this.error ? { error: this.error } : {}) };
  }
  start() {
    if (this.closed || this.loop) return;
    this.error = undefined;
    this.loop = this.run().finally(() => { this.loop = undefined; });
  }
  /** Settles when the current pass stops (tests and shutdown). */
  idle() { return this.loop ?? Promise.resolve(); }
  close() { this.closed = true; return this.options.worker?.close(); }
  private async run() {
    // Avoid starting a worker for an up-to-date library. Once running, the
    // worker's bounded queue decides when to stop without recounting every row.
    let preflight = Boolean(this.options.worker);
    while (!this.closed) {
      try {
        if (preflight) {
          const { total, indexed } = this.store.derivedStatus();
          if (indexed >= total && !searchUpgradePending(this.store.db)) return;
          preflight = false;
        }
        if (this.store.importActive()) { await sleep(this.options.pauseMs ?? 2_000); continue; }
        if (this.options.worker) {
          if (!await this.options.worker.call({ type: 'derive' }) && !this.store.importActive()) return;
        } else if (!this.store.indexNext()) return;
      } catch (error) {
        const failure = storageFailure(error);
        // Another writer held the library; try again shortly without losing progress.
        if (failure?.code === 'LIBRARY_BUSY') { await sleep(this.options.pauseMs ?? 2_000); continue; }
        this.error = failure?.message ?? 'Search indexing failed. Reopen SessionGraph to retry.';
        return;
      }
      await yieldToIO();
    }
  }
}
