/**
 * `new URL()` accepts `http:/../x`, but the channels read a string that does not start with
 * `http://` / `https://` as a local path (on Windows that one exists): documents must use the full form.
 */
import { createTestBot } from '@botmesh/core/testing'
import { describe, expect, it } from 'vitest'
import { FLOW_DOCUMENT_SCHEMA, compileFlowDocument, validateFlowDocument } from '../src/index.js'

const media = (url: string) => ({ version: 2, id: 'a', trigger: 'go', steps: [{ kind: 'media', type: 'document', source: { url } }] })
const http = (url: string) => ({ version: 2, id: 'a', trigger: 'go', steps: [{ kind: 'http', method: 'GET', url }] })
const nested = (url: string) => ({ version: 2, id: 'a', trigger: 'go', steps: [{ kind: 'condition', if: '1 == 1', then: [{ kind: 'media', type: 'document', source: { url } }] }] })

const BAD = ['http:/../secret.txt', 'https:/../secret.txt', 'HTTP:/../secret.txt', 'http:..\\secret.txt', 'http:\\\\..\\secret.txt', 'https:/x', 'https:x', 'http:///x', ' https://cdn.example.com/a.png']
const GOOD = ['https://cdn.example.com/a.png', 'http://cdn.example.com/a.png', 'HTTPS://cdn.example.com/a.png']

function urlPatterns(node: unknown, out: string[] = []): string[] {
  if (node && typeof node === 'object') {
    const url = (node as { url?: { maxLength?: number; pattern?: string } }).url
    if (url?.maxLength) out.push(url.pattern ?? 'missing')
    for (const child of Object.values(node)) urlPatterns(child, out)
  }
  return out
}

describe('flow documents — URLs start with http:// or https://', () => {
  it.each(BAD)('refuses %j in media and http steps', (url) => {
    expect(validateFlowDocument(media(url)).length).toBeGreaterThan(0)
    expect(validateFlowDocument(nested(url)).length).toBeGreaterThan(0)
    expect(validateFlowDocument(http(url)).length).toBeGreaterThan(0)
  })

  it.each(GOOD)('accepts %j', (url) => {
    expect(validateFlowDocument(media(url))).toEqual([])
    expect(validateFlowDocument(http(url))).toEqual([])
  })

  it('the JSON Schema agrees', () => {
    const patterns = urlPatterns(FLOW_DOCUMENT_SCHEMA)
    expect(patterns).toHaveLength(2)
    for (const pattern of patterns) {
      const re = new RegExp(pattern, 'u')
      for (const url of BAD) expect(re.test(url), url).toBe(false)
      for (const url of GOOD) expect(re.test(url), url).toBe(true)
    }
  })

  it.each([['first level', media], ['inside a condition', nested]] as const)('the channel gets the normalized URL (%s)', async (_name, build) => {
    const { bot, provider, chat } = await createTestBot()
    bot.use(compileFlowDocument(build('HTTPS://CDN.example.com/a.png')) as never)
    await chat.send('go')
    await new Promise((r) => setTimeout(r, 30))
    const sent = provider.outbox.map((m) => m.content).find((c) => c.kind === 'document') as { media: unknown } | undefined
    const url = typeof sent?.media === 'string' ? sent.media : (sent?.media as { url?: string } | undefined)?.url
    expect(url).toBe('https://cdn.example.com/a.png')
    await bot.stop()
  })
})
