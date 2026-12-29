import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ImportStatus } from '@sessiongraph/core/types';
import type { LibraryService } from './library-service';
import type { discover } from './discovery-cache';
import { LibraryError } from './library-query';

type Results = {
  search: Awaited<ReturnType<LibraryService['searchView']>>;
  discover: Awaited<ReturnType<typeof discover>>;
  import: void;
  derive: number;
};
export type Task =
  | { type: 'search'; args: Parameters<LibraryService['searchView']> }
  | { type: 'import'; ids: string[]; owner: string }
  | { type: 'discover'; source: string }
  | { type: 'derive' };
export type Reply = { id: number; status?: ImportStatus; result?: Results[keyof Results]; error?: { code: string; message: string } };

/** One lazy connection per role. Credentials and request headers stay in the
 * HTTP server; the worker accepts only validated, typed library operations. */
export class LibraryWorker {
  private thread?: Worker;
  private closing?: Promise<void>;
  private next = 0;
  private pending = new Map<number, (reply: Reply) => void>();
  constructor(private path: string, private role: Task['type']) {}
  private spawn() {
    const bundle = new URL('./library-thread.mjs', import.meta.url);
    // Both the writer and its discovery worker inherit a private scratch
    // directory. The parent also removes it if the worker exits mid-snapshot.
    const scratch = this.role === 'import' ? mkdtempSync(join(tmpdir(), 'sessiongraph-import-')) : undefined;
    const remove = () => {
      if (!scratch) return;
      try { rmSync(scratch, { recursive: true, force: true, maxRetries: 2 }); }
      catch { /* The OS may still hold a handle during forced shutdown. */ }
    };
    let thread: Worker;
    try {
      thread = new Worker(existsSync(bundle) ? bundle : new URL('./library-source.mjs', import.meta.url), {
        workerData: { path: this.path, role: this.role },
        env: scratch ? { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch } : undefined,
      });
    } catch (error) { remove(); throw error; }
    if (scratch) {
      process.once('exit', remove);
      thread.once('exit', () => { process.off('exit', remove); remove(); });
    }
    thread.on('message', (reply: Reply) => {
      if (this.thread !== thread) return;
      this.pending.get(reply.id)?.(reply);
      if (!reply.status) this.pending.delete(reply.id);
      if (!this.pending.size && !this.closing) thread.unref();
    });
    const fail = () => {
      if (this.thread !== thread) return;
      this.thread = undefined;
      for (const [id, finish] of this.pending) finish({ id, error: { code: 'RUNTIME', message: `Library ${this.role} worker stopped. Retry the operation.` } });
      this.pending.clear();
    };
    thread.on('exit', fail);
    thread.on('error', fail);
    return thread;
  }
  async call<T extends Task>(task: T, progress?: (status: ImportStatus) => void): Promise<Results[T['type']]> {
    if (task.type !== this.role) throw new Error('Incorrect library worker role.');
    if (this.closing) throw new LibraryError('RUNTIME', 'Library worker is closing.');
    const thread = this.thread ??= this.spawn();
    thread.ref();
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, reply => {
        if (reply.status) progress?.(reply.status);
        else if (reply.error) reject(new LibraryError(reply.error.code, reply.error.message));
        else resolve(reply.result as Results[T['type']]);
      });
      try { thread.postMessage({ id, task }); }
      catch (error) {
        this.pending.delete(id);
        if (!this.pending.size) thread.unref();
        reject(error);
      }
    });
  }
  close() {
    const thread = this.thread;
    return this.closing ??= new Promise<void>(resolve => {
      if (!thread) return resolve();
      thread.ref();
      thread.once('exit', () => resolve());
      thread.postMessage({ close: true });
    });
  }
}
