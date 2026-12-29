import { rm } from 'node:fs/promises';
import type { Session } from '@sessiongraph/core/types';
import type { SessionGraphStore } from '../store';
import type { SemanticHit, SemanticStatus } from '../../src/search/types';
import { MODEL, MODEL_BYTES, MODEL_KEY, documentText, downloadModel, modelDirectory, modelReady, queryText } from './model';
import { chunkPrompts, semanticVersion, sessionPrompts, vectorsMatch, SEMANTIC_VERSION, type SemanticSession } from './text';
import { centroid, dot, fromBlob, nearestTopic, toBlob, topicCount } from './vectors';
import { WorkerEngine, type SemanticEngine } from './engine';
import { revision } from '../checkpoints';
import { storageFailure } from '../local-errors';

// Batches of 8 keep throughput while bounding how long a query waits behind indexing.
// Constellation overlay: strong pairs only, capped per session to keep the map legible.
const LINK_THRESHOLD = 0.75, LINKS_PER_SESSION = 8;
const QUEUE_VERSION = `${MODEL_KEY}:${SEMANTIC_VERSION}`;
const TOPIC_DIMENSIONS = 256, WINDOW = 32, BATCH = 8, SIMILAR_MIN_SCORE = 0.55;
interface Settings { enabled?: boolean; paused?: boolean }
interface TopicState { model: string; centroids: string[]; labels: string[]; links?: boolean; at?: number; pending?: number }
interface Entry { chunks: Float32Array[]; texts: string[]; vector: Float32Array }
interface Progress { state?: SemanticStatus['state']; indexed?: number; total?: number; download?: SemanticStatus['download']; etaSeconds?: number; error?: string }
export interface SemanticOptions { engine?: () => SemanticEngine; fetch?: typeof fetch; interval?: number }

const clip = (text: string, length = 240) => text.length > length ? `${text.slice(0, length).trimEnd()}…` : text;
const encode = (vector: Float32Array) => toBlob(vector).toString('base64');
const decode = (text: string) => fromBlob(Buffer.from(text, 'base64'));
const related = (a: Session, b: Session) => a.parentID === b.id || b.parentID === a.id || a.forkID === b.id || b.forkID === a.id;

/**
 * Opt-in local embeddings over saved prompts. Indexing runs only when enabled in
 * the app; import never calls it. Vectors are derived data: deleting them keeps history.
 */
export class SemanticService {
  readonly directory?: string;
  private engine?: SemanticEngine;
  /** Searches use their own small worker so they never wait behind an indexing batch. */
  private queryEngine?: SemanticEngine;
  private cache?: { key: number; entries: Map<string, Entry> };
  private queries = new Map<string, Float32Array>();
  private progress: Progress = {};
  private loop?: Promise<void>;
  private wake?: () => void;
  private controller?: AbortController;
  private closed = false;
  constructor(readonly store: SessionGraphStore, private options: SemanticOptions = {}) {
    this.directory = store.path === ':memory:' ? undefined : modelDirectory(store.path);
  }
  settings(): Settings { return this.store.setting<Settings>('semantic') || {}; }
  get enabled() { return this.settings().enabled === true; }
  private modelAvailable() { return Boolean(this.options.engine) || Boolean(this.directory && modelReady(this.directory)); }
  private engineFor() { return this.engine ??= this.options.engine?.() ?? new WorkerEngine(this.directory!); }
  private queryEngineFor() { return this.queryEngine ??= this.options.engine?.() ?? new WorkerEngine(this.directory!, 300_000, 4); }
  private count() { return Number(this.store.db.prepare('SELECT COUNT(*) AS n FROM semantic_sessions WHERE model=? AND chunks>0').get(MODEL_KEY)!.n); }
  /** Queries work in any process once vectors exist; only the app backend writes them. */
  ready() { return this.enabled && this.modelAvailable() && this.count() > 0; }
  private versions() { return new Map(this.store.db.prepare('SELECT session_id, version FROM semantic_sessions').all().map((row) => [String(row.session_id), String(row.version)])); }
  /**
   * Top-level conversations only. Subagent runs and provider sessions recorded
   * under an app thread repeat prompts the parent or thread already holds. A
   * claimed provider session stays out even before its thread finishes importing.
   */
  private sessions() {
    const claimed = new Set(this.store.db.prepare(`SELECT DISTINCT l.linked_session_id AS id FROM linked_sessions l
      JOIN sessions s ON s.id=l.session_id WHERE s.source='t3-code'`).all().map((row) => String(row.id)));
    return this.store.library([], false).sessions.filter((s) => !claimed.has(s.id) && (!s.parentID || Boolean(s.forkID)));
  }
  /** Index checks only need version inputs. Relationship remapping is needed
   * for links and topics, but never changes whether a parent or fork exists. */
  private indexSessions(queued = false): SemanticSession[] {
    return this.store.db.prepare(`SELECT id, title, coalesce(history_revision, revision, '') AS revision,
        coalesce(import_version, 0) AS importVersion
      FROM sessions WHERE ${queued ? 'id IN (SELECT id FROM semantic_queue) AND' : ''} (parent_id IS NULL OR fork_id IS NOT NULL)
      AND id NOT IN (SELECT l.linked_session_id FROM linked_sessions l
        JOIN sessions owner ON owner.id=l.session_id WHERE owner.source='t3-code')
      ORDER BY max(created, coalesce(last_message_at, created)) DESC`).all() as SemanticSession[];
  }
  /** Drop vectors, topics and links of sessions that are no longer indexed. History is untouched. */
  private prune(keep: ReadonlySet<string>, versions: Map<string, string>) {
    const stale = [...versions.keys()].filter((id) => !keep.has(id));
    if (!stale.length) return;
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const vectors = db.prepare('DELETE FROM semantic_sessions WHERE session_id=?'), topic = db.prepare('DELETE FROM semantic_topics WHERE session_id=?'), links = db.prepare('DELETE FROM semantic_links WHERE a=? OR b=?');
      for (const id of stale) { vectors.run(id); topic.run(id); links.run(id, id); }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    this.cache = undefined;
  }
  private coverageCache?: { at: number; value: { indexed: number; total: number } };
  /** Status polls stay cheap: counting coverage parses every session's metadata. */
  private coverage() {
    if (this.store.setting('semanticQueueModel') === QUEUE_VERSION &&
        !this.store.db.prepare('SELECT 1 FROM semantic_queue LIMIT 1').get()) {
      const total = Number(this.store.db.prepare('SELECT count(*) n FROM semantic_sessions').get()!.n);
      return { indexed: total, total };
    }
    if (this.coverageCache && performance.now() - this.coverageCache.at < 15_000) return this.coverageCache.value;
    const sessions = this.indexSessions(), versions = this.versions();
    const value = { indexed: sessions.filter((s) => versions.get(s.id) === semanticVersion(s)).length, total: sessions.length };
    this.coverageCache = { at: performance.now(), value };
    return value;
  }
  status(): SemanticStatus {
    const settings = this.settings(), downloaded = this.modelAvailable();
    const counts = this.progress.total !== undefined ? { indexed: this.progress.indexed!, total: this.progress.total }
      : settings.enabled ? this.coverage() : { indexed: this.count(), total: Number(this.store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()!.n) };
    const topics = Number(this.store.db.prepare('SELECT COUNT(DISTINCT topic) AS n FROM semantic_topics').get()!.n);
    const state: SemanticStatus['state'] = !settings.enabled ? 'off' : this.progress.error ? 'error' : settings.paused ? 'paused'
      : this.progress.state ?? (downloaded && counts.indexed >= counts.total ? 'ready' : 'indexing');
    return { enabled: settings.enabled === true, paused: settings.paused === true, state, indexed: counts.indexed, total: counts.total, topics,
      model: { name: MODEL.name, license: MODEL.license, bytes: MODEL_BYTES, downloaded },
      ...(state === 'downloading' && this.progress.download ? { download: this.progress.download } : {}),
      ...(state === 'indexing' && this.progress.etaSeconds !== undefined ? { etaSeconds: this.progress.etaSeconds } : {}),
      ...(state === 'error' ? { error: this.progress.error } : {}) };
  }

  configure(change: Settings) {
    const next = { ...this.settings(), ...change };
    this.store.setting('semantic', next);
    this.progress.error = undefined;
    if (next.enabled && !next.paused) this.start();
    else this.stop();
    return this.status();
  }
  /** Delete vectors, topics and model files. Imported history is untouched. */
  async clear() {
    this.store.setting('semantic', { enabled: false });
    this.stop();
    await this.loop;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.db.exec("DELETE FROM semantic_links; DELETE FROM semantic_topics; DELETE FROM semantic_sessions; DELETE FROM startup_view; DELETE FROM settings WHERE key IN ('semanticTopics','semanticQueueModel');");
      this.store.db.exec('COMMIT');
    } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    this.cache = undefined; this.coverageCache = undefined; this.queries.clear(); this.progress = {};
    this.engine?.close(); this.queryEngine?.close(); this.engine = this.queryEngine = undefined;
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
    return this.status();
  }
  /** Status polling must not interrupt the retry delay or wake an idle worker. */
  ensureStarted() { if (!this.loop) this.start(); }
  start() {
    if (this.closed || !this.enabled || this.settings().paused) return;
    if (this.loop) { this.wake?.(); return; }
    this.loop = this.run().finally(() => { this.loop = undefined; });
  }
  private stop() { this.controller?.abort(); this.wake?.(); }
  close() { this.closed = true; this.stop(); this.engine?.close(); this.queryEngine?.close(); this.engine = this.queryEngine = undefined; }
  /** Settles when the current indexing loop stops (tests and shutdown). */
  idle() { return this.loop ?? Promise.resolve(); }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.wake = undefined; resolve(); };
      const timer = setTimeout(done, ms); timer.unref?.();
      this.wake = done;
    });
  }
  /** Yield on write contention instead of blocking loopback requests inside
   * SQLite. Keep completed embeddings in memory while an import finishes. */
  private async whenIdle<T>(signal: AbortSignal, work: () => T) {
    while (!signal.aborted) {
      try {
        if (!this.store.importActive()) return this.store.withoutWaiting(work);
      } catch (error) {
        if (storageFailure(error)?.code !== 'LIBRARY_BUSY') throw error;
      }
      await this.sleep(500);
    }
  }
  private async run() {
    while (!this.closed && this.enabled && !this.settings().paused) {
      const controller = this.controller = new AbortController();
      let phase = 'Model download';
      try {
        if (!this.modelAvailable()) {
          this.progress = { state: 'downloading', download: { received: 0, total: MODEL_BYTES } };
          await downloadModel(this.directory!, (received, total) => { this.progress.download = { received, total }; }, controller.signal, this.options.fetch);
        }
        phase = 'Session indexing';
        await this.index(controller.signal);
        phase = 'Topic and similarity updates';
        // New or refreshed sessions join topics and links incrementally; a full re-cluster
        // runs only when topics are missing, a tenth of the library changed, or daily.
        if (controller.signal.aborted) continue;
        // An interruption after saving vectors must leave their links pending.
        const stamp = revision(this.store.db, 'vectors');
        const changed = this.store.db.prepare('SELECT id FROM semantic_refresh WHERE stamp<=?').all(stamp).map(row => String(row.id));
        if (this.topicsStale() || changed.length && this.reclusterDue(changed.length)) await this.recluster(controller.signal, stamp);
        else if (changed.length) await this.refresh(changed, controller.signal, stamp);
      } catch (error) {
        if (controller.signal.aborted) continue;
        this.progress = { ...this.progress, state: 'error', error: `${phase}: ${error instanceof Error ? error.message : 'Semantic indexing failed.'}` };
        await this.sleep(60_000);
        this.progress = {};
        continue;
      }
      if (controller.signal.aborted) continue;
      if (this.options.interval === 0) break;
      await this.sleep(this.options.interval ?? 30_000);
    }
    this.progress = {};
  }

  /** Embed new or changed sessions, most recent activity first, in small resumable windows. */
  private async index(signal: AbortSignal) {
    const { db } = this.store;
    const queued = this.store.setting('semanticQueueModel') === QUEUE_VERSION;
    if (queued && !db.prepare('SELECT 1 FROM semantic_queue LIMIT 1').get()) return;
    const watermark = revision(db, 'catalog');
    const sessions = this.indexSessions(queued);
    const versions = queued ? new Map(db.prepare(`SELECT session_id,version FROM semantic_sessions
      WHERE session_id IN (SELECT id FROM semantic_queue)`).all().map(row => [String(row.session_id), String(row.version)])) : this.versions();
    await this.whenIdle(signal, () => this.prune(new Set(sessions.map(s => s.id)), versions));
    const pending = sessions.filter((s) => versions.get(s.id) !== semanticVersion(s));
    const total = queued ? Number(db.prepare('SELECT count(*) n FROM semantic_sessions').get()!.n) +
      pending.filter(s => !versions.has(s.id)).length : sessions.length;
    let indexed = total - pending.length, next = 0;
    const started = performance.now();
    this.progress = { state: pending.length ? 'indexing' : 'ready', indexed, total };
    while (next < pending.length && !signal.aborted) {
      const window: { session: SemanticSession; chunks: string[]; prompts: number }[] = [], rekey: typeof window = [];
      // Empty conversations and reused vectors still cost a database read.
      for (let size = 0; next < pending.length && size < WINDOW;) {
        const session = pending[next++], prompts = sessionPrompts(this.store.db, session.id);
        const item = { session, ...chunkPrompts(session.title, prompts) };
        // Re-imports that leave the title and prompts alone (app updates, new replies) reuse saved vectors.
        if (vectorsMatch(this.store.db, session.id, session.title, prompts)) rekey.push(item);
        else window.push(item);
        size += Math.max(1, item.chunks.length);
      }
      if (rekey.length) await this.whenIdle(signal, () => this.rekey(rekey));
      indexed += rekey.length;
      const jobs = window.flatMap((item, at) => item.chunks.map((text, chunk) => ({ at, chunk, input: documentText(item.session.title, text) })))
        .sort((a, b) => a.input.length - b.input.length);
      const vectors = new Map<string, Float32Array>();
      for (let start = 0; start < jobs.length && !signal.aborted; start += BATCH) {
        const batch = jobs.slice(start, start + BATCH);
        (await this.engineFor().embed(batch.map((job) => job.input))).forEach((vector, i) => vectors.set(`${batch[i].at}:${batch[i].chunk}`, vector));
      }
      if (signal.aborted) break;
      if (window.length) {
        const written = await this.whenIdle(signal, () => this.write(window, vectors, watermark));
        if (written === undefined) break;
        indexed += written;
      }
      const elapsed = (performance.now() - started) / 1000;
      this.progress = { state: 'indexing', indexed, total, etaSeconds: Math.round((pending.length - next) * elapsed / next) };
      if (!jobs.length && next < pending.length) await new Promise<void>(resolve => setImmediate(resolve));
    }
    await this.whenIdle(signal, () => {
      // Imports committed while inference ran have a newer stamp and stay queued.
      db.prepare('DELETE FROM semantic_queue WHERE stamp<=?').run(watermark);
      if (!queued) this.store.setting('semanticQueueModel', QUEUE_VERSION);
    });
    this.progress = {};
    this.coverageCache = undefined;
  }
  /** Record the current version for sessions whose embedded text is unchanged. */
  private rekey(items: { session: SemanticSession; prompts: number }[]) {
    if (!items.length) return;
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db.prepare('UPDATE semantic_sessions SET version=?, prompts=? WHERE session_id=?');
      for (const { session, prompts } of items) {
        const current = this.store.getSession(session.id);
        if (current && semanticVersion(current) === semanticVersion(session)) update.run(semanticVersion(session), prompts, session.id);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  private write(window: { session: SemanticSession; chunks: string[]; prompts: number }[], vectors: Map<string, Float32Array>, watermark: number) {
    const db = this.store.db;
    let written = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const remove = db.prepare('DELETE FROM semantic_sessions WHERE session_id=?');
      const session = db.prepare('INSERT INTO semantic_sessions (session_id,version,model,chunks,prompts) VALUES (?,?,?,?,?)');
      const chunk = db.prepare('INSERT INTO semantic_chunks (session_id,chunk,text,vector) VALUES (?,?,?,?)');
      const center = db.prepare('INSERT INTO semantic_centroids (session_id,vector) VALUES (?,?)');
      const changed = db.prepare('SELECT 1 FROM semantic_queue WHERE id=? AND stamp>?');
      const refresh = db.prepare("INSERT INTO semantic_refresh SELECT ?,value FROM revisions WHERE name='vectors'");
      window.forEach((item, at) => {
        // Ownership can change without changing the prompt text or title.
        if (changed.get(item.session.id, watermark)) return;
        const current = this.store.getSession(item.session.id);
        if (!current || semanticVersion(current) !== semanticVersion(item.session)) return;
        written++;
        remove.run(item.session.id);
        session.run(item.session.id, semanticVersion(item.session), MODEL_KEY, item.chunks.length, item.prompts);
        item.chunks.forEach((text, i) => chunk.run(item.session.id, i, text, toBlob(vectors.get(`${at}:${i}`)!)));
        if (item.chunks.length) center.run(item.session.id, toBlob(centroid(item.chunks.map((_, i) => vectors.get(`${at}:${i}`)!))));
        refresh.run(item.session.id);
      });
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return written;
  }

  private entries() {
    // Row counts and rowids can stay identical when a writer replaces vectors in place.
    const key = revision(this.store.db, 'vectors');
    if (this.cache?.key === key) return this.cache.entries;
    const entries = new Map<string, Entry>();
    for (const row of this.store.db.prepare(`SELECT c.session_id AS id, c.text, c.vector FROM semantic_chunks c
      JOIN semantic_sessions s ON s.session_id=c.session_id WHERE s.model=? ORDER BY c.session_id, c.chunk`).iterate(MODEL_KEY)) {
      const id = String(row.id);
      const entry = entries.get(id) ?? { chunks: [], texts: [], vector: new Float32Array() };
      entry.chunks.push(fromBlob(row.vector as Uint8Array)); entry.texts.push(String(row.text));
      entries.set(id, entry);
    }
    for (const row of this.store.db.prepare('SELECT session_id,vector FROM semantic_centroids').iterate()) {
      const entry = entries.get(String(row.session_id));
      if (entry) entry.vector = fromBlob(row.vector as Uint8Array);
    }
    for (const entry of entries.values()) if (!entry.vector.length) entry.vector = centroid(entry.chunks);
    this.cache = { key, entries };
    return entries;
  }
  /** Load the model before the first query; WASM also compiles kernels on its first few runs. */
  warm() {
    if (!this.ready() || this.warming) return;
    // Only warm the model worker; walking saved vectors and running synthetic keyword
    // queries synchronously here blocks unrelated MCP reads after the handshake.
    this.warming = this.queryEngineFor().embed([queryText('warm up')]).then(() => {}, () => {}).finally(() => { this.warming = undefined; });
  }
  private warming?: Promise<void>;
  /** Rank sessions by their closest prompt chunk. Unfiltered; callers apply filters and scope. */
  async queryVector(text: string) {
    const query = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!query || !this.ready()) return undefined;
    let vector = this.queries.get(query);
    if (!vector) {
      [vector] = await this.queryEngineFor().embed([queryText(query)]);
      if (this.queries.size >= 32) this.queries.delete(this.queries.keys().next().value!);
      this.queries.set(query, vector);
    }
    return vector;
  }
  async search(text: string, limit = 200): Promise<SemanticHit[]> {
    const vector = await this.queryVector(text);
    return vector && this.ready() ? this.rankQuery(vector, limit) : [];
  }
  /** Score against the vectors in the caller’s current read snapshot. */
  rankQuery(vector: Float32Array, limit = 200): SemanticHit[] {
    const hits: SemanticHit[] = [];
    for (const [id, entry] of this.entries()) {
      let score = -1, best = 0;
      entry.chunks.forEach((chunk, i) => { const s = dot(vector, chunk); if (s > score) { score = s; best = i; } });
      hits.push({ id, score, excerpt: clip(entry.texts[best]) });
    }
    return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }
  /** Sessions with similar prompts. Similarity is never ancestry; callers exclude recorded links. */
  similar(id: string, exclude: ReadonlySet<string> = new Set(), limit = 8, scope?: { has(id: string): boolean }) {
    if (!this.enabled) return [];
    const entries = this.entries(), target = entries.get(id);
    if (!target) return [];
    return [...entries].flatMap(([other, entry]) => other === id || exclude.has(other) || scope && !scope.has(other) ? [] : [{ id: other, score: dot(target.vector, entry.vector) }])
      .filter((hit) => hit.score >= SIMILAR_MIN_SCORE).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }
  /** Strong pairs for the map's constellation overlay, computed after each indexing pass. */
  links(): [string, string, number][] {
    if (!this.enabled) return [];
    return this.store.db.prepare('SELECT a, b, score FROM semantic_links ORDER BY score DESC').all().map((row) => [String(row.a), String(row.b), Math.round(Number(row.score) * 1000) / 1000]);
  }
  /** Attach saved topic labels for the map's Topic grouping. */
  annotate(sessions: Session[]) {
    if (!this.enabled) return sessions;
    const topics = new Map(this.store.db.prepare('SELECT session_id, topic, label FROM semantic_topics').all().map((row) => [String(row.session_id), { id: String(row.topic), label: String(row.label) }]));
    return topics.size ? sessions.map((session) => topics.has(session.id) ? { ...session, topic: topics.get(session.id) } : session) : sessions;
  }

  private reclusterDue(changed: number) {
    const saved = this.store.setting<TopicState>('semanticTopics');
    return !saved?.at || Date.now() - saved.at > 86_400_000 || (saved.pending ?? 0) + changed >= Math.max(50, this.count() * .1);
  }
  /** Score outside the write lock and yield between sessions in larger batches. */
  private async refresh(ids: string[], signal: AbortSignal, stamp: number) {
    const db = this.store.db, catalog = revision(db, 'catalog');
    const saved = this.store.setting<TopicState>('semanticTopics'), entries = this.entries();
    const sessions = new Map(this.sessions().map((s) => [s.id, s]));
    const centroids = saved?.model === MODEL_KEY ? saved.centroids.map(decode) : [];
    const nearest = new Map<string, [string, number][]>();
    let deadline = performance.now() + 8;
    for (const id of ids) {
      if (performance.now() >= deadline) {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (signal.aborted || revision(db, 'catalog') !== catalog) return;
        deadline = performance.now() + 8;
      }
      const entry = entries.get(id), session = sessions.get(id);
      if (!entry || !session) continue;
      const matches: [string, number][] = [];
      for (const [other, candidate] of entries) {
        const peer = sessions.get(other);
        if (other === id || !peer || related(session, peer)) continue;
        const score = dot(entry.vector, candidate.vector);
        if (score >= LINK_THRESHOLD) matches.push([other, score]);
      }
      nearest.set(id, matches.sort((a, b) => b[1] - a[1]).slice(0, LINKS_PER_SESSION));
    }
    await this.whenIdle(signal, () => this.store.importWrite(() => {
      if (revision(db, 'vectors') !== stamp || revision(db, 'catalog') !== catalog) return;
      const removeTopic = db.prepare('DELETE FROM semantic_topics WHERE session_id=?');
      const topic = db.prepare('INSERT INTO semantic_topics (session_id, topic, label) VALUES (?,?,?)');
      const unlink = db.prepare('DELETE FROM semantic_links WHERE a=? OR b=?');
      const link = db.prepare('INSERT OR REPLACE INTO semantic_links (a, b, score) VALUES (?,?,?)');
      for (const id of ids) {
        unlink.run(id, id);
        removeTopic.run(id);
      }
      for (const [id, matches] of nearest) {
        if (centroids.length) {
          const t = nearestTopic(centroid(entries.get(id)!.chunks, TOPIC_DIMENSIONS), centroids);
          topic.run(id, t, saved!.labels[t]);
        }
        for (const [other, score] of matches) link.run(...[id, other].sort(), score);
      }
      if (saved) this.store.setting('semanticTopics', { ...saved, pending: (saved.pending ?? 0) + ids.length });
      db.prepare('DELETE FROM semantic_refresh WHERE stamp<=?').run(stamp);
    }));
  }
  private topicsStale() {
    const saved = this.store.setting<TopicState>('semanticTopics');
    // Libraries indexed before constellations existed also need their strong pairs.
    return this.count() > 0 && (saved?.model !== MODEL_KEY || !saved.links);
  }
  /** Re-cluster root sessions, warm-started from previous centroids so topics stay put. */
  private async recluster(signal: AbortSignal, stamp: number) {
    const catalog = revision(this.store.db, 'catalog');
    const entries = this.entries();
    const sessions = new Map(this.sessions().map((s) => [s.id, s]));
    const prompts = new Map(this.store.db.prepare('SELECT session_id, prompts FROM semantic_sessions').all().map((row) => [String(row.session_id), Number(row.prompts)]));
    const ids = [...entries.keys()].filter((id) => sessions.has(id));
    const clustered = ids.map((id) => { const s = sessions.get(id)!; return !s.parentID && !s.forkID && (prompts.get(id) ?? 0) > 0; });
    const k = topicCount(clustered.filter(Boolean).length);
    const saved = this.store.setting<TopicState>('semanticTopics');
    const result = k ? await this.engineFor().cluster({
      vectors: ids.map((id) => centroid(entries.get(id)!.chunks, TOPIC_DIMENSIONS)), clustered, k,
      texts: ids.map((id) => `${sessions.get(id)!.title}\n${entries.get(id)!.texts[0]}`),
      previous: saved?.model === MODEL_KEY ? saved.centroids.map(decode) : [],
    }) : { assignments: new Int32Array(), centroids: [], labels: [] };
    if (signal.aborted) return;
    // Recorded relationships are drawn as forks/children; never duplicate them as similarity.
    const pairs = (await this.engineFor().pairs(ids.map((id) => entries.get(id)!.vector), LINK_THRESHOLD, LINKS_PER_SESSION))
      .filter(([i, j]) => !related(sessions.get(ids[i])!, sessions.get(ids[j])!));
    await this.whenIdle(signal, () => this.store.importWrite(() => {
      const db = this.store.db;
      if (revision(db, 'vectors') !== stamp || revision(db, 'catalog') !== catalog) return;
      db.exec('DELETE FROM semantic_topics; DELETE FROM semantic_links');
      const link = db.prepare('INSERT OR IGNORE INTO semantic_links (a, b, score) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id=?) AND EXISTS (SELECT 1 FROM sessions WHERE id=?)');
      for (const [i, j, score] of pairs) { const [a, b] = [ids[i], ids[j]].sort(); link.run(a, b, score, a, b); }
      const insert = db.prepare('INSERT INTO semantic_topics (session_id, topic, label) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id=?)');
      ids.forEach((id, i) => { const topic = result.assignments[i]; if (k && topic >= 0) insert.run(id, topic, result.labels[topic], id); });
      this.store.setting('semanticTopics', { model: MODEL_KEY, centroids: result.centroids.map(encode), labels: result.labels, links: true, at: Date.now(), pending: 0 } satisfies TopicState);
      db.prepare('DELETE FROM semantic_refresh WHERE stamp<=?').run(stamp);
    }));
  }
}
