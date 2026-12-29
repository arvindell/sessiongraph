import type { DatabaseSync } from 'node:sqlite';
import { statement } from './session-rows';

/** Each revision advances in the transaction changing the data it describes.
 * Includes writes from other windows, the CLI, imports and cascading deletes. */
const revisions = {
  catalog: ['sessions', 'linked_sessions', 'projects', 'project_worktrees'],
  topics: ['semantic_topics'],
  vectors: ['semantic_chunks', 'semantic_sessions'],
  owners: ['messages'],
};
export function revision(db: DatabaseSync, key: keyof typeof revisions) {
  return Number(statement(db, 'SELECT value FROM revisions WHERE name=?').get(key)!.value);
}

/** Message IDs from different sessions can interleave after an incremental
 * import. Runs are inclusive, disjoint, and indexed by their right endpoint. */
export const CHECKPOINTS = `
  CREATE TABLE IF NOT EXISTS revisions (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS message_owners (hi INTEGER PRIMARY KEY, lo INTEGER NOT NULL, id TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS owner_insert AFTER INSERT ON messages BEGIN
    UPDATE message_owners SET hi=new.rowid WHERE hi=new.rowid-1 AND id=new.session_id;
    INSERT INTO message_owners SELECT new.rowid,new.rowid,new.session_id WHERE changes()=0;
  END;
  CREATE TRIGGER IF NOT EXISTS owner_delete AFTER DELETE ON messages BEGIN
    INSERT INTO message_owners SELECT old.rowid-1,lo,id FROM message_owners
      WHERE hi=(SELECT min(hi) FROM message_owners WHERE hi>=old.rowid) AND lo<old.rowid;
    UPDATE message_owners SET lo=old.rowid+1 WHERE hi=(SELECT min(hi) FROM message_owners WHERE hi>=old.rowid) AND lo<=old.rowid;
    DELETE FROM message_owners WHERE hi=old.rowid;
  END;
  CREATE TABLE IF NOT EXISTS discovery_cache (
    source TEXT, kind TEXT, path TEXT, data TEXT NOT NULL, PRIMARY KEY(source,kind,path)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS startup_view (
    id INTEGER PRIMARY KEY CHECK(id=1), version TEXT NOT NULL, preview TEXT, payload BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS append_state (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    revision TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS semantic_queue (id TEXT PRIMARY KEY, stamp INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS semantic_refresh (
    id TEXT PRIMARY KEY REFERENCES semantic_sessions(session_id) ON DELETE CASCADE, stamp INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS semantic_centroids (
    session_id TEXT PRIMARY KEY REFERENCES semantic_sessions(session_id) ON DELETE CASCADE, vector BLOB NOT NULL);
  CREATE TRIGGER IF NOT EXISTS refresh_relationships AFTER UPDATE OF parent_id, fork_id ON sessions
    WHEN old.parent_id IS NOT new.parent_id OR old.fork_id IS NOT new.fork_id
    BEGIN
      INSERT INTO semantic_refresh
        SELECT session_id, (SELECT value FROM revisions WHERE name='vectors')
        FROM semantic_sessions WHERE session_id=new.id
        ON CONFLICT(id) DO UPDATE SET stamp=excluded.stamp;
    END;
  ${Object.entries(revisions).map(([name, tables]) => `
    INSERT OR IGNORE INTO revisions VALUES ('${name}',0);
    ${tables.map(table => ['INSERT','UPDATE','DELETE'].map(action => `
      CREATE TRIGGER IF NOT EXISTS revision_${table}_${action} AFTER ${action} ON ${table}
      ${table === 'semantic_sessions' && action === 'UPDATE' ? 'WHEN old.model IS NOT new.model OR old.session_id IS NOT new.session_id' : ''}
      BEGIN
        UPDATE revisions SET value=value+1 WHERE name='${name}';
        ${table === 'sessions' ? `DELETE FROM discovery_cache WHERE source=${action === 'DELETE' ? 'old' : 'new'}.source AND kind='completed';` : ''}
        ${table === 'semantic_chunks' ? `DELETE FROM semantic_centroids WHERE session_id=${action === 'DELETE' ? 'old' : 'new'}.session_id;` : ''}
        ${table === 'sessions' || table === 'linked_sessions' ? `
          INSERT INTO semantic_queue VALUES (${action === 'DELETE' ? 'old' : 'new'}.${table === 'sessions' ? 'id' : 'linked_session_id'},
            (SELECT value FROM revisions WHERE name='catalog'))
          ON CONFLICT(id) DO UPDATE SET stamp=excluded.stamp;` : ''}
      END;`).join('')).join('')}`).join('')}`;

export function upgradeCheckpoints(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (Number(db.prepare('PRAGMA user_version').get()!.user_version) < 13) {
      db.exec(CHECKPOINTS);
      // A large contentless FTS index can take seconds to drop. The app's
      // history worker retires it and populates ownership after opening.
      db.exec(`
        INSERT OR REPLACE INTO settings SELECT 'ownersPending','true'
          WHERE EXISTS (SELECT 1 FROM messages INDEXED BY messages_by_session);
        DROP TRIGGER IF EXISTS search_messages_delete;
        PRAGMA user_version=13;`);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function ownersPending(db: DatabaseSync) {
  return Boolean(statement(db, "SELECT 1 FROM settings WHERE key='ownersPending'").get());
}
export function searchUpgradePending(db: DatabaseSync) {
  return ownersPending(db) || Boolean(statement(db, "SELECT 1 FROM sqlite_master WHERE name='search_messages'").get());
}

/** The covering index groups each session's rowids in order. During upgrade
 * a reader can use these exact same runs in its own snapshot immediately. */
export function scanOwners(db: DatabaseSync) {
  const runs: { id: string; lo: number; hi: number }[] = [];
  const query = db.prepare('SELECT session_id, rowid FROM messages INDEXED BY messages_by_session ORDER BY session_id, rowid');
  query.setReturnArrays(true);
  for (const row of query.iterate()) {
    const id = String(row[0]), position = Number(row[1]), last = runs.at(-1);
    if (last && last.id === id && last.hi + 1 === position) last.hi = position;
    else runs.push({ id, lo: position, hi: position });
  }
  return runs;
}

/** Work in two transactions so readers can use the saved map while SQLite
 * reclaims the obsolete index. A concurrent snapshot change retries cleanly. */
export function advanceSearchUpgrade(db: DatabaseSync) {
  db.exec('BEGIN');
  try {
    if (ownersPending(db)) {
      const runs = scanOwners(db);
      db.exec('DELETE FROM message_owners');
      const insert = db.prepare('INSERT INTO message_owners VALUES (?,?,?)');
      for (const { id, lo, hi } of runs) insert.run(hi, lo, id);
      db.exec("DELETE FROM settings WHERE key='ownersPending'");
    } else db.exec('DROP TABLE IF EXISTS search_messages');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
