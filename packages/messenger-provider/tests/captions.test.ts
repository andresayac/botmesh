import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessengerProvider } from '../src/MessengerProvider.js'

/** Answers each Send API call with `status(n)` and returns the messages that were posted. */
function graph(status: (n: number) => number = () => 200) {
  const messages: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    messages.push((JSON.parse(String(init?.body)) as { message: Record<string, unknown> }).message)
    const code = status(messages.length)
    return new Response(JSON.stringify(code < 400 ? { message_id: `m${messages.length}` } : { error: { message: 'no', code: 100 } }), { status: code })
  }))
  return messages
}
const provider = () => new MessengerProvider({ accessToken: 'TOK', verifyToken: 'vt', allowUnsignedWebhooks: true, logger: { debug() {}, info() {}, warn() {}, error() {} } })

afterEach(() => vi.unstubAllGlobals())

describe('media captions', () => {
  it.each(['image', 'video', 'document'] as const)('sends the caption of a %s right after it', async (kind) => {
    const messages = graph()
    const res = await provider().send('PSID', { kind, media: { url: 'https://x.example/f' }, caption: 'Your receipt' })
    expect(messages).toHaveLength(2)
    expect(messages[0]).toHaveProperty('attachment')
    expect(messages[1]).toEqual({ text: 'Your receipt' })
    expect(res.ref.id).toBe('m1')
  })

  it('sends one message without a caption', async () => {
    const messages = graph()
    await provider().send('PSID', { kind: 'image', media: { url: 'https://x.example/f' }, caption: ' ' })
    expect(messages).toHaveLength(1)
  })

  it('does not fail the send when only the caption fails: a retry would repeat the attachment', async () => {
    const messages = graph((n) => (n === 1 ? 200 : 400))
    const res = await provider().send('PSID', { kind: 'image', media: { url: 'https://x.example/f' }, caption: 'Hi' })
    expect(messages).toHaveLength(2)
    expect(res.ref.id).toBe('m1')
  })
})
