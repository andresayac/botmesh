/**
 * SQLiteStore — persistent {@link IStore} backed by better-sqlite3 (WAL).
 *
 * @example
 * ```ts
 * import { Bot } from '@botmesh/core'
 * import { BaileysProvider } from '@botmesh/baileys'
 * import { SQLiteStore } from '@botmesh/sqlite-store'
 *
 * const bot = new Bot({
 *   provider: new BaileysProvider({ session: 'demo' }),
 *   store: new SQLiteStore({ file: './data/bot.db' }),
 * })
 * ```
 */

import { createRequire } from 'node:module'
import type BetterSqlite3 from 'better-sqlite3'
import type {
  AIMessage,
  LoggerLike,
  FlowCheckpoint,
  IStore,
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
import { SqliteUserData } from './userData.js'
import { SQLiteScheduleStore, rebindScheduleStore } from './schedules.js'
import { SQLiteDurability, rebindDurableKv } from './durability.js'
import { SQLiteSessionStore, rebindSessionStore } from './sessions.js'
import { openError } from './openError.js'
import { MIGRATIONS, SQLiteSchemaVersionError, assertSupportedVersion, runMigrations } from './schema.js'

/** `':memory:'` and `''` (anonymous temporary database) only exist while their connection is open. */
function isInMemory(file: string): boolean {
  return file === ':memory:' || file === ''
}

export interface SQLiteStoreOptions {
  /**
   * Path to the SQLite database file. Default: './bot.db'. `':memory:'` (or `''`, an
   * anonymous temporary database) lives only in this process: `stop()` keeps it open,
   * since closing it would discard its data.
   */
  file?: string
  /** Enable WAL mode for better concurrent read performance. Default: true */
  wal?: boolean
  /**
   * Max messages retained per chat. When set, `saveMessage` prunes the oldest
   * rows (by timestamp) beyond the cap. Default: undefined = unbounded (a
   * persistent DB is often the full archive; opt in to bound growth). Must be a
   * non-negative integer, else the constructor throws a `RangeError`.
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
   * How long a statement waits for another connection's lock before failing with
   * `SQLITE_BUSY`, in ms (`PRAGMA busy_timeout`). Default 5000. Must be a
   * non-negative integer, else the constructor throws a `RangeError`.
   */
  busyTimeoutMs?: number
  /**
   * Logger for close failures and schema migrations. Any {@link LoggerLike}
   * (pino, the bot's logger) fits; every method is optional.
   */
  logger?: Partial<LoggerLike>
}

/** Bounds of the keys that start with a prefix: SQLite compares text by its UTF-8 bytes. */
function prefixRange({ prefix = '' }: StoreListOptions = {}): [from: string, before: string] {
  return [prefix, `${prefix}\u{10FFFF}`]
}

/**
 * Window size for `getMessagesByChat`, with MemoryStore's semantics for any
 * number: non-positive/NaN gives nothing (`0`), a fraction rounds up, Infinity
 * means everything (`-1`, SQLite's "no limit"), and a huge finite limit is
 * clamped to `Number.MAX_SAFE_INTEGER` (better-sqlite3 binds anything larger as
 * a REAL, which LIMIT rejects). Passed through raw, SQLite read
 * a negative LIMIT as "all" and rejected a fraction.
 */
function windowLimit(limit: number): number {
  if (!(limit > 0)) return 0
  return Number.isFinite(limit) ? Math.min(Math.ceil(limit), Number.MAX_SAFE_INTEGER) : -1
}

/** Prepared statements, compiled once per store instead of on every call. */
interface Statements {
  saveMessage: BetterSqlite3.Statement
  trimChat: BetterSqlite3.Statement
  getMessage: BetterSqlite3.Statement
  messagesByChat: BetterSqlite3.Statement
  deleteMessage: BetterSqlite3.Statement
  deleteChatMessages: BetterSqlite3.Statement
  getChat: BetterSqlite3.Statement
  putChat: BetterSqlite3.Statement
  listChats: BetterSqlite3.Statement
  deleteChat: BetterSqlite3.Statement
  getContact: BetterSqlite3.Statement
  putContact: BetterSqlite3.Statement
  listContacts: BetterSqlite3.Statement
  deleteContact: BetterSqlite3.Statement
  getCursor: BetterSqlite3.Statement
  setCursor: BetterSqlite3.Statement
  getCheckpoint: BetterSqlite3.Statement
  setCheckpoint: BetterSqlite3.Statement
  clearCheckpoint: BetterSqlite3.Statement
  listCheckpoints: BetterSqlite3.Statement
  /** Compare-and-set: insert, or replace a row whose JSON has no revision (= 0). */
  casInsertCheckpoint: BetterSqlite3.Statement
  /** Compare-and-set: replace a row whose JSON revision equals the expected one. */
  casReplaceCheckpoint: BetterSqlite3.Statement
  casClearCheckpoint: BetterSqlite3.Statement
  getConversation: BetterSqlite3.Statement
  setConversation: BetterSqlite3.Statement
  clearConversation: BetterSqlite3.Statement
  listConversations: BetterSqlite3.Statement
  messagesBySender: BetterSqlite3.Statement
}

export class SQLiteStore implements IStore {
  private db!: BetterSqlite3.Database
  private readonly maxMessagesPerChat?: number
  private readonly logger?: Partial<LoggerLike>
  private readonly busyTimeoutMs: number
  private readonly file: string
  private readonly wal: boolean
  private readonly purgeBatchSize?: number
  private readonly DatabaseCtor: typeof BetterSqlite3
  private userData!: SqliteUserData
  private stmts!: Statements
  private deleteChatTx!: (chatId: string) => void
  private saveMessageTx!: (msg: StoredMessage) => void
  private mergeChatTx!: (chat: StoredChat) => void
  private mergeContactTx!: (contact: StoredContact) => void

  constructor(opts: SQLiteStoreOptions = {}) {
    if (opts.maxMessagesPerChat != null && !(Number.isInteger(opts.maxMessagesPerChat) && opts.maxMessagesPerChat >= 0)) {
      throw new RangeError(`SQLiteStore: maxMessagesPerChat must be a non-negative integer, got ${opts.maxMessagesPerChat}`)
    }
    if (opts.purgeBatchSize != null && !(Number.isInteger(opts.purgeBatchSize) && opts.purgeBatchSize > 0)) {
      throw new RangeError(`SQLiteStore: purgeBatchSize must be a positive integer, got ${opts.purgeBatchSize}`)
    }
    if (opts.busyTimeoutMs != null && !(Number.isInteger(opts.busyTimeoutMs) && opts.busyTimeoutMs >= 0)) {
      throw new RangeError(`SQLiteStore: busyTimeoutMs must be a non-negative integer, got ${opts.busyTimeoutMs}`)
    }
    this.busyTimeoutMs = opts.busyTimeoutMs ?? 5000
    this.logger = opts.logger
    this.maxMessagesPerChat = opts.maxMessagesPerChat
    try {
      this.DatabaseCtor = createRequire(import.meta.url)('better-sqlite3') as typeof BetterSqlite3
    } catch {
      throw new Error(
        "SQLiteStore requires the peer dependency 'better-sqlite3'. Install it: pnpm add better-sqlite3 (or npm i better-sqlite3)",
      )
    }
    this.file = opts.file ?? './bot.db'
    this.wal = opts.wal !== false
    this.purgeBatchSize = opts.purgeBatchSize
    this.open()
  }

  /**
   * Open the database file and (re)build everything bound to the connection: schema,
   * prepared statements, transactions and the user-data table. Runs in the
   * constructor and again from `start()` after a `stop()` closed the connection.
   */
  private open(): void {
    let db: BetterSqlite3.Database | undefined
    try {
      db = new this.DatabaseCtor(this.file)
      // Connection-only pragmas first; refuse a newer file before `journal_mode = WAL`,
      // which is persistent (rewrites the header, creates -wal/-shm).
      db.pragma(`busy_timeout = ${this.busyTimeoutMs}`)
      db.pragma('synchronous = NORMAL')
      assertSupportedVersion(db, MIGRATIONS, this.file)
      if (this.wal) db.pragma('journal_mode = WAL')
      this.db = db
      const { from, to } = runMigrations(db, MIGRATIONS, this.file)
      if (from !== to && from !== 0) this.logger?.info?.({ from, to }, 'SQLiteStore: schema migrated')
    } catch (err) {
      // e.g. SQLITE_NOTADB surfaces on the first statement: release the handle (Windows
      // keeps the file locked otherwise) and name the file in the error.
      try { db?.close() } catch { /* already unusable */ }
      if (err instanceof SQLiteSchemaVersionError) throw err
      throw openError(err, this.file)
    }
    this.userData = new SqliteUserData(this.db, this.purgeBatchSize)
    const stmts = (this.stmts = this.prepare())
    // Write under the escaped key and drop the legacy-key copy an older version
    // may have written (else the message would be listed twice), atomically.
    this.saveMessageTx = this.db.transaction((msg: StoredMessage) => {
      const key = messageKey(msg.ref)
      stmts.saveMessage.run(
        key,
        msg.chatId,
        msg.senderId ?? null,
        msg.timestamp,
        msg.type,
        msg.body ?? null,
        msg.fromMe ? 1 : 0,
        JSON.stringify(msg),
      )
      const legacy = legacyMessageKey(msg.ref)
      if (legacy !== key) stmts.deleteMessage.run(legacy, msg.chatId, msg.ref.id, msg.ref.chatId)
    })
    this.deleteChatTx = this.db.transaction((id: string) => {
      stmts.deleteChatMessages.run(id)
      stmts.deleteChat.run(id)
    })
    // Read-merge-write inside ONE synchronous IMMEDIATE transaction: nothing can
    // interleave in-process (no await between the read and the write) and the
    // write lock is taken up front, so another process sharing the file cannot
    // either. The former `await getChat()` + INSERT let two concurrent partial
    // upserts of one chat drop each other's fields.
    const merge = (get: BetterSqlite3.Statement, put: BetterSqlite3.Statement) => (record: { id: string }): void => {
      const row = get.get(record.id) as { json: string } | undefined
      const existing = row ? (JSON.parse(row.json) as object) : undefined
      put.run(record.id, JSON.stringify({ ...existing, ...record }))
    }
    const mergeChat = this.db.transaction(merge(stmts.getChat, stmts.putChat))
    const mergeContact = this.db.transaction(merge(stmts.getContact, stmts.putContact))
    this.mergeChatTx = (chat) => mergeChat.immediate(chat)
    this.mergeContactTx = (contact) => mergeContact.immediate(contact)
  }

  private prepare(): Statements {
    const db = this.db
    return {
      saveMessage: db.prepare(
        'INSERT OR REPLACE INTO messages (id, chat_id, sender_id, timestamp, type, body, from_me, msg_json) VALUES (?,?,?,?,?,?,?,?)',
      ),
      trimChat: db.prepare(
        'DELETE FROM messages WHERE chat_id = ? AND id NOT IN ' +
          '(SELECT id FROM messages WHERE chat_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?)',
      ),
      // `chat_id` is checked too: a legacy (unescaped) key alone may belong to another chat.
      getMessage: db.prepare('SELECT msg_json FROM messages WHERE id = ? AND chat_id = ?'),
      // Timestamp ties break by id — the order trimChat keeps — so the window is deterministic.
      messagesByChat: db.prepare('SELECT msg_json FROM messages WHERE chat_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?'),
      // Only the row that holds THIS message: a legacy key can be another
      // message's escaped key (legacy 'c:%3A' of ('c', '%3A') is the key of ('c', ':')).
      deleteMessage: db.prepare(
        "DELETE FROM messages WHERE id = ? AND chat_id = ? AND json_extract(msg_json, '$.ref.id') = ? " +
          "AND json_extract(msg_json, '$.ref.chatId') = ?",
      ),
      deleteChatMessages: db.prepare('DELETE FROM messages WHERE chat_id = ?'),
      getChat: db.prepare('SELECT chat_json AS json FROM chats WHERE id = ?'),
      putChat: db.prepare('INSERT OR REPLACE INTO chats (id, chat_json) VALUES (?, ?)'),
      listChats: db.prepare('SELECT chat_json FROM chats WHERE id >= ? AND id < ?'),
      deleteChat: db.prepare('DELETE FROM chats WHERE id = ?'),
      getContact: db.prepare('SELECT contact_json AS json FROM contacts WHERE id = ?'),
      putContact: db.prepare('INSERT OR REPLACE INTO contacts (id, contact_json) VALUES (?, ?)'),
      listContacts: db.prepare('SELECT contact_json FROM contacts WHERE id >= ? AND id < ?'),
      deleteContact: db.prepare('DELETE FROM contacts WHERE id = ?'),
      getCursor: db.prepare('SELECT value FROM cursors WHERE key = ?'),
      setCursor: db.prepare('INSERT OR REPLACE INTO cursors (key, value) VALUES (?, ?)'),
      getCheckpoint: db.prepare('SELECT checkpoint_json FROM checkpoints WHERE key = ?'),
      setCheckpoint: db.prepare('INSERT OR REPLACE INTO checkpoints (key, checkpoint_json) VALUES (?, ?)'),
      clearCheckpoint: db.prepare('DELETE FROM checkpoints WHERE key = ?'),
      listCheckpoints: db.prepare('SELECT key, checkpoint_json FROM checkpoints WHERE key >= ? AND key < ?'),
      // One statement each (the conditional UPDATE/DELETE is atomic in SQLite), so two
      // processes sharing the file see exactly one winner.
      casInsertCheckpoint: db.prepare(
        'INSERT INTO checkpoints (key, checkpoint_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET checkpoint_json = excluded.checkpoint_json ' +
          "WHERE COALESCE(json_extract(checkpoints.checkpoint_json, '$.revision'), 0) = 0",
      ),
      casReplaceCheckpoint: db.prepare(
        "UPDATE checkpoints SET checkpoint_json = ? WHERE key = ? AND json_extract(checkpoint_json, '$.revision') = ?",
      ),
      casClearCheckpoint: db.prepare(
        "DELETE FROM checkpoints WHERE key = ? AND COALESCE(json_extract(checkpoint_json, '$.revision'), 0) = ?",
      ),
      getConversation: db.prepare('SELECT messages_json FROM conversations WHERE key = ?'),
      setConversation: db.prepare('INSERT OR REPLACE INTO conversations (key, messages_json) VALUES (?, ?)'),
      clearConversation: db.prepare('DELETE FROM conversations WHERE key = ?'),
      listConversations: db.prepare('SELECT key FROM conversations WHERE key >= ? AND key < ?'),
      messagesBySender: db.prepare('SELECT msg_json FROM messages WHERE sender_id = ?'),
    }
  }

  /* Messages -------------------------------------------------------------- */

  /**
   * Upsert keyed by `messageKey(ref)`. A message without `ref.id` or `chatId`
   * is ignored, like MemoryStore: providers send `''` when they have no stable
   * id, and keying those rows would make them overwrite each other. A copy of
   * the same message under the legacy key (`legacyMessageKey`) is removed.
   */
  async saveMessage(msg: StoredMessage): Promise<void> {
    if (!msg.ref?.id || !msg.chatId) return
    assertWellFormed('message id', msg.ref.id)
    assertWellFormed('chat id', msg.chatId)
    if (msg.ref.chatId) assertWellFormed('chat id', msg.ref.chatId)
    this.saveMessageTx(msg)
    this.trimChat(msg.chatId)
  }

  /** Prune the oldest messages of a chat beyond `maxMessagesPerChat` (no-op when unset). */
  private trimChat(chatId: string): void {
    if (this.maxMessagesPerChat == null) return
    this.stmts.trimChat.run(chatId, chatId, this.maxMessagesPerChat)
  }

  async getMessage(ref: MessageRef): Promise<StoredMessage | undefined> {
    if (!ref.id || !ref.chatId) return undefined
    // An ill-formed id can never have been stored (saveMessage rejects it).
    if (!isWellFormed(ref.id) || !isWellFormed(ref.chatId)) return undefined
    const key = messageKey(ref)
    const found = this.messageRow(key, ref)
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
  private messageRow(key: string, ref: MessageRef): StoredMessage | undefined {
    const row = this.stmts.getMessage.get(key, ref.chatId) as { msg_json: string } | undefined
    if (!row) return undefined
    const msg = JSON.parse(row.msg_json) as StoredMessage
    return msg.ref?.id === ref.id && msg.ref?.chatId === ref.chatId ? msg : undefined
  }

  async getMessagesByChat(chatId: string, limit = 50): Promise<StoredMessage[]> {
    const n = windowLimit(limit)
    if (n === 0) return []
    const rows = this.stmts.messagesByChat.all(chatId, n) as Array<{ msg_json: string }>
    return rows.map((r) => JSON.parse(r.msg_json) as StoredMessage).reverse()
  }

  async getMessagesBySender(senderId: UserId): Promise<StoredMessage[]> {
    return (this.stmts.messagesBySender.all(senderId) as Array<{ msg_json: string }>).map((r) => JSON.parse(r.msg_json) as StoredMessage)
  }

  async deleteMessage(ref: MessageRef): Promise<void> {
    const key = messageKey(ref)
    this.stmts.deleteMessage.run(key, ref.chatId, ref.id, ref.chatId)
    const legacy = legacyMessageKey(ref)
    if (legacy !== key) this.stmts.deleteMessage.run(legacy, ref.chatId, ref.id, ref.chatId)
  }

  /* Chats ----------------------------------------------------------------- */

  /**
   * Shallow-merge over any existing record (`{ ...existing, ...chat }`; an own
   * `undefined` field unsets it) in one transaction, so concurrent partial
   * upserts never drop each other's fields.
   */
  async upsertChat(chat: StoredChat): Promise<void> {
    this.mergeChatTx(chat)
  }
  async getChat(chatId: string): Promise<StoredChat | undefined> {
    const row = this.stmts.getChat.get(chatId) as { json: string } | undefined
    return row ? (JSON.parse(row.json) as StoredChat) : undefined
  }
  async listChats(options?: StoreListOptions): Promise<StoredChat[]> {
    return (this.stmts.listChats.all(...prefixRange(options)) as Array<{ chat_json: string }>).map((r) => JSON.parse(r.chat_json) as StoredChat)
  }
  /** Removes the chat record AND purges its message log in one transaction (consistent with MemoryStore). */
  async deleteChat(chatId: string): Promise<void> {
    this.deleteChatTx(chatId)
  }

  /* Contacts -------------------------------------------------------------- */

  /** Shallow-merge upsert, atomic like {@link upsertChat}. */
  async upsertContact(contact: StoredContact): Promise<void> {
    this.mergeContactTx(contact)
  }
  async getContact(userId: string): Promise<StoredContact | undefined> {
    const row = this.stmts.getContact.get(userId) as { json: string } | undefined
    return row ? (JSON.parse(row.json) as StoredContact) : undefined
  }
  async listContacts(options?: StoreListOptions): Promise<StoredContact[]> {
    return (this.stmts.listContacts.all(...prefixRange(options)) as Array<{ contact_json: string }>).map((r) => JSON.parse(r.contact_json) as StoredContact)
  }

  async deleteContact(userId: string): Promise<void> {
    this.stmts.deleteContact.run(userId)
  }

  /* Delivery cursor ------------------------------------------------------- */

  async getCursor(key: string): Promise<string | undefined> {
    if (!isWellFormed(key)) return undefined
    const row = this.stmts.getCursor.get(key) as { value: string } | undefined
    return row?.value
  }
  async setCursor(key: string, value: string): Promise<void> {
    assertWellFormed('cursor key', key)
    assertWellFormed('cursor value', value)
    this.stmts.setCursor.run(key, value)
  }

  /* Flow checkpoints ------------------------------------------------------ */

  async getCheckpoint(key: string): Promise<FlowCheckpoint | undefined> {
    const row = this.stmts.getCheckpoint.get(key) as { checkpoint_json: string } | undefined
    return row ? (JSON.parse(row.checkpoint_json) as FlowCheckpoint) : undefined
  }
  async setCheckpoint(key: string, cp: FlowCheckpoint): Promise<void> {
    this.stmts.setCheckpoint.run(key, JSON.stringify(cp))
  }
  async clearCheckpoint(key: string): Promise<void> {
    this.stmts.clearCheckpoint.run(key)
  }
  /** Compare-and-set write (see `IStore.setCheckpointIf`): one conditional statement, `changes` tells the outcome. */
  async setCheckpointIf(key: string, cp: FlowCheckpoint, expectedRevision: number): Promise<boolean> {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new RangeError(`SQLiteStore.setCheckpointIf: expectedRevision must be a non-negative integer, got ${String(expectedRevision)}`)
    }
    const json = JSON.stringify(cp)
    const result = expectedRevision === 0
      ? this.stmts.casInsertCheckpoint.run(key, json)
      : this.stmts.casReplaceCheckpoint.run(json, key, expectedRevision)
    return result.changes === 1
  }
  async clearCheckpointIf(key: string, expectedRevision: number): Promise<boolean> {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new RangeError(`SQLiteStore.clearCheckpointIf: expectedRevision must be a non-negative integer, got ${String(expectedRevision)}`)
    }
    if (this.stmts.casClearCheckpoint.run(key, expectedRevision).changes === 1) return true
    return this.stmts.getCheckpoint.get(key) === undefined // absent counts as cleared
  }
  async listCheckpoints(options?: StoreListOptions): Promise<Array<[string, FlowCheckpoint]>> {
    const rows = this.stmts.listCheckpoints.all(...prefixRange(options)) as Array<{ key: string; checkpoint_json: string }>
    return rows.map((r) => [r.key, JSON.parse(r.checkpoint_json) as FlowCheckpoint])
  }

  /* AI conversation history ----------------------------------------------- */

  async getConversation(key: string): Promise<AIMessage[] | undefined> {
    const row = this.stmts.getConversation.get(key) as { messages_json: string } | undefined
    return row ? (JSON.parse(row.messages_json) as AIMessage[]) : undefined
  }
  async setConversation(key: string, messages: AIMessage[]): Promise<void> {
    this.stmts.setConversation.run(key, JSON.stringify(messages))
  }
  async clearConversation(key: string): Promise<void> {
    this.stmts.clearConversation.run(key)
  }
  async listConversations(options?: StoreListOptions): Promise<string[]> {
    return (this.stmts.listConversations.all(...prefixRange(options)) as Array<{ key: string }>).map((r) => r.key)
  }

  /* User data (ctx.user) — table `user_data`, lazy expiry + indexed purge -- */

  async getUserData(userId: UserId, namespace: string, key: string): Promise<UserDataEntry | undefined> {
    return this.userData.get(userId, namespace, key, Date.now())
  }
  /** Upsert one entry; rejects with a `TypeError` when `value` is not JSON-serialisable. */
  async setUserData(entry: UserDataEntry): Promise<void> {
    this.userData.set(entry)
  }
  async deleteUserData(userId: UserId, namespace?: string, key?: string): Promise<void> {
    this.userData.delete(userId, namespace, key)
  }
  async listUserData(userId: UserId, namespace?: string): Promise<UserDataEntry[]> {
    return this.userData.list(userId, namespace, Date.now())
  }
  /**
   * Delete every expired user-data row (all users) in batches of
   * `purgeBatchSize`, yielding to the event loop between batches; resolves
   * with the count.
   */
  async purgeExpiredUserData(now: number = Date.now()): Promise<number> {
    return this.userData.purge(now)
  }

  /* Lifecycle ------------------------------------------------------------- */

  private scheduleStore?: SQLiteScheduleStore

  /**
   * The durable scheduler's store on this database (table `schedules`), sharing this
   * store's connection: `new Bot({ store, scheduler: { store: store.schedules() } })`.
   * Always the same instance.
   */
  schedules(): SQLiteScheduleStore {
    this.ensureOpen()
    return (this.scheduleStore ??= new SQLiteScheduleStore(this.db))
  }

  private sessionStore?: SQLiteSessionStore

  /**
   * Where a transport keeps its login, on this database (tables `session_owners` and
   * `session_records`), sharing this store's connection:
   * `new BaileysProvider({ sessionStore: store.sessions() })`. Always the same instance.
   */
  sessions(): SQLiteSessionStore {
    this.ensureOpen()
    return (this.sessionStore ??= new SQLiteSessionStore(this.db))
  }

  private durabilityBackend?: SQLiteDurability

  /**
   * The durability backend on this database (table `durable`), sharing this store's
   * connection: `new Bot({ store, durability: { backend: store.durability() } })`. Its
   * `kv` is a `DurableKv` the product packages (`@botmesh/inbox`…) can persist to as well.
   * Always the same instance.
   */
  durability(): SQLiteDurability {
    this.ensureOpen()
    return (this.durabilityBackend ??= new SQLiteDurability(this.db))
  }

  /**
   * Reopens the database when a previous `stop()` closed it (the Bot calls `stop()`
   * on `bot.stop()` and when a start fails, then `start()` on the next `bot.start()`),
   * re-pointing the `schedules()`, `durability()` and `sessions()` backends at the new connection.
   * A no-op while open.
   */
  async start(): Promise<void> {
    this.ensureOpen()
  }

  /**
   * Reopen a database closed by `stop()` and re-point the backends handed out
   * (`schedules()`, `durability()`, `sessions()`) at the new connection. Also run when one of those
   * accessors is called on a stopped store, so it never binds to a closed connection.
   */
  private ensureOpen(): void {
    if (this.db.open) return
    this.open()
    if (this.scheduleStore) rebindScheduleStore(this.scheduleStore, this.db)
    if (this.durabilityBackend) rebindDurableKv(this.durabilityBackend.kv, this.db)
    if (this.sessionStore) rebindSessionStore(this.sessionStore, this.db)
  }

  /**
   * Closes the database (idempotent; `start()` reopens it). A close failure goes to
   * `logger.error`. An in-memory database (`':memory:'` or `''`) stays open: closing it
   * would discard every chat, checkpoint and schedule, and the next `start()` would
   * silently begin from an empty database.
   */
  async stop(): Promise<void> {
    if (!this.db.open || isInMemory(this.file)) return
    try { this.db.close() } catch (err) { this.logger?.error?.({ err }, 'SQLiteStore failed to close') }
  }
}

/** Whether `value` is well-formed UTF-16 (no lone surrogate). */
function isWellFormed(value: string): boolean {
  // With the u flag a well-formed pair is one astral code point: only a LONE surrogate is Cs.
  return !/\p{Cs}/u.test(value)
}

/**
 * SQLite stores TEXT as UTF-8, where a lone surrogate becomes U+FFFD: two different ids
 * would then share one row. Such a key (or cursor value) is rejected instead.
 */
function assertWellFormed(field: string, value: string): void {
  if (typeof value === 'string' && !isWellFormed(value)) {
    throw new TypeError(`SQLiteStore: the ${field} contains a lone UTF-16 surrogate; SQLite would store it as U+FFFD and it could collide with another one`)
  }
}
