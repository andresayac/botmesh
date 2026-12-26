/** Every InboxStore against the shared conformance suite: memory, Kv over MemoryKv, Kv over a FileDurability file. */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileDurability } from '@botmesh/core'
import { MemoryKv } from '@botmesh/core/spi'
import { KvInboxStore, MemoryInboxStore } from '../src/index.js'
import { runInboxStoreConformance } from '../../../test-utils/inbox-store-conformance.js'

runInboxStoreConformance('MemoryInboxStore', {
  async make({ clock }) { return { store: new MemoryInboxStore({ clock }), teardown: async () => {} } },
})

runInboxStoreConformance('KvInboxStore (MemoryKv)', {
  async make({ clock }) { return { store: new KvInboxStore(new MemoryKv(), { clock }), teardown: async () => {} } },
})

runInboxStoreConformance('KvInboxStore (FileDurability)', {
  async make({ clock }) {
    const dir = mkdtempSync(join(tmpdir(), 'botwa-inbox-'))
    const journal = await FileDurability.open(join(dir, 'kv.json'))
    return {
      store: new KvInboxStore(journal.kv, { clock }),
      teardown: async () => {
        await journal.close()
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      },
    }
  },
})

describe('KvInboxStore.erase', () => {
  it('erases a conversation whose notes or record can no longer be read', async () => {
    const kv = new MemoryKv()
    const store = new KvInboxStore(kv)
    const notes = 'product/inbox/note/a/c'
    await kv.insert('product/inbox/conv/a', 'c', '{}', { due: 0, done: null })
    await kv.insert(notes, 'bad', 'not json', { due: 0, done: null })
    expect(await store.erase('a', 'c')).toBe(true)
    expect(await kv.range(notes, 'due', Number.POSITIVE_INFINITY, 10)).toEqual([])
  })
})
