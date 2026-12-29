import { parentPort, workerData } from 'node:worker_threads';
import { adapters } from './adapters';
import { closeSqliteSnapshots } from './adapters/sqlite-snapshot';
import { discover } from './discovery-cache';
import { Importer } from './importer';
import { LibraryError } from './library-query';
import { LibraryService } from './library-service';
import { LibraryWorker, type Task, type Reply } from './library-worker';
import { storageFailure } from './local-errors';
import { withSourcePaths } from './source-paths';
import { SessionGraphStore } from './store';

const { path, role } = workerData as { path: string; role: Task['type'] };
const reader = role === 'import' ? new LibraryWorker(path, 'discover') : undefined;
const store = role === 'import' ? undefined : new SessionGraphStore(path, { readOnly: role !== 'derive' });
const service = role === 'search' ? new LibraryService(store!, []) : undefined;
const send = (reply: Reply) => parentPort!.postMessage(reply);

async function execute(id: number, task: Task) {
  if (task.type !== role) throw new Error('Invalid library operation.');
  switch (task.type) {
    case 'search': return service!.searchView(...task.args);
    case 'derive': return store!.importActive() ? 0 : store!.indexNext();
    case 'discover': return discover(store!.db, withSourcePaths(adapters.find(a => a.id === task.source)!, store!));
    case 'import': {
      const writer = new SessionGraphStore(path, { importOwner: task.owner });
      const importer = new Importer(writer, adapters);
      importer.status.running = true;
      importer.status.timings = { totalMs: 0, sources: {} };
      const report = () => send({ id, status: importer.status });
      const timer = setInterval(report, 200);
      try { await importer.run(task.ids, reader); }
      finally { clearInterval(timer); report(); writer.close(); }
    }
  }
}

let queue = Promise.resolve();
parentPort!.on('message', ({ id, task, close }) => {
  queue = queue.then(async () => {
    if (close) {
      await reader?.close();
      if (service) service.close(); else store?.close();
      closeSqliteSnapshots();
      parentPort!.close();
      return;
    }
    try { send({ id, result: await execute(id, task) }); }
    catch (error) {
      const failure = error instanceof LibraryError ? error : storageFailure(error);
      send({ id, error: { code: failure?.code ?? 'RUNTIME', message: failure?.message ??
        (task.type === 'discover' && error instanceof Error ? error.message : 'Library operation failed. Try again.') } });
    }
    finally {
      if (task.type === 'discover' || task.type === 'import') closeSqliteSnapshots();
    }
  });
});
