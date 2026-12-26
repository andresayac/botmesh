/** What people wrote while the bot was disconnected: Baileys upserts it as `append` when the session comes back. */
import { describe, expect, it, vi } from 'vitest'
import type { WAMessage } from '@whiskeysockets/baileys'

vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@whiskeysockets/baileys')>()
  const { fakeMakeWASocket } = await import('./support/harness.js')
  return { ...actual, default: fakeMakeWASocket, makeCacheableSignalKeyStore: (keys: unknown) => keys }
})

const { BaileysProvider } = await import('../src/BaileysProvider.js')
const { connect } = await import('./support/harness.js')

const HOUR = 3_600_000
const message = (id: string, ageMs: number, fromMe = false) => ({
  key: { remoteJid: '573001111111@s.whatsapp.net', id, fromMe },
  message: { conversation: `hi ${id}` },
  messageTimestamp: Math.floor((Date.now() - ageMs) / 1000),
}) as unknown as WAMessage
const offline = (...messages: WAMessage[]) => ({ 'messages.upsert': { type: 'append' as const, messages } })
const ids = (h: Awaited<ReturnType<typeof connect>>) =>
  h.ofKind('message').map((e) => (e as { message: { ref: { id: string } } }).message.ref.id)

describe('messages received while disconnected', () => {
  it('are delivered in order, except the bot\'s own and those older than a day', async () => {
    const h = await connect(BaileysProvider)
    await h.emit(offline(message('OLD', 25 * HOUR), message('A', 2 * HOUR), message('MINE', HOUR, true), message('B', HOUR)))
    expect(ids(h)).toEqual(['A', 'B'])
  })

  it('takes another maximum age', async () => {
    const h = await connect(BaileysProvider, { offlineMessages: { maxAge: '30m' } })
    await h.emit(offline(message('A', HOUR), message('B', 60_000)))
    expect(ids(h)).toEqual(['B'])
  })

  it('offlineMessages: \'drop\' ignores them, and live messages still arrive', async () => {
    const h = await connect(BaileysProvider, { offlineMessages: 'drop' })
    await h.emit(offline(message('A', 60_000)))
    await h.emit({ 'messages.upsert': { type: 'notify', messages: [message('B', 25 * HOUR)] } })
    expect(ids(h)).toEqual(['B'])
  })

  it('rejects an invalid option', () => {
    expect(() => new BaileysProvider({ session: 'x', offlineMessages: 'later' as never })).toThrow(TypeError)
    expect(() => new BaileysProvider({ session: 'x', offlineMessages: { maxAge: 'soon' as never } })).toThrow()
  })
})
