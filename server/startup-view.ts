import { sessionEnd } from '@sessiongraph/core/layout';
import type { Session, SessionGraphData, SourceStatus } from '@sessiongraph/core/types';
import { sessionsInView } from '../src/session-links';
import { revision } from './checkpoints';
import type { SemanticService } from './semantic/service';
import type { SessionGraphStore } from './store';

interface Preview { filter: string; sessions: Session[]; previewTotal: number; expires?: number }
interface Snapshot { version: string; payload: Uint8Array; preview?: Preview; rows?: Map<string, string>; dirty?: boolean }
const views = new WeakMap<SessionGraphStore, Snapshot>();
type Catalog = Pick<SessionGraphData, 'sessions' | 'projects'>;
const versionOf = (store: SessionGraphStore, semantic: SemanticService) =>
  `1:${store.setting('libraryID')}:${revision(store.db, 'catalog')}:${semantic.enabled ? revision(store.db, 'topics') : 'off'}`;

/** The persisted part contains only graph inputs. Settings, source status and
 * active imports are always read fresh, including after a process restart. */
export function startupView(store: SessionGraphStore, semantic: SemanticService, sources: SourceStatus[],
  importing: boolean, initial: boolean, since: string | null) {
  const { db } = store;
  const prior = views.get(store);
  db.exec('BEGIN');
  try {
    const header = store.libraryHeader(sources, importing);
    const version = versionOf(store, semantic);
    const meta = { ...header, catalogRevision: version };
    if (since === version) return JSON.stringify({ ...meta, sessions: [], projects: [] });
    const view = header.viewState;
    const filter = JSON.stringify([view, new Date().toDateString(), new Date().getTimezoneOffset()]);
    const showPreview = (preview?: Preview) => {
      if (preview?.filter !== filter || !preview.sessions.length || (preview.expires ?? Infinity) <= Date.now()) return;
      return JSON.stringify({ ...meta, sessions: preview.sessions, previewTotal: preview.previewTotal, projects: [] });
    };
    let snapshot = prior?.version === version ? prior : undefined;
    let catalog: Catalog | undefined;
    if (!snapshot) {
      if (initial && !meta.onboarding) {
        const row = db.prepare('SELECT preview FROM startup_view WHERE version=?').get(version);
        const fast = row?.preview && showPreview(JSON.parse(String(row.preview)));
        if (fast) return String(fast);
      }
      const saved = db.prepare('SELECT payload,preview FROM startup_view WHERE version=?').get(version);
      if (saved) snapshot = { version, payload: saved.payload as Uint8Array, preview: saved.preview ? JSON.parse(String(saved.preview)) : undefined };
      else {
        const { sessions, projects } = store.library([], importing);
        catalog = { sessions: semantic.annotate(sessions), projects };
        snapshot = { version, payload: Buffer.from(JSON.stringify(catalog)), dirty: true };
      }
      views.set(store, snapshot);
    }
    const read = () => catalog ??= JSON.parse(Buffer.from(snapshot.payload).toString()) as Catalog;
    if ((initial || catalog) && !meta.onboarding && snapshot.payload.length > 256_000) {
      if (snapshot.preview?.filter !== filter || (snapshot.preview.expires ?? Infinity) <= Date.now()) {
        const visible = sessionsInView(read().sessions, view).sort((a, b) => sessionEnd(b) - sessionEnd(a));
        const expires = !view.fromDate && typeof view.days === 'number' && view.days && visible.length
          ? visible.reduce((min, s) => Math.min(min, s.created), Infinity) + view.days * 86_400_000 : undefined;
        snapshot.preview = { filter, sessions: visible.slice(0, 40), previewTotal: visible.length, expires };
        snapshot.dirty = true;
      }
      const fast = showPreview(snapshot.preview);
      if (initial && fast) return fast;
    }
    if (since && prior && prior.version === since) {
      const previous: Catalog = prior.rows ? { sessions: [], projects: [] } : JSON.parse(Buffer.from(prior.payload).toString());
      const rows = prior.rows ?? new Map(previous.sessions.map(s => [s.id, JSON.stringify(s)]));
      const next = read();
      snapshot.rows = new Map(next.sessions.map(s => [s.id, JSON.stringify(s)]));
      const sessions = next.sessions.filter(s => rows.get(s.id) !== snapshot.rows!.get(s.id));
      if (sessions.length < next.sessions.length / 2)
        return JSON.stringify({ ...meta, projects: next.projects, sessionOrder: next.sessions.map(s => s.id), sessions });
    }
    // Splice two encoded objects, avoiding a second parse/stringify or gzip pass on loopback.
    return Buffer.concat([Buffer.from(JSON.stringify(meta).slice(0, -1) + ','), snapshot.payload.subarray(1)]);
  } finally {
    db.exec('COMMIT');
    const snapshot = views.get(store);
    if (snapshot?.dirty && !importing && !store.importActive()) {
      // Save after returning the first response. A purge or import can win the race.
      setImmediate(() => {
        if (!db.isOpen || !snapshot.dirty || views.get(store) !== snapshot) return;
        try {
          store.withoutWaiting(() => store.importWrite(() => {
            if (snapshot.version === versionOf(store, semantic))
              db.prepare('INSERT OR REPLACE INTO startup_view (id,version,preview,payload) VALUES (1,?,?,?)')
                .run(snapshot.version, snapshot.preview ? JSON.stringify(snapshot.preview) : null, snapshot.payload);
          }));
          snapshot.dirty = false;
        } catch { /* Retry on the next request if a concurrent write won. */ }
      });
    }
  }
}
