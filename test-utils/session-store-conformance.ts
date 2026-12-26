/**
 * Shared SessionStore conformance suite.
 *
 * One set of assertions run against EVERY SessionStore implementation (the core's
 * MemorySessionStore, which is the reference, plus SQLite, Redis, PostgreSQL and MySQL).
 * Import it from a store's test and pass a factory that yields a fresh, started store plus
 * a teardown. Type-only imports keep this file runtime-dependency-free (it only needs
 * `vitest`, which the runner injects).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { SessionStore } from '@botmesh/core/spi'

export interface SessionStoreHarness {
  make(): Promise<{ store: SessionStore; teardown: () => Promise<void> }>
}

const changes = (record: Record<string, string | null>) => new Map(Object.entries(record))
const plain = (map: Map<string, string>) => Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1)))

export function runSessionStoreConformance(name: string, h: SessionStoreHarness): void {
  describe(`SessionStore conformance: ${name}`, () => {
    let store: SessionStore
    let teardown: () => Promise<void>

    beforeEach(async () => {
      const made = await h.make()
      store = made.store
      teardown = made.teardown
    })
    afterEach(async () => { await teardown() })

    it('an unknown session is empty, and nobody can write to it without claiming it', async () => {
      expect(await store.read('bot', ['creds'])).toEqual(new Map())
      expect(await store.keys('bot', '')).toEqual([])
      expect(await store.write('bot', 1, changes({ creds: 'x' }))).toBe(false)
      expect(await store.write('bot', 0, changes({ creds: 'x' }))).toBe(false)
      expect(await store.clear('bot', 1)).toBe(false)
      expect(await store.keys('bot', '')).toEqual([])
    })

    it('stores, replaces, deletes and reads records', async () => {
      const token = await store.claim('bot')
      expect(await store.write('bot', token, changes({ creds: 'c1', 'session:a': 's1', 'session:b': 's2' }))).toBe(true)
      expect(plain(await store.read('bot', ['creds', 'session:a', 'missing']))).toEqual({ creds: 'c1', 'session:a': 's1' })
      expect(await store.write('bot', token, changes({ creds: 'c2', 'session:a': null, 'session:missing': null, 'session:c': '' }))).toBe(true)
      expect(plain(await store.read('bot', ['creds', 'session:a', 'session:b', 'session:c']))).toEqual({ creds: 'c2', 'session:b': 's2', 'session:c': '' })
      expect(await store.read('bot', [])).toEqual(new Map())
    })

    it('lists keys by an exact prefix', async () => {
      const token = await store.claim('bot')
      await store.write('bot', token, changes({
        creds: '1', 'sender-key:a': '1', 'sender-key:b': '1', 'sender-key-memory:a': '1', 'Sender-key:a': '1', 'x%y:1': '1', 'xzy:1': '1', 'a_b:1': '1', 'acb:1': '1', 'q\\r:1': '1', 'k*:1': '1', 'kk:1': '1',
      }))
      expect((await store.keys('bot', 'sender-key:')).sort()).toEqual(['sender-key:a', 'sender-key:b'])
      expect(await store.keys('bot', 'x%y:')).toEqual(['x%y:1'])
      expect(await store.keys('bot', 'a_b:')).toEqual(['a_b:1'])
      expect(await store.keys('bot', 'q\\r:')).toEqual(['q\\r:1'])
      expect(await store.keys('bot', 'k*:')).toEqual(['k*:1'])
      expect(await store.keys('bot', '')).toHaveLength(12)
      expect(await store.keys('bot', 'nothing')).toEqual([])
    })

    it('compares names and keys exactly, and keeps values intact', async () => {
      const token = await store.claim('Bot')
      const value = JSON.stringify({ text: 'ñandú 🐦 "quoted" \\ % \n', none: null })
      await store.write('Bot', token, changes({ k: value, K: 'upper', 'k ': 'space', 'ké': 'accent', 'k🐦': 'bird' }))
      expect(plain(await store.read('Bot', ['k', 'K', 'k ', 'ké', 'k🐦', 'ke']))).toEqual({ k: value, K: 'upper', 'k ': 'space', 'ké': 'accent', 'k🐦': 'bird' })
      expect(await store.keys('bot', '')).toEqual([])
      expect(await store.keys('Bot', '')).toHaveLength(5)
    })

    it('keeps sessions apart', async () => {
      const a = await store.claim('a')
      await store.claim('b')
      const b = await store.claim('b')
      await store.write('a', a, changes({ creds: 'A' }))
      await store.write('b', b, changes({ creds: 'B' }))
      expect(await store.clear('a', a)).toBe(true)
      expect(await store.keys('a', '')).toEqual([])
      expect(plain(await store.read('b', ['creds']))).toEqual({ creds: 'B' })
    })

    it('a new claim shuts out the previous owner completely', async () => {
      const first = await store.claim('bot')
      await store.write('bot', first, changes({ creds: 'first', keep: '1' }))
      const second = await store.claim('bot')
      expect(second).toBeGreaterThan(first)
      expect(await store.write('bot', first, changes({ creds: 'stale', keep: null, extra: '1' }))).toBe(false)
      expect(await store.clear('bot', first)).toBe(false)
      expect(await store.write('bot', first, new Map())).toBe(false)
      expect(plain(await store.read('bot', ['creds', 'keep', 'extra']))).toEqual({ creds: 'first', keep: '1' })
      expect(await store.write('bot', second, changes({ creds: 'second' }))).toBe(true)
    })

    it('a write without changes only checks the token', async () => {
      const token = await store.claim('bot')
      expect(await store.write('bot', token, new Map())).toBe(true)
      expect(await store.write('bot', token + 1, new Map())).toBe(false)
      expect(await store.keys('bot', '')).toEqual([])
    })

    it('clear() deletes every record but never lets a token be used again', async () => {
      const first = await store.claim('bot')
      await store.write('bot', first, changes({ creds: 'x', 'session:a': 'y' }))
      expect(await store.clear('bot', first)).toBe(true)
      expect(await store.keys('bot', '')).toEqual([])
      expect(await store.write('bot', first, changes({ creds: 'new' }))).toBe(true)
      expect(await store.claim('bot')).toBeGreaterThan(first)
    })

    it('gives every concurrent claimer a different token, and only the greatest can write', async () => {
      const tokens = await Promise.all(Array.from({ length: 8 }, () => store.claim('race')))
      expect(new Set(tokens).size).toBe(8)
      const results = await Promise.all(tokens.map((token) => store.write('race', token, changes({ creds: String(token) }))))
      expect(results.filter(Boolean)).toHaveLength(1)
      expect(plain(await store.read('race', ['creds']))).toEqual({ creds: String(Math.max(...tokens)) })
    })

    it('never mixes the writes of two owners', async () => {
      const old = await store.claim('mix')
      const batch = (who: string) => changes(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, who])))
      const [accepted, next] = await Promise.all([store.write('mix', old, batch('old')), store.claim('mix')])
      const seen = new Set((await store.read('mix', Array.from({ length: 50 }, (_, i) => `k${i}`))).values())
      expect([...seen]).toEqual(accepted ? ['old'] : [])
      expect(await store.write('mix', next, batch('next'))).toBe(true)
      expect(await store.write('mix', old, batch('old'))).toBe(false)
      expect(new Set((await store.read('mix', ['k0', 'k25', 'k49'])).values())).toEqual(new Set(['next']))
    })

    it('takes a large batch (the first link of a device writes about 800 keys at once)', async () => {
      const token = await store.claim('big')
      const value = 'x'.repeat(500)
      const all = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`pre-key:${i}`, value + i]))
      expect(await store.write('big', token, changes(all))).toBe(true)
      expect(await store.keys('big', 'pre-key:')).toHaveLength(1500)
      const some = await store.read('big', Object.keys(all))
      expect(some.size).toBe(1500)
      expect(some.get('pre-key:1499')).toBe(`${value}1499`)
      expect(await store.write('big', token, changes(Object.fromEntries(Object.keys(all).map((key) => [key, null]))))).toBe(true)
      expect(await store.keys('big', '')).toEqual([])
    })

    it('start() can run again without touching the data', async () => {
      const token = await store.claim('bot')
      await store.write('bot', token, changes({ creds: 'x' }))
      await store.start?.()
      expect(plain(await store.read('bot', ['creds']))).toEqual({ creds: 'x' })
      expect(await store.write('bot', token, new Map())).toBe(true)
    })
  })
}
