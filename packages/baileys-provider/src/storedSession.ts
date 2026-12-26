/**
 * A Baileys auth state kept in a {@link SessionStore} (`BaileysProviderConfig.sessionStore`).
 *
 * Records: `creds` (the credentials) and `<type>:<id>` (one per Signal key), as JSON in
 * Baileys' own Buffer encoding. What Baileys needs from a store and how it is met:
 *
 * - Every `keys.set()` is one atomic `write()`, resolved once it is stored.
 * - Writes run one at a time and the credentials are read from memory when their turn
 *   comes, so an older copy never replaces a newer one. A credentials write that failed goes
 *   out with the next write.
 * - The session has one owner. Opening it claims it; a write refused by the store means
 *   another process claimed it since, and then this one must close its socket: two sockets on
 *   one login disconnect each other, and the loser's keys are already out of date.
 *
 * Nothing here logs a value or the id of a record (ids contain phone numbers).
 */

import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type SignalDataSet, type SignalDataTypeMap } from '@whiskeysockets/baileys'
import type { SessionStore } from '@botmesh/core/spi'
import type { BaileysAuthStateHandle } from './internal.js'

const CREDS = 'creds'
/** Records read per query while listing. */
const LIST_CHUNK = 200

type KeyType = keyof SignalDataTypeMap

/** This process no longer owns the session: another one opened it. */
export class SessionTakenOverError extends Error {
  constructor(session: string) {
    super(`BaileysProvider: the session "${session}" was opened by another process, so this one can no longer use it`)
    this.name = 'SessionTakenOverError'
  }
}

const encode = (value: unknown): string => JSON.stringify(value, BufferJSON.replacer)

function decode(session: string, what: string, raw: string): unknown {
  try {
    return JSON.parse(raw, BufferJSON.reviver)
  } catch {
    // Without the parser's message: it quotes the text, which is a secret.
    throw new Error(`BaileysProvider: the ${what} stored for the session "${session}" cannot be read (damaged, or written with encryption by another configuration). Nothing was deleted`)
  }
}

export class StoredSession {
  /** What the socket uses. Replaced by {@link wipe}; a socket built with an older one can no longer write. */
  auth: BaileysAuthStateHandle
  private owned = true
  private tail: Promise<unknown> = Promise.resolve()
  /** `creds` changes not stored yet: `changed` counts saveCreds() calls, `saved` the last one written. */
  private changed = 0
  private saved = 0

  private constructor(
    private readonly store: SessionStore,
    private readonly session: string,
    private readonly token: number,
    creds: AuthenticationCreds,
    /** Called once, when a write shows that another process owns the session. */
    private readonly onTakenOver: (session: StoredSession) => void,
  ) {
    this.auth = this.createAuth(creds)
  }

  /** Claim the session and load its credentials (new ones when it has none). */
  static async open(store: SessionStore, session: string, onTakenOver: (session: StoredSession) => void): Promise<StoredSession> {
    await store.start?.()
    const token = await store.claim(session)
    const raw = (await store.read(session, [CREDS])).get(CREDS)
    if (raw !== undefined) return new StoredSession(store, session, token, decode(session, 'credentials', raw) as AuthenticationCreds, onTakenOver)
    // Keys without credentials are left over from a login that never finished: useless to a new one.
    if (!(await store.clear(session, token))) throw new SessionTakenOverError(session)
    return new StoredSession(store, session, token, initAuthCreds(), onTakenOver)
  }

  /** Before reconnecting: whether the session is still ours. Stores credentials whose write had failed. */
  async stillOwned(): Promise<boolean> {
    try {
      await this.write(new Map(), this.auth)
      return true
    } catch (err) {
      if (err instanceof SessionTakenOverError) return false
      throw err
    }
  }

  /** Delete the session's records; the next socket starts with new credentials (a new QR). */
  async wipe(): Promise<void> {
    const previous = this.auth.state.creds
    this.auth = this.createAuth(initAuthCreds()) // from here on, the old socket's writes are refused
    this.saved = this.changed
    try {
      await this.enqueue(async () => { if (!(await this.store.clear(this.session, this.token))) this.lost() })
    } catch (err) {
      if (!(err instanceof SessionTakenOverError)) this.auth = this.createAuth(previous)
      throw err
    }
  }

  /** Wait until every write asked for so far is done, and try once more to store unsaved credentials. */
  async settle(): Promise<void> {
    let tail: unknown
    while (tail !== this.tail) {
      tail = this.tail
      await this.tail
    }
    if (this.owned && this.changed !== this.saved) await this.write(new Map(), this.auth)
  }

  private lost(): never {
    if (this.owned) {
      this.owned = false
      this.onTakenOver(this)
    }
    throw new SessionTakenOverError(this.session)
  }

  /** Run after everything queued before it, whether that worked or not. */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run)
    this.tail = result.catch(() => undefined)
    return result
  }

  private write(changes: Map<string, string | null>, auth: BaileysAuthStateHandle): Promise<void> {
    return this.enqueue(async () => {
      if (!this.owned) throw new SessionTakenOverError(this.session)
      if (auth !== this.auth) throw new Error('BaileysProvider: this login was deleted; its keys are not stored any more')
      const version = this.changed
      if (version !== this.saved) changes.set(CREDS, encode(auth.state.creds))
      if (!(await this.store.write(this.session, this.token, changes))) this.lost()
      this.saved = Math.max(this.saved, version)
    })
  }

  private createAuth(creds: AuthenticationCreds): BaileysAuthStateHandle {
    const read = async (type: KeyType, ids: string[]): Promise<Array<[id: string, value: unknown]>> => {
      const records = await this.store.read(this.session, ids.map((id) => `${type}:${id}`))
      const out: Array<[string, unknown]> = []
      for (const id of ids) {
        const raw = records.get(`${type}:${id}`)
        if (raw === undefined) continue
        const value = decode(this.session, `${type} record`, raw)
        out.push([id, type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>) : value])
      }
      return out
    }
    const idsOf = async (type: KeyType): Promise<string[]> => (await this.store.keys(this.session, `${type}:`)).map((key) => key.slice(type.length + 1))
    const auth = {
      state: {
        creds,
        keys: {
          get: async (type: KeyType, ids: string[]) => Object.fromEntries(await read(type, ids)),
          set: (data: SignalDataSet) => {
            const changes = new Map<string, string | null>()
            for (const [type, records] of Object.entries(data)) {
              for (const [id, value] of Object.entries(records ?? {})) changes.set(`${type}:${id}`, value ? encode(value) : null)
            }
            return changes.size === 0 ? Promise.resolve() : this.write(changes, auth)
          },
          clear: async () => {
            const keys = (await this.store.keys(this.session, '')).filter((key) => key !== CREDS)
            await this.write(new Map(keys.map((key) => [key, null])), auth)
          },
          list: async function* (type: KeyType) {
            const ids = await idsOf(type)
            for (let i = 0; i < ids.length; i += LIST_CHUNK) yield* await read(type, ids.slice(i, i + LIST_CHUNK))
          },
          listIds: async function* (type: KeyType) {
            yield* await idsOf(type)
          },
        },
      },
      saveCreds: () => {
        this.changed++
        return this.write(new Map(), auth)
      },
    } as BaileysAuthStateHandle
    return auth
  }
}
