/**
 * SQLiteSessionStore: a transport's login ({@link SessionStore}) on SQLite, for
 * `new BaileysProvider({ sessionStore })`.
 *
 * Table `session_owners` holds the owner token of each session and `session_records` its
 * records. Every change runs in a `BEGIN IMMEDIATE` transaction, so checking the token and
 * writing is one step even with several processes on the same file. Usually obtained from
 * {@link SQLiteStore.sessions}, which shares the store's connection.
 *
 * @example
 * ```ts
 * const store = new SQLiteStore({ file: './data/bot.db' })
 * const provider = new BaileysProvider({ session: 'my-bot', sessionStore: store.sessions() })
 * const bot = new Bot({ provider, store })
 * ```
 */

import type BetterSqlite3 from 'better-sqlite3'
import type { SessionStore } from '@botmesh/core/spi'
import type { SQLiteDatabaseLike } from './schedules.js'

/** Idempotent schema of the session tables (schema version 3). */
export const SESSIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS session_owners (session TEXT PRIMARY KEY, token INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS session_records (
    session TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (session, key)
  ) WITHOUT ROWID;
`

let bindSessions: (store: SQLiteSessionStore, db: SQLiteDatabaseLike) => void

/**
 * Re-point a session store at a reopened connection (`SQLiteStore.start()` after a
 * `stop()`). Package-internal: not exported from the entry point.
 */
export function rebindSessionStore(store: SQLiteSessionStore, db: SQLiteDatabaseLike): void {
  bindSessions(store, db)
}

export class SQLiteSessionStore implements SessionStore {
  static {
    bindSessions = (store, db) => store.bind(db)
  }

  private claimStmt!: BetterSqlite3.Statement
  private readStmt!: BetterSqlite3.Statement
  private keysStmt!: BetterSqlite3.Statement
  private writeTx!: (session: string, token: number, changes: ReadonlyMap<string, string | null>) => boolean
  private clearTx!: (session: string, token: number) => boolean

  /**
   * @param database An open better-sqlite3 `Database`. Typed structurally so the emitted
   *   declarations do not require `@types/better-sqlite3` in consumer projects.
   */
  constructor(database: SQLiteDatabaseLike) {
    this.bind(database)
  }

  /** The DDL only serves a bare connection: a database opened by {@link SQLiteStore} already has the tables. */
  private bind(database: SQLiteDatabaseLike): void {
    const db = database as unknown as BetterSqlite3.Database
    db.exec(SESSIONS_SCHEMA)
    this.claimStmt = db.prepare('INSERT INTO session_owners (session, token) VALUES (?, 1) ON CONFLICT(session) DO UPDATE SET token = token + 1 RETURNING token')
    this.readStmt = db.prepare('SELECT value FROM session_records WHERE session = ? AND key = ?')
    // SQLite compares text by its UTF-8 bytes: nothing that starts with the prefix sorts after prefix + U+10FFFF.
    this.keysStmt = db.prepare('SELECT key FROM session_records WHERE session = ? AND key >= ? AND key < ?')
    const owner = db.prepare('SELECT 1 FROM session_owners WHERE session = ? AND token = ?')
    const save = db.prepare('INSERT INTO session_records (session, key, value) VALUES (?, ?, ?) ON CONFLICT(session, key) DO UPDATE SET value = excluded.value')
    const remove = db.prepare('DELETE FROM session_records WHERE session = ? AND key = ?')
    const removeAll = db.prepare('DELETE FROM session_records WHERE session = ?')
    this.writeTx = db.transaction((session: string, token: number, changes: ReadonlyMap<string, string | null>) => {
      if (!owner.get(session, token)) return false
      for (const [key, value] of changes) {
        if (value === null) remove.run(session, key)
        else save.run(session, key, value)
      }
      return true
    }).immediate
    this.clearTx = db.transaction((session: string, token: number) => {
      if (!owner.get(session, token)) return false
      removeAll.run(session)
      return true
    }).immediate
  }

  async claim(session: string): Promise<number> {
    return Number((this.claimStmt.get(session) as { token: number | bigint }).token)
  }

  async read(session: string, keys: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    for (const key of keys) {
      const row = this.readStmt.get(session, key) as { value: string } | undefined
      if (row) out.set(key, row.value)
    }
    return out
  }

  async keys(session: string, prefix: string): Promise<string[]> {
    return (this.keysStmt.all(session, prefix, `${prefix}\u{10FFFF}`) as Array<{ key: string }>).map((row) => row.key)
  }

  async write(session: string, token: number, changes: ReadonlyMap<string, string | null>): Promise<boolean> {
    return this.writeTx(session, token, changes)
  }

  async clear(session: string, token: number): Promise<boolean> {
    return this.clearTx(session, token)
  }
}
