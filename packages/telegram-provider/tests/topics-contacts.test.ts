/** Topics (`threadId`) in both directions, and shared contacts. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProviderError } from '@botmesh/core'
import { parseUpdate } from '../src/parseInbound.js'
import { TelegramProvider } from '../src/TelegramProvider.js'
import type { TelegramUpdate } from '../src/types.js'

const user = { id: 5, is_bot: false, first_name: 'Ana' }
const chat = { id: -100, type: 'supergroup', title: 'G' }
const parse = (extra: object) => parseUpdate({ update_id: 1, message: { message_id: 9, date: 1, from: user, chat, text: 'hola', ...extra } } as unknown as TelegramUpdate)
const threadOf = (extra: object) => { const e = parse(extra); return e?.kind === 'message' ? e.message.chat.threadId : 'none' }

afterEach(() => vi.unstubAllGlobals())

describe('inbound topics', () => {
  it('reads forum topics and direct messages topics, and not a plain reply thread', () => {
    expect(threadOf({ message_thread_id: 77, is_topic_message: true })).toBe('77')
    expect(threadOf({ message_thread_id: 77 })).toBeUndefined()
    expect(threadOf({ direct_messages_topic: { topic_id: 8, user } })).toBe('dm:8')
    expect(threadOf({})).toBeUndefined()
  })

  it('a button tap carries the topic of its message', () => {
    const e = parseUpdate({ update_id: 1, callback_query: { id: 'c', from: user, data: 'x', message: { message_id: 9, chat, message_thread_id: 77, is_topic_message: true } } } as unknown as TelegramUpdate)
    expect(e?.kind === 'interaction' && e.interaction.chat.threadId).toBe('77')
  })
})

describe('outbound topics', () => {
  function provider() {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ method: url.slice(url.lastIndexOf('/') + 1), body: JSON.parse(init?.body as string) as Record<string, unknown> })
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true, result: { message_id: 1, chat: { id: -100 } } }) }
    }))
    const p = new TelegramProvider({ token: 'T' })
    ;(p as unknown as { presenceReady: boolean }).presenceReady = true
    return { p, calls }
  }

  it('sends, previews and types in the topic; a reaction has none', async () => {
    const { p, calls } = provider()
    await p.send('-100', { kind: 'text', text: 'a' }, { threadId: '77' })
    await p.send('-100', { kind: 'text', text: 'a' }, { threadId: 'dm:8' })
    await p.send('-100', { kind: 'reaction', emoji: '👍', target: { id: '9', chatId: '-100' } }, { threadId: '77' })
    await p.send('-100', { kind: 'text', text: 'a' }, { threadId: '77', platformData: { message_thread_id: 3 } })
    await p.typing('-100', 'typing', { threadId: '77' })
    await p.typing('-100', 'typing', { threadId: 'dm:8' })
    await p.sendDraft('5', 1, 'x', { threadId: '77' })
    expect(calls.map((c) => [c.method, c.body.message_thread_id, c.body.direct_messages_topic_id])).toEqual([
      ['sendMessage', 77, undefined], ['sendMessage', undefined, 8], ['setMessageReaction', undefined, undefined], ['sendMessage', 3, undefined],
      ['sendChatAction', 77, undefined], ['sendChatAction', undefined, undefined], ['sendMessageDraft', 77, undefined],
    ])
  })

  it('rejects something that is not a topic id', async () => {
    const { p } = provider()
    await expect(p.send('-100', { kind: 'text', text: 'a' }, { threadId: 'general' })).rejects.toThrow(ProviderError)
  })
})

it('normalizes a shared contact', () => {
  const e = parse({ text: undefined, contact: { phone_number: '+573001112233', first_name: 'Ana', last_name: 'Ríos', user_id: 42 } })
  expect(e?.kind === 'message' && [e.message.body, e.message.contacts]).toEqual(['Ana Ríos +573001112233', [{ name: 'Ana Ríos', phones: ['+573001112233'], userId: '42' }]])
})
