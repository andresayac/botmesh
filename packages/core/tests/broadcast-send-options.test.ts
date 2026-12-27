import { describe, expect, it } from 'vitest'
import { runBroadcast } from '../src/ops/broadcast.js'
import { RateLimitedError } from '../src/core/provider.js'
import type { SendOptions, SentMessage } from '../src/index.js'

describe('broadcast sendOptions as a function', () => {
  it('is asked once per chat, before its first send, and reused by the retries', async () => {
    const log: string[] = []
    let limited = true
    const send = async (chatId: string, _c: unknown, o?: SendOptions): Promise<SentMessage> => {
      log.push(`send ${chatId} ${o?.idempotencyKey}`)
      if (limited) { limited = false; throw new RateLimitedError(1) }
      return { ref: { id: '1', chatId }, id: '1', chatId } as SentMessage
    }
    const r = await runBroadcast({ send }, ['a', 'b'], { kind: 'text', text: 'x' }, {
      sendOptions: async (chatId) => { log.push(`options ${chatId}`); return { idempotencyKey: `k-${chatId}` } },
    })
    expect(r.sent).toBe(2)
    expect(log).toEqual(['options a', 'send a k-a', 'send a k-a', 'options b', 'send b k-b'])
  })

  it('that throws sends nothing to that chat and counts it as failed', async () => {
    const sent: string[] = []
    const r = await runBroadcast(
      { send: async (chatId) => { sent.push(chatId); return { ref: { id: '1', chatId }, id: '1', chatId } as SentMessage } },
      ['a', 'b'], { kind: 'text', text: 'x' },
      { sendOptions: (chatId) => { if (chatId === 'a') throw new Error('no'); return undefined } },
    )
    expect(sent).toEqual(['b'])
    expect(r).toMatchObject({ sent: 1, failed: 1, errors: [{ chatId: 'a' }] })
  })
})
