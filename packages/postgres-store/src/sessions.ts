/**
 * PostgresSessionStore: a transport's login ({@link SessionStore}) on PostgreSQL, for
 * `new BaileysProvider({ sessionStore })`.
 *
 * Two tables: `{prefix}session_owners` (one row per session with its owner token) and
 * `{prefix}session_records` (one row per record). Every method is a SINGLE statement, so it
 * is atomic with only `pool.query()`: `write` and `clear` lock the owner row, check the token
 * and change the records in the same statement. A claim waits for that lock, and a write that
 * waited for a claim re-checks the token (READ COMMITTED, PostgreSQL's default level).
 *
 * The pool is borrowed, never ended: usually through {@link PostgresStore.sessions}, which
 * shares the store's pool (start the store first; the bot does it when it is the bot's store).
 *
 * @example
 * ```ts
 * const store = new PostgresStore({ url: process.env.DATABASE_URL })
 * const provider = new BaileysProvider({ session: 'my-bot', sessionStore: store.sessions() })
 * const bot = new Bot({ provider, store })
 * ```
 */

import type { SessionStore } from '@botmesh/core/spi'
import type { NativePostgresPool } from './PostgresStore.js'
import { assertTablePrefix } from './prefix.js'
import { toNum, type PostgresQueryable } from './schedules.js'

export interface PostgresSessionStoreOptions {
  /** A `pg` Pool (or any {@link PostgresQueryable}). Never ended by this class. */
  pool: PostgresQueryable | NativePostgresPool
  /** Table-name prefix (plain SQL identifier prefix, at most 42 characters). Default `''`. */
  tablePrefix?: string
}

const CATALOG_RACE_CODES = new Set(['23505', '42P07', '42710'])
const SCHEMA_ATTEMPTS = 5

export class PostgresSessionStore implements SessionStore {
  readonly ownersTable: string
  readonly recordsTable: string
  private readonly pool: PostgresQueryable

  constructor(opts: PostgresSessionStoreOptions) {
    const prefix = opts.tablePrefix ?? ''
    assertTablePrefix('PostgresSessionStore', prefix)
    if (!opts.pool || typeof (opts.pool as { query?: unknown }).query !== 'function') {
      throw new TypeError('PostgresSessionStore: `pool` must be a pg Pool (or an object with query())')
    }
    this.ownersTable = `${prefix}session_owners`
    this.recordsTable = `${prefix}session_records`
    this.pool = opts.pool as PostgresQueryable
  }

  /** The idempotent schema statements. Keys use the "C" collation, so a prefix search can use the primary key. */
  schemaStatements(): string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${this.ownersTable} (session TEXT PRIMARY KEY, token BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS ${this.recordsTable} (session TEXT NOT NULL, key TEXT COLLATE "C" NOT NULL, value TEXT NOT NULL, PRIMARY KEY (session, key))`,
    ]
  }

  /** Create the tables (idempotent; a catalog race between processes starting together is retried). */
  async start(): Promise<void> {
    for (const statement of this.schemaStatements()) {
      for (let attempt = 1; ; attempt++) {
        try {
          await this.pool.query(statement)
          break
        } catch (err) {
          const code = typeof err === 'object' && err !== null ? String((err as { code?: unknown }).code) : ''
          if (attempt >= SCHEMA_ATTEMPTS || !CATALOG_RACE_CODES.has(code)) throw err
        }
      }
    }
  }

  async claim(session: string): Promise<number> {
    const { rows } = await this.pool.query(
      `INSERT INTO ${this.ownersTable} AS o (session, token) VALUES ($1, 1) ON CONFLICT (session) DO UPDATE SET token = o.token + 1 RETURNING token`,
      [session],
    )
    return toNum((rows[0] as { token: unknown }).token)
  }

  async read(session: string, keys: readonly string[]): Promise<Map<string, string>> {
    if (keys.length === 0) return new Map()
    const { rows } = await this.pool.query(
      `SELECT key, value FROM ${this.recordsTable} WHERE session = $1 AND key = ANY($2::text[])`,
      [session, [...keys]],
    )
    return new Map((rows as Array<{ key: string; value: string }>).map((row) => [row.key, row.value]))
  }

  async keys(session: string, prefix: string): Promise<string[]> {
    const { rows } = await this.pool.query(
      `SELECT key FROM ${this.recordsTable} WHERE session = $1 AND key LIKE $2`,
      [session, `${prefix.replace(/[\\%_]/g, '\\$&')}%`],
    )
    return (rows as Array<{ key: string }>).map((row) => row.key)
  }

  async write(session: string, token: number, changes: ReadonlyMap<string, string | null>): Promise<boolean> {
    const removed: string[] = []
    const keys: string[] = []
    const values: string[] = []
    for (const [key, value] of changes) {
      if (value === null) removed.push(key)
      else {
        keys.push(key)
        values.push(value)
      }
    }
    const { rows } = await this.pool.query(
      `WITH owner AS (SELECT session FROM ${this.ownersTable} WHERE session = $1 AND token = $2 FOR UPDATE), ` +
        `removed AS (DELETE FROM ${this.recordsTable} r USING owner WHERE r.session = owner.session AND r.key = ANY($3::text[])), ` +
        `saved AS (INSERT INTO ${this.recordsTable} (session, key, value) SELECT owner.session, v.key, v.value ` +
        'FROM owner, unnest($4::text[], $5::text[]) AS v(key, value) ON CONFLICT (session, key) DO UPDATE SET value = EXCLUDED.value) ' +
        'SELECT count(*) AS owned FROM owner',
      [session, token, removed, keys, values],
    )
    return toNum((rows[0] as { owned: unknown }).owned) > 0
  }

  async clear(session: string, token: number): Promise<boolean> {
    const { rows } = await this.pool.query(
      `WITH owner AS (SELECT session FROM ${this.ownersTable} WHERE session = $1 AND token = $2 FOR UPDATE), ` +
        `removed AS (DELETE FROM ${this.recordsTable} r USING owner WHERE r.session = owner.session) ` +
        'SELECT count(*) AS owned FROM owner',
      [session, token],
    )
    return toNum((rows[0] as { owned: unknown }).owned) > 0
  }
}
