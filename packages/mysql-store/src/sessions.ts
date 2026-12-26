/**
 * MysqlSessionStore: a transport's login ({@link SessionStore}) on MySQL/MariaDB, for
 * `new BaileysProvider({ sessionStore })`.
 *
 * Two InnoDB tables: `{prefix}session_owners` (one row per session with its owner token) and
 * `{prefix}session_records` (one row per record). Names and keys are VARBINARY, so they are
 * compared byte by byte. `write` and `clear` lock the owner row (`SELECT … FOR UPDATE`), check
 * the token and change the records in one transaction; a deadlock is retried.
 *
 * The pool is borrowed, never closed: usually through {@link MysqlStore.sessions}, which
 * shares the store's pool (start the store first; the bot does it when it is the bot's store).
 *
 * @example
 * ```ts
 * const store = new MysqlStore({ url: process.env.MYSQL_URL })
 * const provider = new BaileysProvider({ session: 'my-bot', sessionStore: store.sessions() })
 * const bot = new Bot({ provider, store })
 * ```
 */

import type { SessionStore } from '@botmesh/core/spi'
import type { MysqlConnectionLike, MysqlQueryResult, NativeMysqlPool } from './MysqlStore.js'
import { toNum, type MysqlScheduleQueryable } from './schedules.js'

export interface MysqlSessionStoreOptions {
  /** A mysql2/promise pool (or any {@link MysqlScheduleQueryable}). Never closed by this class. */
  pool: MysqlScheduleQueryable | NativeMysqlPool
  /** Table-name prefix (`[A-Za-z0-9_]*`). Default `''`. */
  tablePrefix?: string
}

/** Column limits, in bytes (InnoDB allows 3072 for a whole key). */
const MAX_SESSION_BYTES = 512
const MAX_KEY_BYTES = 1024
/** MySQL names are at most 64 characters: `{prefix}session_records`. */
const MAX_PREFIX_LENGTH = 64 - 'session_records'.length
const ER_LOCK_DEADLOCK = 1213
const ATTEMPTS = 5
/** Rows per statement, so a large batch never builds one huge packet. */
const CHUNK = 500

const errno = (err: unknown): unknown => (typeof err === 'object' && err !== null ? (err as { errno?: unknown }).errno : undefined)

/**
 * mysql2 attaches the statement, with its values written into it, to every error it reports.
 * Those values are session keys, and an error usually ends up in a log.
 */
function withoutSql(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) {
    for (const field of ['sql', 'parameters']) if (field in err) delete (err as Record<string, unknown>)[field]
  }
  return err
}

/** VARBINARY columns come back as Buffers. */
function text(v: unknown): string {
  return v instanceof Uint8Array ? new TextDecoder().decode(v) : String(v)
}

function checkBytes(what: string, value: string, max: number): void {
  const bytes = Buffer.byteLength(value, 'utf8')
  if (bytes > max) throw new RangeError(`MysqlSessionStore: ${what} is ${bytes} bytes, the limit is ${max}`)
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK))
  return out
}

const marks = (items: readonly unknown[], one = '?'): string => items.map(() => one).join(', ')

export class MysqlSessionStore implements SessionStore {
  readonly ownersTable: string
  readonly recordsTable: string
  private readonly pool: MysqlScheduleQueryable

  constructor(opts: MysqlSessionStoreOptions) {
    const prefix = opts.tablePrefix ?? ''
    if (!/^[A-Za-z0-9_]*$/.test(prefix)) {
      throw new Error(`MysqlSessionStore: invalid tablePrefix ${JSON.stringify(prefix)} (only [A-Za-z0-9_] allowed)`)
    }
    if (prefix.length > MAX_PREFIX_LENGTH) {
      throw new RangeError(
        `MysqlSessionStore: tablePrefix is ${prefix.length} characters; it can be at most ${MAX_PREFIX_LENGTH} characters (MySQL names are limited to 64)`,
      )
    }
    const pool = opts.pool as Partial<MysqlScheduleQueryable> | undefined
    if (!pool || typeof pool.query !== 'function' || typeof pool.getConnection !== 'function') {
      throw new TypeError('MysqlSessionStore: `pool` must be a mysql2/promise pool (query() and getConnection())')
    }
    this.ownersTable = `${prefix}session_owners`
    this.recordsTable = `${prefix}session_records`
    this.pool = opts.pool as MysqlScheduleQueryable
  }

  /** The idempotent schema statements. */
  schemaStatements(): string[] {
    return [
      `CREATE TABLE IF NOT EXISTS \`${this.ownersTable}\` (session VARBINARY(${MAX_SESSION_BYTES}) NOT NULL PRIMARY KEY, token BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS \`${this.recordsTable}\` (session VARBINARY(${MAX_SESSION_BYTES}) NOT NULL, record_key VARBINARY(${MAX_KEY_BYTES}) NOT NULL, ` +
        'value LONGTEXT NOT NULL, PRIMARY KEY (session, record_key)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ROW_FORMAT=DYNAMIC',
    ]
  }

  /** Create the tables (idempotent). */
  async start(): Promise<void> {
    for (const statement of this.schemaStatements()) await this.pool.query(statement)
  }

  async claim(session: string): Promise<number> {
    checkBytes('the session name', session, MAX_SESSION_BYTES)
    return this.transaction(async (conn) => {
      await conn.query(`INSERT INTO \`${this.ownersTable}\` (session, token) VALUES (?, 1) ON DUPLICATE KEY UPDATE token = token + 1`, [session])
      const [rows] = await conn.query(`SELECT token FROM \`${this.ownersTable}\` WHERE session = ? FOR UPDATE`, [session])
      return toNum(rows[0]!.token)
    })
  }

  async read(session: string, keys: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    for (const some of chunks(keys)) {
      const [rows] = await this.query(
        `SELECT record_key, value FROM \`${this.recordsTable}\` WHERE session = ? AND record_key IN (${marks(some)})`,
        [session, ...some],
      )
      for (const row of rows) out.set(text(row.record_key), text(row.value))
    }
    return out
  }

  async keys(session: string, prefix: string): Promise<string[]> {
    // From the prefix up to the prefix followed by 0xFF, a byte no UTF-8 text contains.
    const [rows] = await this.query(
      `SELECT record_key FROM \`${this.recordsTable}\` WHERE session = ? AND record_key >= ? AND record_key < ?`,
      [session, prefix, Buffer.concat([Buffer.from(prefix, 'utf8'), Buffer.from([0xff])])],
    )
    return rows.map((row) => text(row.record_key))
  }

  async write(session: string, token: number, changes: ReadonlyMap<string, string | null>): Promise<boolean> {
    const removed: string[] = []
    const saved: Array<[string, string]> = []
    for (const [key, value] of changes) {
      checkBytes('a record key', key, MAX_KEY_BYTES)
      if (value === null) removed.push(key)
      else saved.push([key, value])
    }
    return this.transaction(async (conn) => {
      if (!(await this.owns(conn, session, token))) return false
      for (const some of chunks(removed)) {
        await conn.query(`DELETE FROM \`${this.recordsTable}\` WHERE session = ? AND record_key IN (${marks(some)})`, [session, ...some])
      }
      for (const some of chunks(saved)) {
        await conn.query(
          `INSERT INTO \`${this.recordsTable}\` (session, record_key, value) VALUES ${marks(some, '(?, ?, ?)')} ON DUPLICATE KEY UPDATE value = VALUES(value)`,
          some.flatMap(([key, value]) => [session, key, value]),
        )
      }
      return true
    })
  }

  async clear(session: string, token: number): Promise<boolean> {
    return this.transaction(async (conn) => {
      if (!(await this.owns(conn, session, token))) return false
      await conn.query(`DELETE FROM \`${this.recordsTable}\` WHERE session = ?`, [session])
      return true
    })
  }

  private async query(sql: string, params: readonly unknown[]): Promise<MysqlQueryResult> {
    try {
      return await this.pool.query(sql, params)
    } catch (err) {
      throw withoutSql(err)
    }
  }

  /** Lock the owner row and compare its token. Holding the lock keeps any other claim waiting. */
  private async owns(conn: MysqlConnectionLike, session: string, token: number): Promise<boolean> {
    const [rows] = await conn.query(`SELECT token FROM \`${this.ownersTable}\` WHERE session = ? FOR UPDATE`, [session])
    return rows[0] !== undefined && toNum(rows[0].token) === token
  }

  /** Run `work` in a transaction on its own connection; a deadlock (rolled back by the server) runs it again. */
  private async transaction<T>(work: (conn: MysqlConnectionLike) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection()
    let reusable = true
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await conn.query('START TRANSACTION')
          const result = await work(conn)
          await conn.query('COMMIT')
          return result
        } catch (err) {
          try {
            await conn.query('ROLLBACK')
          } catch {
            reusable = false // never hand a connection with an open transaction back to the pool
          }
          if (reusable && errno(err) === ER_LOCK_DEADLOCK && attempt < ATTEMPTS) continue
          throw withoutSql(err)
        }
      }
    } finally {
      if (!reusable && typeof conn.destroy === 'function') conn.destroy()
      else conn.release()
    }
  }
}
