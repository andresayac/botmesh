/** Inbound media: the sender writes the address and the size, so neither can be trusted. */
import { createCipheriv, createHmac, randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { getMediaKeys, type WAMessage } from '@whiskeysockets/baileys'
import { MediaTooLargeError, ProviderError } from '@botmesh/core'
import { BaileysProvider } from '../src/BaileysProvider.js'
import { trustedMediaUrl } from '../src/mediaDownload.js'
import { toInbound } from '../src/toInbound.js'
import { IdentityStore } from '../src/identity.js'

const KEY = randomBytes(32)
const PLAIN = Buffer.from('a voice note')
const DIRECT = '/v/t62.7117-24/abc.enc?ccb=11-4'

async function encrypt(plain: Buffer): Promise<Buffer> {
  const { cipherKey, iv, macKey } = await getMediaKeys(KEY, 'audio')
  const aes = createCipheriv('aes-256-cbc', cipherKey, iv)
  const body = Buffer.concat([aes.update(plain), aes.final()])
  return Buffer.concat([body, createHmac('sha256', macKey!).update(iv).update(body).digest().subarray(0, 10)])
}

const audio = (extra: Record<string, unknown> = {}): WAMessage => ({
  key: { remoteJid: '573001111111@s.whatsapp.net', fromMe: false, id: 'M1' },
  message: { audioMessage: { url: `https://mmg.whatsapp.net${DIRECT}`, directPath: DIRECT, mediaKey: KEY, fileLength: PLAIN.length, mimetype: 'audio/ogg', ...extra } },
  messageTimestamp: 1,
} as unknown as WAMessage)

function setup(answer: (url: string) => Response | Promise<Response>, inboundMedia: Record<string, unknown> = {}) {
  const requested: string[] = []
  const fetch = async (url: unknown) => { requested.push(String(url)); return answer(String(url)) }
  const p = new BaileysProvider({ session: 'media-download', inboundMedia: { resolver: async () => ['157.240.1.1'], fetch: fetch as typeof globalThis.fetch, ...inboundMedia } })
  const updateMediaMessage = vi.fn(async (m: WAMessage) => m)
  ;(p as unknown as { sock: unknown }).sock = { updateMediaMessage }
  const get = (message: WAMessage) => p.downloadMedia({ kind: 'voice', token: message }) as Promise<Buffer>
  return { requested, get, updateMediaMessage }
}

describe('BaileysProvider.downloadMedia', () => {
  it('downloads and decrypts from the WhatsApp host', async () => {
    const enc = await encrypt(PLAIN)
    const { get, requested } = setup(() => new Response(new Uint8Array(enc)))
    expect((await get(audio())).toString()).toBe('a voice note')
    expect(requested).toEqual([`https://mmg.whatsapp.net${DIRECT}`])
  })

  it.each([
    ['an internal url without directPath', { url: 'http://127.0.0.1:9000/admin?action=rotate', directPath: undefined }],
    ['a public host of the sender', { url: 'https://evil.example/x', directPath: undefined }],
    ['a look-alike host', { url: 'https://whatsapp.net.evil.example/x', directPath: undefined }],
    ['a directPath that replaces the host', { directPath: '@evil.example/x' }],
    ['a directPath that extends the host', { directPath: '.evil.example/x' }],
  ])('never requests %s', async (_name, extra) => {
    const { get, requested } = setup(() => new Response('SECRET'))
    await expect(get(audio(extra))).rejects.toBeInstanceOf(ProviderError)
    expect(requested).toEqual([])
  })

  it('ignores the host of an untrusted url when there is a directPath', () => {
    expect(trustedMediaUrl({ url: 'http://10.0.0.1/x', directPath: DIRECT })).toBe(`https://mmg.whatsapp.net${DIRECT}`)
    expect(trustedMediaUrl({ url: 'https://media-bog2-1.cdn.whatsapp.net/x', directPath: DIRECT })).toBe(`https://media-bog2-1.cdn.whatsapp.net${DIRECT}`)
    expect(new URL(trustedMediaUrl({ directPath: '//evil.example/x' })).host).toBe('mmg.whatsapp.net')
  })

  it('refuses a declared size over the limit without a request', async () => {
    const { get, requested } = setup(() => new Response('x'), { maxBytes: 1000 })
    await expect(get(audio({ fileLength: 1001 }))).rejects.toBeInstanceOf(MediaTooLargeError)
    expect(requested).toEqual([])
  })

  it('cuts off a body far larger than declared', async () => {
    let served = 0
    const { get } = setup(() => new Response(new ReadableStream({
      pull(c) { served += 65_536; if (served > 48 * 2 ** 20) c.close(); else c.enqueue(new Uint8Array(65_536)) },
    })))
    await expect(get(audio({ fileLength: 1024 }))).rejects.toBeInstanceOf(MediaTooLargeError)
    expect(served).toBeLessThan(2 * 2 ** 20)
  })

  it('gives up on a server that never finishes, or a phone that never answers', async () => {
    const hung = setup(() => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(8)) } })), { timeoutMs: 50 })
    await expect(hung.get(audio())).rejects.toBeInstanceOf(ProviderError)
    const gone = setup(() => new Response(null, { status: 410 }), { timeoutMs: 50 })
    gone.updateMediaMessage.mockReturnValue(new Promise(() => {}))
    await expect(gone.get(audio())).rejects.toThrow(/timed out/)
  })

  it.each([404, 410])('asks the phone to re-upload expired media (%i)', async (status) => {
    const enc = await encrypt(PLAIN)
    const { get, updateMediaMessage } = setup((url) => url.includes('/fresh') ? new Response(new Uint8Array(enc)) : new Response(null, { status }))
    updateMediaMessage.mockResolvedValue(audio({ directPath: '/fresh', url: undefined }))
    expect((await get(audio())).toString()).toBe('a voice note')
    expect(updateMediaMessage).toHaveBeenCalledOnce()
  })

  it('rejects tampered media', async () => {
    const enc = await encrypt(PLAIN)
    enc[0]! ^= 1
    const { get } = setup(() => new Response(new Uint8Array(enc)))
    await expect(get(audio())).rejects.toThrow(/corrupt/)
  })

  it('reports the declared size in MediaRef.size', () => {
    expect(toInbound(audio(), new IdentityStore())?.media?.size).toBe(PLAIN.length)
  })
})
