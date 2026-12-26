/** SQLiteSessionStore against the shared conformance suite, on real files. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SQLiteStore } from '../src/index.js'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'

const dirs: string[] = []
const newFile = () => {
  const dir = mkdtempSync(join(tmpdir(), 'botwa-sqlite-sess-'))
  dirs.push(dir)
  return join(dir, 'bot.db')
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

runSessionStoreConformance('SQLiteSessionStore', {
  async make() {
    const store = new SQLiteStore({ file: newFile() })
    return { store: store.sessions(), teardown: () => store.stop() }
  },
})

describe('SQLiteStore#sessions()', () => {
  it('is one instance that survives stop() and start()', async () => {
    const store = new SQLiteStore({ file: newFile() })
    const sessions = store.sessions()
    const token = await sessions.claim('bot')
    await sessions.write('bot', token, new Map([['creds', 'x']]))
    await store.stop()
    await store.start()
    expect(store.sessions()).toBe(sessions)
    expect(await sessions.read('bot', ['creds'])).toEqual(new Map([['creds', 'x']]))
    expect(await sessions.write('bot', token, new Map())).toBe(true)
    await store.stop()
  })

  it('two connections to one file share the owner token', async () => {
    const file = newFile()
    const [a, b] = [new SQLiteStore({ file }), new SQLiteStore({ file })]
    const first = await a.sessions().claim('bot')
    await a.sessions().write('bot', first, new Map([['creds', 'x']]))
    const second = await b.sessions().claim('bot')
    expect(second).toBe(first + 1)
    expect(await a.sessions().write('bot', first, new Map([['creds', 'stale']]))).toBe(false)
    expect(await b.sessions().read('bot', ['creds'])).toEqual(new Map([['creds', 'x']]))
    await a.stop()
    await b.stop()
  })
})
