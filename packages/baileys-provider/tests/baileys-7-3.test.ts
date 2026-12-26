/** What changed for the provider between Baileys 7.0.0-rc14 and 7.3.1, plus a session folder on disk. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { proto, type WAMessage } from '@whiskeysockets/baileys'
import { connect } from './support/harness.js'

vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@whiskeysockets/baileys')>()
  const { fakeMakeWASocket } = await import('./support/harness.js')
  return { ...actual, default: fakeMakeWASocket, makeCacheableSignalKeyStore: (keys: unknown) => keys }
})

const { BaileysProvider } = await import('../src/BaileysProvider.js')
const { isEditedMessage } = await import('../src/edits.js')

const GROUP = '120363000000000000@g.us'
const ANA = '573001111111@s.whatsapp.net'
const EVE = '573002222222@s.whatsapp.net'
const message = (id: string, content: object, extra: object = {}, participant = ANA): WAMessage =>
  ({ key: { remoteJid: GROUP, participant, fromMe: false, id }, message: content, messageTimestamp: 1_700_000_000, ...extra }) as unknown as WAMessage
const upsert = (...messages: WAMessage[]) => ({ 'messages.upsert': { type: 'notify', messages } })
const bodies = (h: Awaited<ReturnType<typeof connect>>) => h.ofKind('message').map((e) => [e.message.ref.id, e.message.type, e.message.body])

describe('Baileys 7.3 — what reaches the bot', () => {
  it.each(['V5', 'V6'] as const)('reads a %s poll and its votes', async (version) => {
    const h = await connect(BaileysProvider)
    await h.emit(upsert(message('P1', {
      [`pollCreationMessage${version}`]: { name: 'Pizza?', options: [{ optionName: 'Yes' }, { optionName: 'No' }] },
      messageContextInfo: { messageSecret: new Uint8Array(32) },
    })))
    expect(bodies(h)).toEqual([['P1', 'poll', 'Pizza?']])
    expect((h.provider as unknown as { polls: { size: number } }).polls.size).toBe(1)
  })

  it('a group status is not a message of the group', async () => {
    const h = await connect(BaileysProvider)
    await h.emit(upsert(
      message('S1', { conversation: 'status' }, { statusKind: 'group' }),
      message('S2', { conversation: 'status' }, { isGroupStatus: true }),
      message('S3', { groupStatusMessageV2: { message: { conversation: 'status' } } }),
      message('M1', { conversation: 'hello' }),
    ))
    expect(bodies(h)).toEqual([['M1', 'text', 'hello']])
  })

  it('envelopes that Baileys opens by itself never arrive as unknown messages', async () => {
    const h = await connect(BaileysProvider)
    await h.emit(upsert(...['secretEncryptedMessage', 'encCommentMessage', 'encEventResponseMessage', 'pollAddOptionMessage', 'conditionalRevealMessage', 'pinInChatMessage']
      .map((part, i) => message(`E${i}`, { [part]: {}, messageContextInfo: {} }))))
    expect(h.ofKind('message')).toEqual([])
  })

  it('a decrypted poll vote in messages.update does not add a second event', async () => {
    const h = await connect(BaileysProvider)
    await h.emit({ 'messages.update': [{ key: { remoteJid: GROUP, fromMe: true, id: 'P1' }, update: { pollUpdates: [{}] } }] })
    expect(h.events).toEqual([])
  })
})

describe('Baileys 7.3 — encrypted edits', () => {
  const envelope = (id: string, target: string, participant = ANA) => message(id, {
    secretEncryptedMessage: {
      secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT,
      targetMessageKey: { remoteJid: GROUP, fromMe: true, id: target },
    },
  }, {}, participant)
  const opened = (target: string, text: string, participant = ANA) => ({
    'messages.update': [{ key: { remoteJid: GROUP, participant, fromMe: false, id: target }, update: { message: { editedMessage: { message: { conversation: text } } } } }],
  })

  it('arrive once, with the original id and the new text', async () => {
    const h = await connect(BaileysProvider)
    await h.emit(upsert(message('M1', { conversation: 'typo' })))
    await h.emit(upsert(envelope('E1', 'M1')))
    await h.emit(opened('M1', 'fixed'))
    await h.emit(opened('M1', 'fixed'))
    expect(bodies(h)).toEqual([['M1', 'text', 'typo'], ['M1', 'text', 'fixed']])
    expect(isEditedMessage(h.ofKind('message')[1]!.message)).toBe(true)
  })

  it('from someone other than the author are dropped', async () => {
    const h = await connect(BaileysProvider)
    await h.emit(upsert(message('M1', { conversation: 'mine' })))
    await h.emit(upsert(envelope('E1', 'M1', EVE)))
    await h.emit(opened('M1', 'forged', EVE))
    expect(bodies(h)).toEqual([['M1', 'text', 'mine']])
  })

  it('a plain edit, which Baileys reports in both events, arrives once', async () => {
    const h = await connect(BaileysProvider)
    await h.emit(upsert(message('M1', { conversation: 'typo' })))
    await h.emit({
      ...upsert(message('E1', { protocolMessage: { type: 14, key: { remoteJid: GROUP, fromMe: true, id: 'M1' }, editedMessage: { conversation: 'fixed' } } })),
      ...opened('M1', 'fixed'),
    })
    expect(bodies(h)).toEqual([['M1', 'text', 'typo'], ['M1', 'text', 'fixed']])
  })
})

describe('Baileys 7.3 — a damaged session file', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmesh-corrupt-'))
  const creds = join(root, 'bot', 'creds.json')
  afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }) })
  const setup = () => {
    mkdirSync(join(root, 'bot'), { recursive: true })
    writeFileSync(creds, '{"noiseKey":')
    return new BaileysProvider({ session: 'bot', sessionsDir: root, qr: { terminal: false } })
  }

  it('start() rejects saying which file, and deletes nothing', async () => {
    await expect(setup().start()).rejects.toThrow(/session file creds\.json is damaged.*Nothing was deleted/)
    expect(readFileSync(creds, 'utf8')).toBe('{"noiseKey":')
  })

  it('on a reconnect it stops at once instead of retrying the same file', async () => {
    const provider = setup()
    const updates: unknown[] = []
    provider.onEvent((e) => { if (e.kind === 'connection') updates.push(e.update) })
    const start = vi.spyOn(provider, 'start')
    ;(provider as unknown as { scheduleReconnect(ms: number): void }).scheduleReconnect(0)
    await vi.waitFor(() => expect(updates).toHaveLength(1))
    expect(updates[0]).toMatchObject({ state: 'closed', reason: 'unknown', detail: { message: expect.stringContaining('creds.json') } })
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(start).toHaveBeenCalledTimes(1)
    expect(existsSync(creds)).toBe(true)
  })
})
