/**
 * PostgresStore — persistent / distributed {@link IStore} backed by PostgreSQL
 * (node-postgres, `pg`).
 *
 * All state lives in seven tables (names optionally namespaced by `tablePrefix`):
 * messages, chats, contacts, checkpoints, conversations, cursors and user_data
 * (`ctx.user`). Documents
 * are stored as **JSONB**; per-chat message logs are ordered by a dedicated
 * `timestamp BIGINT` column, which makes "last N messages" a plain
 * `ORDER BY timestamp DESC LIMIT n` + reverse. Any number of bot replicas can
 * share one PostgreSQL database.
 *
 * The pool is injectable (`opts.pool`) so tests — and callers that own a pool —
 * never need a live PostgreSQL server. When no pool is injected, `start()`
 * creates one from `connectionString`, creates the schema (idempotent
 * `CREATE TABLE IF NOT EXISTS`) and `stop()` ends it.
 *
 * @example
 * ```ts
 * import { Bot } from '@botmesh/core'
 * import { BaileysProvider } from '@botmesh/baileys'
 * import { PostgresStore } from '@botmesh/postgres-store'
 *
 * const store = new PostgresStore({
 *   connectionString: process.env.DATABASE_URL, // default: postgres://localhost:5432/botwa
 *   tablePrefix: 'mybot_',                      // default: ''
 * })
 * await store.start() // creates the pool (unless one was injected) + schema
 *
 * const bot = new Bot({
 *   provider: new BaileysProvider({ session: 'demo' }),
 *   store,
 * })
 * ```
 */

import type {
  AIMessage,
  FlowCheckpoint,
  IStore,
  LoggerLike,
  MessageRef,
  StoreListOptions,
  StoredChat,
  StoredContact,
  StoredMessage,
  UserId,
} from '@botmesh/core'
import type {
  UserDataEntry,
} from '@botmesh/core/spi'
import { legacyMessageKey, messageKey } from '@botmesh/core/spi'
import { PostgresUserData } from './userData.js'
import { PostgresScheduleStore } from './schedules.js'
import { PostgresSessionStore } from './sessions.js'
import { jsonbSafeString, toJsonb } from './jsonb.js'
import { connectionUrl, createPgPool } from './driver.js'
import { assertTablePrefix } from './prefix.js'

/**
 * SQL predicate: the row's message is the one with `ref.id = <a>` and
 * `ref.chatId = <b>` (placeholders). A legacy (unescaped) key can be another message's escaped
 * key — legacy 'c:%3A' of ('c', '%3A') is the key of ('c', ':') — so a row
 * found under one is only touched when its payload names the same message.
 */
function ownsMessage(a: string, b: string): string {
  return `msg #>> '{ref,id}' = ${a} AND msg #>> '{ref,chatId}' = ${b}`
}

/** The slice of a `pg` `QueryResult` this store consumes. */
export interface PostgresQueryResult {
  rows: unknown[]
  rowCount?: number | null
}

/**
 * Structural subset of the `pg` `Pool` used by {@link PostgresStore}. Tests
 * inject an in-memory fake (see tests/fakePool.ts); a real `Pool` is accepted
 * through {@link PostgresStoreOptions.pool} via {@link NativePostgresPool}.
 * All DB access goes through the single `query(text, values)` call.
 */
export interface PostgresPoolLike {
  query(text: string, values?: unknown[]): Promise<PostgresQueryResult>
  end(): Promise<void>
}

/**
 * A node-postgres `Pool` (or `Client`), typed structurally so that no published
 * declaration imports `pg`: any pg 8.x pool fits, and a consumer needs neither
 * `@types/pg` nor the same pg copy as this package. The store narrows it to
 * {@link PostgresPoolLike} at the boundary.
 */
export interface NativePostgresPool {
  query(...args: never[]): unknown
  end(...args: never[]): unknown
}

export interface PostgresStoreOptions {
  /**
   * PostgreSQL connection URL. Default: 'postgres://localhost:5432/botwa'.
   * Ignored when `pool` is given.
   */
  url?: string
  /** Same as `url`, under node-postgres' name for it. */
  connectionString?: string
  /**
   * Identifier prefix applied to every table name (e.g. 'mybot_' →
   * 'mybot_messages'), so apps/bots can share one database/schema. Default: ''.
   * Must be a plain SQL identifier prefix (letters, digits, underscores) of at most
   * 42 characters: PostgreSQL truncates names to 63 bytes, and a longer prefix made
   * table names collide. The constructor throws otherwise.
   */
  tablePrefix?: string
  /**
   * Inject an existing pool — a real `pg` `Pool` or any
   * {@link PostgresPoolLike} (e.g. an in-memory fake, REQUIRED for hermetic
   * tests). The store then never creates or ends it — the caller owns the
   * lifecycle.
   */
  pool?: PostgresPoolLike | NativePostgresPool
  /**
   * Max messages retained per chat. When set, `saveMessage` prunes the oldest
   * rows (by timestamp) beyond the cap. Default: undefined = unbounded.
   * Must be a non-negative integer, else the constructor throws a `RangeError`.
   */
  maxMessagesPerChat?: number
  /**
   * Rows deleted per statement by `purgeExpiredUserData` (default 1000). The
   * purge loops until no expired row is left, so a huge backlog is removed in
   * short statements instead of one long delete that holds locks (and, on
   * SQLite, blocks the event loop) for its whole duration. Must be a positive
   * integer, else the constructor throws a `RangeError`.
   */
  purgeBatchSize?: number
  /**
   * Receives lifecycle errors (pool end failure) and the connection errors of
   * idle clients of a store-created pool. An injected pool's 'error' events are
   * the caller's to handle (node-postgres crashes the process without a listener).
   * Any {@link LoggerLike} (pino, `console`, the bot's logger) fits; every method is optional.
   */
  logger?: Partial<LoggerLike>
}

/**
 * The BIGINT sort key for a message timestamp. `StoredMessage.timestamp` is any
 * JS number, but the column only takes integers (a fractional value was a
 * 22P02 on insert), so it is floored and clamped; NaN sorts as 0. The exact
 * value is kept in the JSONB document.
 */
function sortKey(timestamp: number): number {
  const n = Math.floor(Number(timestamp))
  if (Number.isNaN(n)) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(Number.MIN_SAFE_INTEGER, n))
}

/**
 * Concurrent `CREATE ... IF NOT EXISTS` of the same object (replicas booting at
 * once) can lose a catalog race: unique_violation on pg_type / pg_class (23505)
 * or duplicate_table / duplicate_object (42P07 / 42710). The object exists by
 * then, so re-running the idempotent statement succeeds.
 */
const CATALOG_RACE_CODES = new Set(['23505', '42P07', '42710'])
const SCHEMA_ATTEMPTS = 5

function isCatalogRace(err: unknown): boolean {
  return typeof err === 'object' && err !== null && CATALOG_RACE_CODES.has(String((err as { code?: unknown }).code))
}

export class PostgresStore implements IStore {
  private readonly connectionString: string
  private readonly prefix: string
  private readonly injectedPool?: PostgresPoolLike
  private readonly maxMessagesPerChat?: number
  private readonly logger?: Partial<LoggerLike>
  private pool?: PostgresPoolLike
  /** The own pool being created (the driver loads lazily), shared by concurrent `start()` calls. */
  private opening?: Promise<PostgresPoolLike>
  /** The `start()` in progress, which `stop()` waits for (else it could not end the pool being opened). */
  private starting?: Promise<void>
  private started = false
  /**
   * The schema exists on `pool`: set by the first `start()`. With an injected pool it stays
   * set after `stop()` (the pool is the caller's, and bots sharing this store each stop it),
   * so only use before the first `start()` fails; an own pool is ended by `stop()`.
   */
  private ready = false
  private readonly userData: PostgresUserData

  constructor(opts: PostgresStoreOptions = {}) {
    if (opts.maxMessagesPerChat != null && !(Number.isInteger(opts.maxMessagesPerChat) && opts.maxMessagesPerChat >= 0)) {
      throw new RangeError(`PostgresStore: maxMessagesPerChat must be a non-negative integer, got ${opts.maxMessagesPerChat}`)
    }
    if (opts.purgeBatchSize != null && !(Number.isInteger(opts.purgeBatchSize) && opts.purgeBatchSize > 0)) {
      throw new RangeError(`PostgresStore: purgeBatchSize must be a positive integer, got ${opts.purgeBatchSize}`)
    }
    this.connectionString = connectionUrl('PostgresStore', opts)
    this.maxMessagesPerChat = opts.maxMessagesPerChat
    const prefix = opts.tablePrefix ?? ''
    assertTablePrefix('PostgresStore', prefix)
    this.prefix = prefix
    this.injectedPool = opts.pool as PostgresPoolLike | undefined
    this.pool = this.injectedPool
    this.logger = opts.logger
    this.userData = new PostgresUserData(
      <T>(text: string, values?: unknown[]) =>
        this.query<T>(text, values) as Promise<{ rows: T[]; rowCount?: number | null }>,
      `${this.prefix}user_data`,
      opts.purgeBatchSize,
    )
  }

  /* Schema ------------------------------------------------------------------ *
   *   {prefix}messages      id TEXT PK, chat_id TEXT, timestamp BIGINT, msg JSONB
   *   {prefix}chats         id TEXT PK, data JSONB
   *   {prefix}contacts      id TEXT PK, data JSONB
   *   {prefix}checkpoints   key TEXT PK, cp JSONB
   *   {prefix}conversations key TEXT PK, messages JSONB
   *   {prefix}cursors       key TEXT PK, value TEXT
   *   {prefix}user_data     (user_id, namespace, key) PK, value TEXT (exact JSON),
   *                         expires_at BIGINT NULL (indexed), updated_at BIGINT  — ctx.user
   * -------------------------------------------------------------------------- */

  private table(name: 'messages' | 'chats' | 'contacts' | 'checkpoints' | 'conversations' | 'cursors'): string {
    return `${this.prefix}${name}`
  }

  private schemaStatements(): string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${this.table('messages')} (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, timestamp BIGINT NOT NULL, msg JSONB NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS ${this.table('messages')}_chat_ts_idx ON ${this.table('messages')} (chat_id, timestamp)`,
      `CREATE TABLE IF NOT EXISTS ${this.table('chats')} (id TEXT PRIMARY KEY, data JSONB NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS ${this.table('contacts')} (id TEXT PRIMARY KEY, data JSONB NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS ${this.table('checkpoints')} (key TEXT PRIMARY KEY, cp JSONB NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS ${this.table('conversations')} (key TEXT PRIMARY KEY, messages JSONB NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS ${this.table('cursors')} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      ...this.userData.schemaStatements(),
    ]
  }

  /** Single funnel for all DB access: parameterized statements only. */
  private async query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }> {
    const pool = this.pool
    // An injected pool exists from the constructor, but the tables only after start().
    if (!pool || !this.ready) {
      throw new Error('PostgresStore is not started — call start() before using it')
    }
    return (await pool.query(text, values)) as { rows: T[] }
  }

  /**
   * JSONB columns come back already parsed from node-postgres; tolerate raw
   * JSON strings too (some test fakes / text-mode drivers return those).
   */
  private asJson<T>(value: unknown): T {
    return (typeof value === 'string' ? JSON.parse(value) : value) as T
  }

  /* Messages ---------------------------------------------------------------- */

  /**
   * Upsert keyed by `messageKey(ref)`. A message without `ref.id` or `chatId`
   * is ignored, like MemoryStore: providers send `''` when they have no stable
   * id, and keying those would make them overwrite each other.
   */
  async saveMessage(msg: StoredMessage): Promise<void> {
    if (!msg.ref?.id || !msg.chatId) return
    const t = this.table('messages')
    const key = messageKey(msg.ref)
    const legacy = legacyMessageKey(msg.ref)
    const upsert =
      `INSERT INTO ${t} (id, chat_id, timestamp, msg) VALUES ($1, $2, $3, $4) ` +
      'ON CONFLICT (id) DO UPDATE SET chat_id = EXCLUDED.chat_id, timestamp = EXCLUDED.timestamp, msg = EXCLUDED.msg'
    const values = [key, msg.chatId, sortKey(msg.timestamp), toJsonb(msg)]
    if (legacy === key) {
      await this.query(upsert, values)
    } else {
      // Same statement drops the copy an older version wrote under the legacy
      // key (else the message would be listed twice) — only when that row
      // holds THIS message: the legacy key can be another message's key.
      await this.query(
        `WITH legacy AS (DELETE FROM ${t} WHERE id = $5 AND chat_id = $2 AND ${ownsMessage('$6', '$7')}) ${upsert}`,
        [...values, legacy, msg.ref.id, msg.ref.chatId],
      )
    }
    await this.trimChat(msg.chatId)
  }

  /** Prune the oldest messages of a chat beyond `maxMessagesPerChat` (no-op when unset). */
  private async trimChat(chatId: string): Promise<void> {
    if (this.maxMessagesPerChat == null) return
    const t = this.table('messages')
    await this.query(
      `DELETE FROM ${t} WHERE chat_id = $1 AND id NOT IN ` +
        `(SELECT id FROM ${t} WHERE chat_id = $1 ORDER BY timestamp DESC, id DESC LIMIT $2)`,
      [chatId, this.maxMessagesPerChat],
    )
  }

  async getMessage(ref: MessageRef): Promise<StoredMessage | undefined> {
    if (!ref.id || !ref.chatId) return undefined
    const key = messageKey(ref)
    const found = await this.messageRow(key, ref)
    if (found) return found
    // Rows written before keys were escaped (only differs when an id has ':' or '%').
    const legacy = legacyMessageKey(ref)
    return legacy === key ? undefined : this.messageRow(legacy, ref)
  }

  /**
   * The message stored under `key` when it IS `ref`. A legacy key alone may
   * belong to another chat, or be another message's escaped key, so the
   * payload's own ref is checked.
   */
  private async messageRow(key: string, ref: MessageRef): Promise<StoredMessage | undefined> {
    const { rows } = await this.query<{ msg: unknown }>(
      `SELECT msg FROM ${this.table('messages')} WHERE id = $1 AND chat_id = $2`,
      [key, ref.chatId],
    )
    const row = rows[0]
    const msg = row ? this.asJson<StoredMessage>(row.msg) : undefined
    // The stored copy holds U+FFFD where the id had a lone surrogate (JSONB sanitizing; the
    // TEXT key gets the same through UTF-8), so compare against the sanitized ref.
    return msg?.ref?.id === jsonbSafeString(ref.id) && msg?.ref?.chatId === jsonbSafeString(ref.chatId) ? msg : undefined
  }

  async getMessagesByChat(chatId: string, limit = 50): Promise<StoredMessage[]> {
    // MemoryStore's window for ANY number: non-positive/NaN gives nothing, a
    // fraction rounds up, Infinity means everything (LIMIT NULL = no limit).
    // Raw, PostgreSQL rejected a negative LIMIT and a non-integer BIGINT.
    if (!(limit > 0)) return []
    const count = Number.isFinite(limit) ? Math.min(Math.ceil(limit), Number.MAX_SAFE_INTEGER) : null
    // Latest `limit` rows, newest first — then reversed to oldest -> newest.
    // Timestamp ties break by id, the same order trimChat keeps, so the window
    // is deterministic and shows exactly the rows a capped store retains.
    const { rows } = await this.query<{ msg: unknown }>(
      `SELECT msg FROM ${this.table('messages')} WHERE chat_id = $1 ORDER BY timestamp DESC, id DESC LIMIT $2`,
      [chatId, count],
    )
    return rows.map((r) => this.asJson<StoredMessage>(r.msg)).reverse()
  }

  /** Reads the whole message table: meant for data-subject requests, not for a handler. */
  async getMessagesBySender(senderId: UserId): Promise<StoredMessage[]> {
    const { rows } = await this.query<{ msg: unknown }>(
      `SELECT msg FROM ${this.table('messages')} WHERE msg->>'senderId' = $1`,
      [jsonbSafeString(senderId)],
    )
    return rows.map((r) => this.asJson<StoredMessage>(r.msg))
  }

  async deleteMessage(ref: MessageRef): Promise<void> {
    const key = messageKey(ref)
    const legacy = legacyMessageKey(ref)
    const t = this.table('messages')
    // Only rows that hold THIS message: a legacy key can be another message's key.
    const owns = ownsMessage('$3', '$2')
    if (legacy === key) {
      await this.query(`DELETE FROM ${t} WHERE id = $1 AND chat_id = $2 AND ${owns}`, [key, ref.chatId, ref.id])
    } else {
      await this.query(
        `WITH legacy AS (DELETE FROM ${t} WHERE id = $4 AND chat_id = $2 AND ${owns}) DELETE FROM ${t} WHERE id = $1 AND chat_id = $2 AND ${owns}`,
        [key, ref.chatId, ref.id, legacy],
      )
    }
  }

  /* Chats ------------------------------------------------------------------- */

  async upsertChat(chat: StoredChat): Promise<void> {
    await this.mergeUpsert('chats', chat.id, chat)
  }
  async getChat(chatId: string): Promise<StoredChat | undefined> {
    const { rows } = await this.query<{ data: unknown }>(
      `SELECT data FROM ${this.table('chats')} WHERE id = $1`,
      [chatId],
    )
    const row = rows[0]
    return row ? this.asJson<StoredChat>(row.data) : undefined
  }
  async listChats(options?: StoreListOptions): Promise<StoredChat[]> {
    const { rows } = await this.list<{ data: unknown }>('data', 'chats', 'id', options)
    return rows.map((r) => this.asJson<StoredChat>(r.data))
  }
  /**
   * Removes the chat record AND purges its message log (consistent with
   * MemoryStore) in ONE statement — a data-modifying CTE — so both commit or
   * neither does. Two `pool.query()` calls were two transactions: a failure in
   * between left the chat record without its log, or the reverse.
   */
  async deleteChat(chatId: string): Promise<void> {
    await this.query(
      `WITH purged AS (DELETE FROM ${this.table('messages')} WHERE chat_id = $1) DELETE FROM ${this.table('chats')} WHERE id = $1`,
      [chatId],
    )
  }

  /* Contacts ---------------------------------------------------------------- */

  async upsertContact(contact: StoredContact): Promise<void> {
    await this.mergeUpsert('contacts', contact.id, contact)
  }
  async getContact(userId: string): Promise<StoredContact | undefined> {
    const { rows } = await this.query<{ data: unknown }>(
      `SELECT data FROM ${this.table('contacts')} WHERE id = $1`,
      [userId],
    )
    const row = rows[0]
    return row ? this.asJson<StoredContact>(row.data) : undefined
  }
  async listContacts(options?: StoreListOptions): Promise<StoredContact[]> {
    const { rows } = await this.list<{ data: unknown }>('data', 'contacts', 'id', options)
    return rows.map((r) => this.asJson<StoredContact>(r.data))
  }

  async deleteContact(userId: string): Promise<void> {
    await this.query(`DELETE FROM ${this.table('contacts')} WHERE id = $1`, [userId])
  }

  /**
   * Shallow-merge upsert with MemoryStore semantics (`{ ...existing, ...patch }`:
   * present keys overwrite, keys explicitly set to `undefined` are removed),
   * done ATOMICALLY on the server: on conflict the row is merged in a single
   * statement — `(data - <undefined keys>) || patch` — so concurrent partial
   * upserts of one id (overlapping events, several replicas) never drop each
   * other's fields. A read-modify-write in JS lost them.
   *
   * One round trip, no prior read: the INSERT branch only runs when no row
   * exists at write time, and then the merge result is the patch itself.
   */
  private async mergeUpsert(
    name: 'chats' | 'contacts',
    id: string,
    patch: StoredChat | StoredContact,
  ): Promise<void> {
    const t = this.table(name)
    const cleared = Object.entries(patch)
      .filter(([, v]) => v === undefined)
      .map(([k]) => jsonbSafeString(k))
    // EXCLUDED.data is the proposed row, i.e. the patch: sent once, used by both branches.
    await this.query(
      `INSERT INTO ${t} (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = (${t}.data - $3::text[]) || EXCLUDED.data`,
      [id, toJsonb(patch), cleared],
    )
  }

  /* Delivery cursor ---------------------------------------------------------- */

  async getCursor(key: string): Promise<string | undefined> {
    const { rows } = await this.query<{ value: string }>(
      `SELECT value FROM ${this.table('cursors')} WHERE key = $1`,
      [key],
    )
    return rows[0]?.value
  }
  async setCursor(key: string, value: string): Promise<void> {
    await this.query(
      `INSERT INTO ${this.table('cursors')} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, value],
    )
  }

  /* Flow checkpoints ---------------------------------------------------------- */

  async getCheckpoint(key: string): Promise<FlowCheckpoint | undefined> {
    const { rows } = await this.query<{ cp: unknown }>(
      `SELECT cp FROM ${this.table('checkpoints')} WHERE key = $1`,
      [key],
    )
    const row = rows[0]
    return row ? this.asJson<FlowCheckpoint>(row.cp) : undefined
  }
  async setCheckpoint(key: string, cp: FlowCheckpoint): Promise<void> {
    await this.query(
      `INSERT INTO ${this.table('checkpoints')} (key, cp) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET cp = EXCLUDED.cp`,
      [key, toJsonb(cp)],
    )
  }
  async clearCheckpoint(key: string): Promise<void> {
    await this.query(`DELETE FROM ${this.table('checkpoints')} WHERE key = $1`, [key])
  }
  /**
   * Compare-and-set write (see `IStore.setCheckpointIf`): one conditional statement per
   * case (an upsert guarded by `WHERE` for revision 0, a conditional `UPDATE` otherwise),
   * so concurrent writers on one key see exactly one winner.
   */
  async setCheckpointIf(key: string, cp: FlowCheckpoint, expectedRevision: number): Promise<boolean> {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new RangeError(`PostgresStore.setCheckpointIf: expectedRevision must be a non-negative integer, got ${String(expectedRevision)}`)
    }
    const t = this.table('checkpoints')
    const json = toJsonb(cp) // same sanitizing as setCheckpoint (U+0000, lone surrogates)
    const result = expectedRevision === 0
      ? await this.query(
          `INSERT INTO ${t} (key, cp) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET cp = EXCLUDED.cp ` +
            `WHERE COALESCE((${t}.cp->>'revision')::bigint, 0) = 0`,
          [key, json],
        )
      : await this.query(`UPDATE ${t} SET cp = $2 WHERE key = $1 AND (cp->>'revision')::bigint = $3`, [key, json, expectedRevision])
    return ((result as { rowCount?: number | null }).rowCount ?? 0) === 1
  }
  async clearCheckpointIf(key: string, expectedRevision: number): Promise<boolean> {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new RangeError(`PostgresStore.clearCheckpointIf: expectedRevision must be a non-negative integer, got ${String(expectedRevision)}`)
    }
    const t = this.table('checkpoints')
    const result = await this.query(
      `DELETE FROM ${t} WHERE key = $1 AND COALESCE((cp->>'revision')::bigint, 0) = $2`,
      [key, expectedRevision],
    )
    if (((result as { rowCount?: number | null }).rowCount ?? 0) === 1) return true
    const { rows } = await this.query(`SELECT key FROM ${t} WHERE key = $1`, [key])
    return rows.length === 0 // absent counts as cleared
  }
  async listCheckpoints(options?: StoreListOptions): Promise<Array<[string, FlowCheckpoint]>> {
    const { rows } = await this.list<{ key: string; cp: unknown }>('key, cp', 'checkpoints', 'key', options)
    return rows.map((r) => [r.key, this.asJson<FlowCheckpoint>(r.cp)])
  }

  /* AI conversation history ---------------------------------------------------- */

  async getConversation(key: string): Promise<AIMessage[] | undefined> {
    const { rows } = await this.query<{ messages: unknown }>(
      `SELECT messages FROM ${this.table('conversations')} WHERE key = $1`,
      [key],
    )
    const row = rows[0]
    return row ? this.asJson<AIMessage[]>(row.messages) : undefined
  }
  async setConversation(key: string, messages: AIMessage[]): Promise<void> {
    await this.query(
      `INSERT INTO ${this.table('conversations')} (key, messages) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET messages = EXCLUDED.messages`,
      [key, toJsonb(messages)],
    )
  }
  async clearConversation(key: string): Promise<void> {
    await this.query(`DELETE FROM ${this.table('conversations')} WHERE key = $1`, [key])
  }
  async listConversations(options?: StoreListOptions): Promise<string[]> {
    const { rows } = await this.list<{ key: string }>('key', 'conversations', 'key', options)
    return rows.map((r) => r.key)
  }

  /** Every row of a table, or those whose key starts with `prefix`. */
  private list<R>(columns: string, table: Parameters<PostgresStore['table']>[0], key: string, { prefix = '' }: StoreListOptions = {}): Promise<{ rows: R[] }> {
    const all = `SELECT ${columns} FROM ${this.table(table)}`
    return prefix === '' ? this.query<R>(all) : this.query<R>(`${all} WHERE starts_with(${key}, $1)`, [prefix])
  }

  /* User data (ctx.user) — table {prefix}user_data, lazy expiry + purge ---- */

  async getUserData(userId: UserId, namespace: string, key: string): Promise<UserDataEntry | undefined> {
    return this.userData.get(userId, namespace, key, Date.now())
  }
  /** Upsert one entry; rejects with a `TypeError` when `value` is not JSON-serialisable. */
  async setUserData(entry: UserDataEntry): Promise<void> {
    await this.userData.set(entry)
  }
  async deleteUserData(userId: UserId, namespace?: string, key?: string): Promise<void> {
    await this.userData.delete(userId, namespace, key)
  }
  async listUserData(userId: UserId, namespace?: string): Promise<UserDataEntry[]> {
    return this.userData.list(userId, namespace, Date.now())
  }
  /** Delete every expired user-data row (all users) in batches of `purgeBatchSize`; resolves with the count. */
  async purgeExpiredUserData(now: number = Date.now()): Promise<number> {
    return this.userData.purge(now)
  }

  /* Durable scheduler ------------------------------------------------------------ */

  private scheduleStore?: PostgresScheduleStore

  /**
   * The durable scheduler's store on this store's pool and `tablePrefix` (table
   * `{prefix}schedules`, created by its own `start()`, which the scheduler calls):
   * `new Bot({ store, scheduler: { store: store.schedules() } })`. Always the same
   * instance. Its calls fail with the "not started" error until this store is started
   * (the bot starts its store before the scheduler).
   */
  schedules(): PostgresScheduleStore {
    return (this.scheduleStore ??= new PostgresScheduleStore({
      pool: { query: (text: string, values?: unknown[]) => this.query(text, values) as Promise<PostgresQueryResult> },
      tablePrefix: this.prefix || undefined,
    }))
  }

  /* Transport sessions ------------------------------------------------------------ */

  private sessionStore?: PostgresSessionStore

  /**
   * Where a transport keeps its login, on this store's pool and `tablePrefix` (tables
   * `{prefix}session_owners` and `{prefix}session_records`, created when the transport
   * starts): `new BaileysProvider({ sessionStore: store.sessions() })`. Always the same
   * instance. This store must be started first; the bot does it when it is the bot's store.
   */
  sessions(): PostgresSessionStore {
    return (this.sessionStore ??= new PostgresSessionStore({
      pool: { query: (text: string, values?: unknown[]) => this.query(text, values) as Promise<PostgresQueryResult> },
      tablePrefix: this.prefix || undefined,
    }))
  }

  /* Lifecycle ------------------------------------------------------------------- */

  /**
   * Creates the pool (only when none was injected) and the schema. Idempotent:
   * a second call while started is a no-op; `CREATE TABLE IF NOT EXISTS` makes
   * schema creation safe across replicas and restarts (replicas booting at the
   * same moment can race on the catalog — that error is retried).
   */
  async start(): Promise<void> {
    if (this.started) return
    return (this.starting ??= this.doStart().finally(() => { this.starting = undefined }))
  }

  private async doStart(): Promise<void> {
    if (!this.pool) this.pool = await (this.opening ??= this.createOwnPool().finally(() => { this.opening = undefined }))
    for (const stmt of this.schemaStatements()) await this.createSchemaObject(this.pool, stmt)
    this.started = true
    this.ready = true
  }

  private async createOwnPool(): Promise<PostgresPoolLike> {
    const pool = await createPgPool(this.connectionString)
    // pg emits 'error' on the pool when an IDLE client loses its connection
    // (server restart, failover, pg_terminate_backend, network drop). With no
    // listener that is an uncaught exception that crashed the bot; the pool
    // already discards the dead client and opens a new one on the next query,
    // so reporting it is all that is left to do. Guarded for test doubles.
    if (typeof pool.on === 'function') {
      pool.on('error', (err: Error) => this.logger?.error?.({ err }, 'PostgresStore idle client error (the pool reconnects on the next query)'))
    }
    return pool
  }

  /** Run one idempotent DDL statement, retrying a lost catalog race (see CATALOG_RACE_CODES). */
  private async createSchemaObject(pool: PostgresPoolLike, stmt: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await pool.query(stmt)
        return
      } catch (err) {
        if (attempt >= SCHEMA_ATTEMPTS || !isCatalogRace(err)) throw err
      }
    }
  }

  /**
   * Ends the pool ONLY when the store created it; injected pools are
   * caller-managed and left open, and the store keeps working on them (several
   * bots may share one store; stopping one must not break the others). After
   * stop() an own-pool store can be
   * started again (a fresh pool + idempotent schema pass). A `start()` still in
   * progress is awaited first, so the pool it is opening is ended too.
   */
  async stop(): Promise<void> {
    await this.starting?.catch(() => undefined)
    this.started = false
    if (this.injectedPool) return
    this.ready = false
    const pool = this.pool
    this.pool = undefined
    if (!pool) return
    try {
      await pool.end()
    } catch (err) {
      this.logger?.error?.({ err }, 'PostgresStore failed to end pool')
    }
  }
}
