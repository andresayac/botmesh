import { describe, expect, it } from 'vitest'
import { OpenAIProvider, type OpenAILike } from '../src/providers/openai.js'
import { openAIToolsBody } from '../src/providers/resolve.js'

const TOOL = { name: 'find', description: 'd', parameters: { type: 'object' as const, properties: {} } }

async function sent(model: string, opts: { tools?: boolean; baseUrl?: string; extraBody?: Record<string, unknown> } = {}) {
  let args: Record<string, unknown> = {}
  const client: OpenAILike = {
    chat: { completions: { create: async (a) => { args = a; return { model, choices: [{ message: { content: 'ok' } }] } } } },
  }
  const provider = new OpenAIProvider(client, { model, extraBody: opts.extraBody }, { toolsBody: (m) => openAIToolsBody(opts.baseUrl, m) })
  await provider.generate({ messages: [{ role: 'user', content: 'x' }], ...(opts.tools === false ? {} : { tools: [TOOL] }) })
  return args.reasoning_effort
}

describe('OpenAI tools over Chat Completions', () => {
  it.each(['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.5', 'gpt-5.6-terra', 'gpt-5.6-2026-07-01', 'gpt-6-luna', 'gpt-6-sol'])('turns reasoning off for %s', async (m) => {
    expect(await sent(m)).toBe('none')
  })

  it.each(['gpt-4.1', 'gpt-5', 'gpt-5.1', 'gpt-5.5-pro', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra'])('leaves %s alone', async (m) => {
    expect(await sent(m)).toBeUndefined()
  })

  it('only acts with tools, on OpenAI itself, and lets extraBody win', async () => {
    expect(await sent('gpt-5.5', { tools: false })).toBeUndefined()
    expect(await sent('gpt-5.5', { baseUrl: 'https://proxy.example/v1' })).toBeUndefined()
    expect(await sent('gpt-5.5', { extraBody: { reasoning_effort: 'low' } })).toBe('low')
  })
})
