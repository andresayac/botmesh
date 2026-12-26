/**
 * `sessionStore`: the session kept in a database. The store is the in-memory reference (two
 * providers sharing it behave like two processes sharing a database); the socket is fake, but
 * the key cache, the transactions and the folder format are Baileys' own.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Boom } from '@hapi/boom'
import type { InboundEvent } from '@botmesh/core'
import { MemorySessionStore } from '@botmesh/core/testing'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'

const sockets: Sock[] = []
interface Sock {
  end: ReturnType<typeof vi.fn>
  logout: ReturnType<typeof vi.fn>
  config: { auth: { creds: Record<string, unknown>; keys: Keys } }
  handler?: (events: Record<string, unknown>) => Promise<void>
}
interface Keys {
  get(type: string, ids: string[]): Promise<Record<string, unknown>>
  set(data: Record<string, Record<string, unknown>>): Promise<void>
  listIds(type: string): AsyncIterable<string>
  clear(): Promise<void>
}

vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@whiskeysockets/baileys')>()
  const { fakeMakeWASocket } = await import('./support/harness.js')
  return {
    ...actual,
    default: (config: Record<string, unknown>) => {
      const sock = Object.assign(fakeMakeWASocket(config), { logout: vi.fn(async () => {}) })
      sockets.push(sock as unknown as Sock)
      return sock
    },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
  }
})

const { addTransactionCapability, proto, useMultiFileAuthState } = await import('@whiskeysockets/baileys')
const { BaileysProvider, encryptSessionStore, importSession } = await import('../src/index.js')

type Provider = InstanceType<typeof BaileysProvider>
const providers: Provider[] = []
const dirs: string[] = []
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

function make(store: MemorySessionStore, extra: Record<string, unknown> = {}) {
  const provider = new BaileysProvider({ session: 'bot', sessionStore: store, qr: { terminal: false }, rateLimit: { enabled: false }, reconnect: { baseMs: 1 }, logger, ...extra })
  providers.push(provider)
  const closed: Array<{ reason?: string; message?: string }> = []
  provider.onEvent((e: InboundEvent) => {
    if (e.kind === 'connection' && e.update.state === 'closed') closed.push({ reason: e.update.reason, message: e.update.detail?.message })
  })
  return { provider, closed }
}
const last = () => sockets.at(-1)!
const close = (sock: Sock, statusCode: number) =>
  sock.handler!({ 'connection.update': { connection: 'close', lastDisconnect: { error: new Boom('closed', { statusCode }) } } })
/** What Baileys does with new credentials: change the shared object, then emit creds.update. */
async function saveCreds(sock: Sock, update: Record<string, unknown>) {
  Object.assign(sock.config.auth.creds, update)
  await sock.handler!({ 'creds.update': update })
}
const stored = async (store: MemorySessionStore, key: string) => (await store.read('bot', [key])).get(key)
const storedCreds = async (store: MemorySessionStore) => JSON.parse((await stored(store, 'creds')) ?? 'null') as Record<string, unknown> | null
const ME = { id: '573000000000:12@s.whatsapp.net', name: 'bot' }

afterEach(async () => {
  await Promise.all(providers.splice(0).map((p) => p.stop()))
  sockets.length = 0
  vi.restoreAllMocks()
  for (const fn of Object.values(logger)) fn.mockClear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('sessionStore: loading and saving', () => {
  it('starts a new login, stores it, and the next process finds it', async () => {
    const store = new MemorySessionStore()
    const { provider } = make(store)
    await provider.start()
    const { creds, keys } = last().config.auth
    await saveCreds(last(), { me: ME, registered: true })
    await keys.set({ session: { '57300.0': new Uint8Array([1, 2, 3]) }, 'pre-key': { 1: { public: Buffer.from('pub'), private: Buffer.from('priv') } }, 'lid-mapping': { '573': '900' } })
    await provider.stop()

    const next = make(store).provider
    await next.start()
    const loaded = last().config.auth
    expect(loaded.creds).toEqual(creds)
    expect(Buffer.isBuffer((loaded.creds.noiseKey as { private: unknown }).private)).toBe(true)
    expect(await loaded.keys.get('session', ['57300.0', 'none'])).toEqual({ '57300.0': Buffer.from([1, 2, 3]) })
    expect(await loaded.keys.get('pre-key', ['1'])).toEqual({ 1: { public: Buffer.from('pub'), private: Buffer.from('priv') } })
    expect(await loaded.keys.get('lid-mapping', ['573'])).toEqual({ 573: '900' })
    expect(next.selfId).toBe('573000000000@s.whatsapp.net')
    expect(existsSync(next.sessionDir)).toBe(false)
  })

  it('restores app state keys as protobuf messages, deletes with null, and lists one type only', async () => {
    const store = new MemorySessionStore()
    await make(store).provider.start()
    await saveCreds(last(), { me: ME })
    const { keys } = last().config.auth
    const key = proto.Message.AppStateSyncKeyData.fromObject({ keyData: Buffer.from('k'), timestamp: 5 })
    await keys.set({ 'app-state-sync-key': { 'a/b+c=': key }, 'sender-key': { 'g::u': new Uint8Array([1]), x: new Uint8Array([2]) }, 'sender-key-memory': { g: { u: true } } })
    await make(store).provider.start()
    const again = last().config.auth.keys
    const loaded = (await again.get('app-state-sync-key', ['a/b+c=']))['a/b+c=']
    expect(loaded).toBeInstanceOf(proto.Message.AppStateSyncKeyData)
    expect(Buffer.from((loaded as { keyData: Uint8Array }).keyData).toString()).toBe('k')
    await again.set({ 'sender-key': { x: null } })
    const ids: string[] = []
    for await (const id of again.listIds('sender-key')) ids.push(id)
    expect(ids).toEqual(['g::u'])
  })

  it('a Baileys transaction reaches the store as one write', async () => {
    const store = new MemorySessionStore()
    await make(store).provider.start()
    const keys = addTransactionCapability(last().config.auth.keys as never, { ...logger, trace: vi.fn(), child: () => logger, level: 'silent' } as never, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
    const write = vi.spyOn(store, 'write')
    await keys.transaction(async () => {
      await keys.set({ session: { a: new Uint8Array([1]) } })
      await keys.set({ 'identity-key': { a: new Uint8Array([2]) }, 'sender-key': { b: new Uint8Array([3]) } })
    }, 'k')
    expect(write).toHaveBeenCalledTimes(1)
    expect([...write.mock.calls[0]![2].keys()].sort()).toEqual(['identity-key:a', 'sender-key:b', 'session:a'])
  })

  it('never stores older credentials over newer ones, however slow a write is', async () => {
    const store = new MemorySessionStore()
    await make(store).provider.start()
    const write = store.write.bind(store)
    let slow = true
    vi.spyOn(store, 'write').mockImplementation(async (...args) => {
      if (slow) { slow = false; await new Promise((resolve) => setTimeout(resolve, 20)) }
      return write(...args)
    })
    await Promise.all([1, 2, 3].map((n) => saveCreds(last(), { nextPreKeyId: n })))
    expect((await storedCreds(store))!.nextPreKeyId).toBe(3)
  })

  it('credentials whose write failed go out with the next write, and again on stop()', async () => {
    const store = new MemorySessionStore()
    const { provider } = make(store)
    await provider.start()
    const write = vi.spyOn(store, 'write')
    write.mockRejectedValueOnce(new Error('database down'))
    await saveCreds(last(), { nextPreKeyId: 7 })
    expect(await storedCreds(store)).toBeNull()
    await last().config.auth.keys.set({ session: { a: new Uint8Array([1]) } })
    expect((await storedCreds(store))!.nextPreKeyId).toBe(7)
    write.mockRejectedValueOnce(new Error('database down'))
    await saveCreds(last(), { nextPreKeyId: 8 })
    await provider.stop()
    expect((await storedCreds(store))!.nextPreKeyId).toBe(8)
  })

  it('stop() waits for writes in progress', async () => {
    const store = new MemorySessionStore()
    const { provider } = make(store)
    await provider.start()
    const write = store.write.bind(store)
    vi.spyOn(store, 'write').mockImplementation(async (...args) => { await new Promise((resolve) => setTimeout(resolve, 30)); return write(...args) })
    void last().config.auth.keys.set({ session: { a: new Uint8Array([1]) } })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await provider.stop()
    expect(await stored(store, 'session:a')).toBeDefined()
  })

  it('damaged credentials stop the start with a clear error, delete nothing and are not quoted', async () => {
    const store = new MemorySessionStore()
    await store.write('bot', await store.claim('bot'), new Map([['creds', '{"noiseKey":"SECRET']]))
    const err = await make(store).provider.start().then(() => undefined, (e: Error) => e)
    expect(err!.message).toMatch(/cannot be read.*Nothing was deleted/)
    expect(String(err!.stack)).not.toContain('SECRET')
    expect(await stored(store, 'creds')).toContain('SECRET')
  })

  it('discards keys left by a login that never finished', async () => {
    const store = new MemorySessionStore()
    await store.write('bot', await store.claim('bot'), new Map([['session:old', '1']]))
    await make(store).provider.start()
    expect(await store.keys('bot', '')).toEqual([])
  })

  it('checks its options', () => {
    expect(() => new BaileysProvider({ sessionStore: {} as never })).toThrow(/session store/)
    expect(() => new BaileysProvider({ sessionStore: new MemorySessionStore(), sessionsDir: './sessions' })).toThrow(/either sessionsDir or sessionStore/)
    expect(() => new BaileysProvider({ sessionStore: new MemorySessionStore(), session: '../x' })).toThrow(/Invalid Baileys session id/)
  })
})

describe('sessionStore: one process per session', () => {
  it('the process that starts last keeps the session; the other closes and does not come back', async () => {
    const store = new MemorySessionStore()
    const a = make(store)
    await a.provider.start()
    const old = last()
    await saveCreds(old, { me: ME, nextPreKeyId: 1 })
    const b = make(store)
    await b.provider.start()
    await saveCreds(old, { nextPreKeyId: 99 })
    expect(a.closed).toEqual([{ reason: 'sessionTakenOver', message: 'the session was opened by another process' }])
    expect(a.provider.socket).toBeNull()
    expect(old.end).toHaveBeenCalledTimes(1)
    await expect(old.config.auth.keys.set({ session: { a: new Uint8Array([1]) } })).rejects.toThrow(/another process/)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sockets).toHaveLength(2)
    expect(a.closed).toHaveLength(1)
    expect(b.closed).toEqual([])
    expect((await storedCreds(store))!.nextPreKeyId).toBe(1)
    await saveCreds(last(), { nextPreKeyId: 2 })
    expect((await storedCreds(store))!.nextPreKeyId).toBe(2)
  })

  it('an automatic reconnect does not steal the session back', async () => {
    const store = new MemorySessionStore()
    const a = make(store)
    await a.provider.start()
    const old = last()
    await saveCreds(old, { me: ME })
    await make(store).provider.start()
    await close(old, 408)
    await vi.waitFor(() => expect(a.closed.at(-1)?.reason).toBe('sessionTakenOver'))
    expect(sockets).toHaveLength(2)
  })

  it('an automatic reconnect of the owner keeps its token and its credentials', async () => {
    const store = new MemorySessionStore()
    const claim = vi.spyOn(store, 'claim')
    const a = make(store)
    await a.provider.start()
    const first = last()
    await saveCreds(first, { me: ME })
    await close(first, 515)
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    expect(claim).toHaveBeenCalledTimes(1)
    expect(last().config.auth.creds).toBe(first.config.auth.creds)
  })

  it('a reconnect while the database is down is tried again', async () => {
    const store = new MemorySessionStore()
    const a = make(store)
    await a.provider.start()
    vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('database down')).mockRejectedValueOnce(new Error('database down'))
    await close(last(), 408)
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    expect(a.closed.map((c) => c.reason)).toEqual(['transient'])
  })

  it('start() called by the application does take the session back', async () => {
    const store = new MemorySessionStore()
    const a = make(store)
    await a.provider.start()
    vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('database down'))
    await saveCreds(last(), { me: ME })
    const b = make(store)
    await b.provider.start()
    await a.provider.start()
    expect(a.provider.socket).not.toBeNull()
    await saveCreds(last(), { nextPreKeyId: 5 })
    expect((await storedCreds(store))!.nextPreKeyId).toBe(5)
    expect(a.closed).toEqual([])
  })

  it('two start() calls at once leave one working socket', async () => {
    const store = new MemorySessionStore()
    const claim = store.claim.bind(store)
    let delay = 20
    vi.spyOn(store, 'claim').mockImplementation(async (name) => { await new Promise((resolve) => setTimeout(resolve, delay)); delay = 0; return claim(name) })
    const { provider, closed } = make(store)
    await Promise.all([provider.start(), provider.start()])
    expect(sockets).toHaveLength(1)
    await saveCreds(last(), { me: ME })
    expect((await storedCreds(store))!.me).toEqual(ME)
    expect(closed).toEqual([])
  })

  it('a stop() during start() opens nothing', async () => {
    const store = new MemorySessionStore()
    const { provider } = make(store)
    const starting = provider.start()
    await provider.stop()
    await starting
    expect(sockets).toHaveLength(0)
  })
})

describe('sessionStore: deleting the login', () => {
  it('a 401 deletes it and starts a new one, which late writes of the old socket cannot touch', async () => {
    const store = new MemorySessionStore()
    const { provider, closed } = make(store)
    await provider.start()
    const old = last()
    await saveCreds(old, { me: ME })
    await old.config.auth.keys.set({ session: { a: new Uint8Array([1]) } })
    await close(old, 401)
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    expect(await store.keys('bot', '')).toEqual([])
    expect(last().config.auth.creds.me).toBeUndefined()
    await expect(old.config.auth.keys.set({ session: { late: new Uint8Array([1]) } })).rejects.toThrow(/login was deleted/)
    await saveCreds(last(), { me: { id: '1@s.whatsapp.net' } })
    expect(await store.keys('bot', '')).toEqual(['creds'])
    expect(closed.map((c) => c.reason)).toEqual(['sessionInvalid'])
  })

  it('a 401 while the database is down is handled once it is back', async () => {
    const store = new MemorySessionStore()
    const { provider } = make(store)
    await provider.start()
    await saveCreds(last(), { me: ME })
    vi.spyOn(store, 'clear').mockRejectedValueOnce(new Error('database down'))
    await close(last(), 401)
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    expect(last().config.auth.creds.me).toEqual(ME)
    await close(last(), 401)
    await vi.waitFor(() => expect(sockets).toHaveLength(3))
    expect(await store.keys('bot', '')).toEqual([])
  })

  it('logoutAndDeleteSession() clears the store, started or not', async () => {
    const store = new MemorySessionStore()
    const { provider } = make(store)
    await provider.start()
    await saveCreds(last(), { me: ME })
    await provider.logoutAndDeleteSession()
    expect(last().logout).toHaveBeenCalledTimes(1)
    expect(await store.keys('bot', '')).toEqual([])
    await store.write('bot', await store.claim('bot'), new Map([['creds', '{}']]))
    await make(store).provider.logoutAndDeleteSession()
    expect(await store.keys('bot', '')).toEqual([])
  })
})

const KEY = Buffer.alloc(32, 7)

runSessionStoreConformance('encryptSessionStore over MemorySessionStore', {
  async make() { return { store: encryptSessionStore(new MemorySessionStore(), KEY), teardown: async () => {} } },
})

describe('encryptSessionStore()', () => {
  it('the store holds no readable value, and the same value never looks the same twice', async () => {
    const inner = new MemorySessionStore()
    const store = encryptSessionStore(inner, KEY.toString('base64'))
    const token = await store.claim('bot')
    await store.write('bot', token, new Map([['creds', 'TOP-SECRET'], ['session:a', 'TOP-SECRET']]))
    const raw = await inner.read('bot', ['creds', 'session:a'])
    expect([...raw.values()].join()).not.toContain('TOP-SECRET')
    expect(raw.get('creds')).not.toBe(raw.get('session:a'))
    expect((await encryptSessionStore(inner, KEY.toString('hex')).read('bot', ['creds'])).get('creds')).toBe('TOP-SECRET')
  })

  it('rejects another key, a moved value, a changed value and a plain value', async () => {
    const inner = new MemorySessionStore()
    const store = encryptSessionStore(inner, KEY)
    const token = await store.claim('bot')
    await store.write('bot', token, new Map([['creds', 'x']]))
    const sealed = (await inner.read('bot', ['creds'])).get('creds')!
    await expect(encryptSessionStore(inner, Buffer.alloc(32, 8)).read('bot', ['creds'])).rejects.toThrow(/cannot be decrypted/)
    await inner.write('bot', token, new Map([['moved', sealed], ['changed', `${sealed.slice(0, -4)}AAAA`], ['short', 'enc1:AAAA'], ['plain', 'x']]))
    for (const name of ['moved', 'changed', 'short']) await expect(store.read('bot', [name])).rejects.toThrow(/cannot be decrypted/)
    await expect(store.read('bot', ['plain'])).rejects.toThrow(/without encryption/)
  })

  it('wants a 32-byte key', () => {
    for (const key of ['', 'password', Buffer.alloc(16), undefined as never]) expect(() => encryptSessionStore(new MemorySessionStore(), key)).toThrow(/32 bytes/)
  })
})

describe('importSession()', () => {
  async function folder(creds: Record<string, unknown> = { me: ME, registered: true }) {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'botmesh-import-'))
    dirs.push(sessionsDir)
    const auth = await useMultiFileAuthState(join(sessionsDir, 'bot'))
    Object.assign(auth.state.creds, creds)
    await auth.saveCreds()
    const data = {
      'pre-key': Object.fromEntries(Array.from({ length: 30 }, (_, i) => [String(i + 1), { public: Buffer.from([i]), private: Buffer.from([i, 1]) }])),
      session: { '573001112233.0': new Uint8Array([1]), '900_1.5': new Uint8Array([2]) },
      'sender-key': { '573001112233-1600000000@g.us::900_1.5': new Uint8Array([3]) },
      'sender-key-memory': { '123@g.us': { '900:5@lid': true } },
      'app-state-sync-key': { 'AAA/b+c=': proto.Message.AppStateSyncKeyData.fromObject({ keyData: Buffer.from('k') }) },
      'lid-mapping': { '573001112233': '900', '900_reverse': '573001112233' },
      'device-list': { '573001112233': ['0', '5'] },
      'identity-key': { '900_1.5': new Uint8Array([4]) },
      'message-secret': { '1@g.us_9@lid_ABC': { secret: Buffer.from('s') } },
    }
    await auth.state.keys.set(data as never)
    return { sessionsDir, auth, data }
  }

  it('copies everything, leaves the folder as it was, and the provider starts from it', async () => {
    const { sessionsDir, auth, data } = await folder()
    const before = readdirSync(join(sessionsDir, 'bot')).sort()
    const store = new MemorySessionStore()
    const count = Object.values(data).reduce((n, records) => n + Object.keys(records).length, 0)
    expect(await importSession({ session: 'bot', sessionsDir, sessionStore: store })).toEqual({ records: count })
    expect(readdirSync(join(sessionsDir, 'bot')).sort()).toEqual(before)
    await make(store).provider.start()
    const { creds, keys } = last().config.auth
    expect(creds).toEqual(auth.state.creds)
    for (const [type, records] of Object.entries(data)) {
      expect(await keys.get(type, Object.keys(records)), type).toEqual(await auth.state.keys.get(type as never, Object.keys(records)))
    }
  })

  it('refuses a missing folder, an unlinked session and a store that already has the session', async () => {
    const store = new MemorySessionStore()
    const empty = mkdtempSync(join(tmpdir(), 'botmesh-import-'))
    dirs.push(empty)
    await expect(importSession({ session: 'bot', sessionsDir: empty, sessionStore: store })).rejects.toThrow(/there is no session/)
    expect(readdirSync(empty)).toEqual([])
    const unlinked = await folder({})
    await expect(importSession({ session: 'bot', sessionsDir: unlinked.sessionsDir, sessionStore: store })).rejects.toThrow(/not linked/)
    const { sessionsDir } = await folder()
    const token = await store.claim('bot')
    await store.write('bot', token, new Map([['creds', 'mine']]))
    await expect(importSession({ session: 'bot', sessionsDir, sessionStore: store })).rejects.toThrow(/already has/)
    expect(await store.write('bot', token, new Map())).toBe(true) // the running owner was not disturbed
  })

  it('a copy that fails leaves nothing behind and can be repeated', async () => {
    const { sessionsDir } = await folder()
    const store = new MemorySessionStore()
    const write = store.write.bind(store)
    let calls = 0
    vi.spyOn(store, 'write').mockImplementation(async (...args) => { if (++calls === 3) throw new Error('database down'); return write(...args) })
    await expect(importSession({ session: 'bot', sessionsDir, sessionStore: store })).rejects.toThrow('database down')
    expect(await store.keys('bot', '')).toEqual([])
    expect((await importSession({ session: 'bot', sessionsDir, sessionStore: store })).records).toBeGreaterThan(30)
  })
})
