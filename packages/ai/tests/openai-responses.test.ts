/**
 * The OpenAI provider on the Responses API: which requests go there, what they carry and how the
 * answers come back. From GPT-6 on, OpenAI only runs function tools with reasoning there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import OpenAI from 'openai'
import OpenAIV6 from 'openai-v6'
import { createTestBot } from '@botmesh/core/testing'
import { assertAIConfig } from '../src/config.js'
import { aiPlugin } from '../src/plugin.js'
import { OpenAIProvider, type OpenAILike, type OpenAIProviderOptions } from '../src/providers/openai.js'
import { openAIApi } from '../src/providers/resolve.js'
import { runToolLoop } from '../src/tools/runner.js'
import type { AIChatMessage, AIProviderConfig, GenerateInput } from '../src/types.js'
import { startFakeApis, type FakeApis } from './fixtures/fakeApis.js'

type Json = Record<string, unknown>
const TOOL = { name: 'stock', description: 'Stock', parameters: { type: 'object' as const, properties: { q: { type: 'string' } } } }
const ASK: AIChatMessage[] = [{ role: 'user', content: '¿hay pan?' }]
const text = (t: string, extra: Json = {}) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }], ...extra })
const call = (extra: Json = {}) => ({ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'stock', arguments: '{"q":"pan"}', ...extra })
const done = (output: Json[], extra: Json = {}) => ({ model: 'm', status: 'completed', output, ...extra })

/** A client that records which API each request used and answers the Responses ones in order. */
function fake(...answers: unknown[]) {
  const sent: Array<{ api: 'chat' | 'responses'; args: Json }> = []
  let n = 0
  const client = {
    chat: { completions: { create: async (args: Json) => { sent.push({ api: 'chat', args }); return { model: 'm', choices: [{ message: { content: 'chat' } }] } } } },
    responses: { create: async (args: Json) => { sent.push({ api: 'responses', args: structuredClone(args) }); return answers[Math.min(n++, answers.length - 1)] ?? done([text('ok')]) } },
  } as unknown as OpenAILike
  const provider = (cfg: AIProviderConfig, opts?: OpenAIProviderOptions) => new OpenAIProvider(client, cfg, opts)
  return { client, sent, provider }
}
const ask = (extra: Partial<GenerateInput> = {}): GenerateInput => ({ messages: ASK, tools: [TOOL], ...extra })

describe('which API a request uses', () => {
  it.each(['gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.3-astra-2026-12-11', 'gpt-7', 'gpt-10.1-sol'])('%s runs tools on Responses', async (model) => {
    const { provider, sent } = fake()
    await provider({ model }).generate(ask())
    expect(sent[0]!.api).toBe('responses')
  })

  it.each(['gpt-5.4-mini', 'gpt-5.6-terra', 'gpt-4.1', 'gpt-oss-120b', 'llama-6', 'my-gpt-6-tune'])('%s stays on Chat Completions', async (model) => {
    const { provider, sent } = fake()
    await provider({ model }).generate(ask())
    expect(sent[0]!.api).toBe('chat')
  })

  it('without tools, GPT-6 stays on Chat Completions', async () => {
    const { provider, sent } = fake()
    await provider({ model: 'gpt-6.2-sol' }).generate(ask({ tools: undefined }))
    await provider({ model: 'gpt-6.2-sol' }).generate(ask({ tools: [] }))
    expect(sent.map((s) => s.api)).toEqual(['chat', 'chat'])
  })

  it('`api` decides for every request; a client without Responses falls back or says so', async () => {
    const { provider, sent, client } = fake()
    await provider({ model: 'gpt-5.5-pro' }, { api: 'responses' }).generate(ask({ tools: undefined }))
    await provider({ model: 'gpt-6.2-sol' }, { api: 'chat' }).generate(ask())
    expect(sent.map((s) => s.api)).toEqual(['responses', 'chat'])

    const chatOnly: OpenAILike = { chat: client.chat }
    await new OpenAIProvider(chatOnly, { model: 'gpt-6.2-sol' }).generate(ask())
    expect(sent.at(-1)!.api).toBe('chat')
    await expect(new OpenAIProvider(chatOnly, { model: 'm' }, { api: 'responses' }).generate(ask())).rejects.toThrow(/openai: .*Responses API/)
  })

  it('aiPlugin: automatic on OpenAI and Azure OpenAI, Chat Completions on other servers, unless `api` says so', () => {
    expect(openAIApi(undefined)).toBeUndefined()
    expect(openAIApi('https://api.openai.com/v1')).toBeUndefined()
    expect(openAIApi('https://x.openai.azure.com/openai/v1')).toBeUndefined()
    expect(openAIApi('https://proxy.example/v1')).toBe('chat')
    expect(openAIApi('https://proxy.example/v1', 'responses')).toBe('responses')
    expect(openAIApi(undefined, 'chat')).toBe('chat')
    expect(() => assertAIConfig({ api: 'completions' as never })).toThrow(/api must be 'chat' or 'responses'/)
    expect(() => assertAIConfig({ api: 'responses' })).not.toThrow()
  })
})

describe('the Responses request', () => {
  it('has the system prompt first, plain function tools that are not strict, and is not stored', async () => {
    const { provider, sent } = fake()
    await provider({ model: 'gpt-6.2-sol', maxTokens: 700 }).generate(ask({
      system: 'S', messages: [{ role: 'user', content: 'hola' }, { role: 'assistant', content: 'buenas' }, ...ASK],
    }))
    expect(sent[0]!.args).toEqual({
      model: 'gpt-6.2-sol',
      store: false,
      input: [
        { role: 'developer', content: 'S' }, { role: 'user', content: 'hola' }, { role: 'assistant', content: 'buenas' }, { role: 'user', content: '¿hay pan?' },
      ],
      tools: [{ type: 'function', ...TOOL, strict: false }],
      max_output_tokens: 700,
    })
  })

  it('carries `effort`; the Chat Completions names of `extraBody` are translated and win', async () => {
    const { provider, sent } = fake()
    await provider({ model: 'gpt-6.2-sol', effort: 'low' }).generate(ask())
    await provider({ model: 'gpt-6.2-sol', effort: 'low' }).generate(ask({ effort: 'max' }))
    await provider({ model: 'gpt-6.2-sol', effort: 'low', extraBody: { reasoning_effort: 'high', verbosity: 'low', service_tier: 'fast', store: true, input: 'hijack' } }).generate(ask())
    await provider({ model: 'gpt-6.2-sol', effort: 'low', extraBody: { reasoning: { summary: 'auto' } } }).generate(ask())
    expect(sent[0]!.args.reasoning).toEqual({ effort: 'low' })
    expect(sent[1]!.args.reasoning).toEqual({ effort: 'max' })
    expect(sent[2]!.args).toMatchObject({ reasoning: { effort: 'high' }, text: { verbosity: 'low' }, service_tier: 'fast', store: true, input: [{ role: 'user' }] })
    expect(sent[2]!.args).not.toHaveProperty('reasoning_effort')
    expect(sent[2]!.args).not.toHaveProperty('verbosity')
    expect(sent[3]!.args.reasoning).toEqual({ effort: 'low', summary: 'auto' })
  })

  it('translates a Chat Completions `response_format`', async () => {
    const { provider, sent } = fake()
    const format = { type: 'json_schema', json_schema: { name: 'facts', schema: { type: 'object' }, strict: true } }
    await provider({ model: 'gpt-6.2-sol', extraBody: { response_format: format, max_completion_tokens: 5, messages: [] } }).generate(ask())
    expect(sent[0]!.args.text).toEqual({ format: { type: 'json_schema', name: 'facts', schema: { type: 'object' }, strict: true } })
    for (const field of ['response_format', 'max_completion_tokens', 'messages']) expect(sent[0]!.args).not.toHaveProperty(field)
  })

  it('GPT-6 gets room to reason when nobody set a cap, on both APIs', async () => {
    const { provider, sent } = fake()
    await provider({ model: 'gpt-6.2-sol' }).generate(ask())
    await provider({ model: 'gpt-6.2-sol' }).generate(ask({ tools: undefined }))
    await provider({ model: 'gpt-6.2-sol', maxTokens: 300 }).generate(ask({ tools: undefined }))
    await provider({ model: 'gpt-5.4-mini' }).generate(ask())
    // The soft cap of the memory extraction is about the answer, not about the reasoning.
    await provider({ model: 'gpt-6.2-sol' }).generate(ask({ tools: undefined, defaultMaxTokens: 1024 }))
    await provider({ model: 'gpt-5.4-mini' }).generate(ask({ tools: undefined, defaultMaxTokens: 512 }))
    expect(sent[0]!.args.max_output_tokens).toBe(8192)
    expect(sent.slice(1).map((s) => s.args.max_completion_tokens)).toEqual([8192, 300, 1024, 8192, 512])
  })

  it('`effort` also reaches GPT-6 without tools (Chat Completions has no `max`)', async () => {
    const { provider, sent } = fake()
    await provider({ model: 'gpt-6.2-sol', effort: 'low' }).generate(ask({ tools: undefined }))
    await provider({ model: 'gpt-6.2-sol', effort: 'max' }).generate(ask({ tools: undefined }))
    await provider({ model: 'gpt-5.4-mini', effort: 'low' }).generate(ask({ tools: undefined }))
    expect(sent.map((s) => s.args.reasoning_effort)).toEqual(['low', 'xhigh', undefined])
  })
})

describe('the Responses answer', () => {
  it('returns the calls, and the next step sends the whole output back in order', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed' }
    const note = text('Voy a mirarlo.', { phase: 'commentary', id: 'msg_1' })
    const { provider, sent } = fake(done([reasoning, note, call({ created_by: 'x' })], { usage: { input_tokens: 9, output_tokens: 4 } }), done([text('Sí, hay 12.', { phase: 'final_answer' })]))
    const p = provider({ model: 'gpt-6.2-sol' })
    const r = await runToolLoop({
      tools: { stock: { description: 'Stock', schema: TOOL.parameters, handler: () => '12' } },
      generate: (input) => p.generate(input), base: {}, messages: ASK,
    })
    expect(r).toMatchObject({ text: 'Sí, hay 12.', steps: 2, usage: { input: 9, output: 4 } })
    expect(sent[1]!.args.input).toEqual([
      { role: 'user', content: '¿hay pan?' }, reasoning, note, call(), { type: 'function_call_output', call_id: 'call_1', output: '12' },
    ])
  })

  it('rebuilds a tool turn that came from somewhere else', async () => {
    const { provider, sent } = fake()
    await provider({ model: 'gpt-6.2-sol' }).generate(ask({ messages: [
      ...ASK,
      { role: 'assistant', content: 'miro', toolCalls: [{ id: 'a', name: 'stock', args: { q: 'pan' } }], providerData: { reasoning_content: 'other' } },
      { role: 'tool', content: '', results: [{ callId: 'a', name: 'stock', content: '3' }] },
    ] }))
    expect(sent[0]!.args.input).toEqual([
      { role: 'user', content: '¿hay pan?' }, { role: 'assistant', content: 'miro' },
      { type: 'function_call', call_id: 'a', name: 'stock', arguments: '{"q":"pan"}' }, { type: 'function_call_output', call_id: 'a', output: '3' },
    ])
  })

  it('rebuilds the calls when the reasoning came without its encrypted copy, unless OpenAI stored it', async () => {
    const bare = done([{ type: 'reasoning', id: 'rs_1', summary: [] }, call()])
    const { provider } = fake(bare)
    const r = await provider({ model: 'gpt-6.2-sol' }).generate(ask())
    expect(r.toolCalls).toEqual([{ id: 'call_1', name: 'stock', args: { q: 'pan' } }])
    expect(r).not.toHaveProperty('providerData')
    expect(await provider({ model: 'gpt-6.2-sol', extraBody: { store: true } }).generate(ask())).toHaveProperty('providerData')
  })

  it('keeps progress notes out of the final text, unless there is nothing else', async () => {
    const { provider } = fake(done([text('Un momento…', { phase: 'commentary' }), text('Hay 12.', { phase: 'final_answer' })]), done([text('Un momento…', { phase: 'commentary' })]), done([text('A'), text('B')]))
    const p = provider({ model: 'gpt-6.3-astra' })
    expect([(await p.generate(ask())).text, (await p.generate(ask())).text, (await p.generate(ask())).text]).toEqual(['Hay 12.', 'Un momento…', 'A\n\nB'])
  })

  it('a call cut off by the token cap is not run, and is not replayed as it came', async () => {
    const cut = done([{ type: 'reasoning', id: 'rs_1', summary: [] }, call({ status: 'incomplete', arguments: '{"q":"pa' })], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })
    const { provider, sent } = fake(cut, done([text('perdona')]))
    const p = provider({ model: 'gpt-6.2-sol' })
    let ran = 0
    const r = await runToolLoop({
      tools: { stock: { description: 'Stock', schema: TOOL.parameters, handler: () => { ran++; return '12' } } },
      generate: (input) => p.generate(input), base: {}, messages: ASK,
    })
    expect({ ran, truncated: r.truncatedToolCalls, text: r.text }).toEqual({ ran: 0, truncated: 1, text: 'perdona' })
    const replay = (sent[1]!.args.input as Json[]).slice(1)
    expect(replay.map((i) => i.type)).toEqual(['function_call', 'function_call_output'])
    expect(() => JSON.parse(String(replay[0]!.arguments)) as unknown).not.toThrow()
  })

  it('reports refusals, content filters and failures', async () => {
    const { provider } = fake(
      done([{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }] }]),
      done([], { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }),
      done([], { status: 'failed', error: { code: 'server_error', message: 'boom' } }),
      { error: { message: 'upstream down' } },
    )
    const p = provider({ model: 'gpt-6.2-sol' })
    expect(await p.generate(ask())).toMatchObject({ text: '', stopReason: 'refusal' })
    expect(await p.generate(ask())).toMatchObject({ text: '', stopReason: 'content_filter' })
    await expect(p.generate(ask())).rejects.toThrow('openai: boom')
    await expect(p.generate(ask())).rejects.toThrow('openai: upstream down')
  })
})

describe('streaming on Responses', () => {
  const events = (...list: Json[]) => (async function* () { yield* list })()
  const delta = (t: string, id = 'a') => ({ type: 'response.output_text.delta', item_id: id, delta: t })
  const added = (id: string, phase: string) => ({ type: 'response.output_item.added', item: { type: 'message', id, phase } })
  async function read(stream: unknown, signal?: AbortSignal) {
    let end: unknown
    let out = ''
    const { provider, sent } = fake(stream)
    for await (const t of provider({ model: 'gpt-6.2-sol' }, { api: 'responses' }).stream(ask({ onStreamEnd: (e) => { end = e }, ...(signal ? { signal } : {}) }))) out += t
    return { out, end, args: sent[0]!.args }
  }

  it('yields the text, never the progress notes or the tools, and reports how it ended', async () => {
    const r = await read(events(
      added('n', 'commentary'), delta('Un momento…', 'n'), added('a', 'final_answer'), delta('Ho'), delta('la'),
      { type: 'response.completed', response: done([], { usage: { input_tokens: 5, output_tokens: 2 } }) },
    ))
    expect(r).toMatchObject({ out: 'Hola', end: { stopReason: 'completed', usage: { input: 5, output: 2 } }, args: { stream: true } })
    expect(r.args).not.toHaveProperty('tools')
  })

  it('separates two messages, like the whole answer does', async () => {
    expect((await read(events(delta('A', 'a'), delta('B', 'b'), { type: 'response.completed', response: done([]) }))).out).toBe('A\n\nB')
  })

  it('yields the notes when there is no other text', async () => {
    expect((await read(events(added('n', 'commentary'), delta('Un momento…', 'n'), { type: 'response.completed', response: done([]) }))).out).toBe('Un momento…')
  })

  it('reports refusals and truncation, and fails when the response fails', async () => {
    expect((await read(events({ type: 'response.refusal.delta', delta: 'no' }, { type: 'response.completed', response: done([]) }))).end).toMatchObject({ stopReason: 'refusal' })
    expect((await read(events(delta('Ho'), { type: 'response.incomplete', response: done([], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }) }))).end).toMatchObject({ stopReason: 'max_output_tokens' })
    await expect(read(events(delta('Ho'), { type: 'response.failed', response: done([], { status: 'failed', error: { message: 'boom' } }) }))).rejects.toThrow('openai: boom')
    await expect(read(events({ type: 'error', message: 'overloaded' }))).rejects.toThrow('openai: overloaded')
    await expect(read(events(delta('Ho')))).rejects.toThrow(/openai: .*ended/)
  })

  it('an aborted stream rejects instead of reporting an end', async () => {
    const ctrl = new AbortController()
    ctrl.abort(new Error('stopped'))
    await expect(read(events(delta('Ho'), { type: 'response.completed', response: done([]) }), ctrl.signal)).rejects.toThrow('stopped')
  })
})

describe('the real SDK against a server with the documented rules', () => {
  let api: FakeApis
  beforeAll(async () => { api = await startFakeApis() })
  afterAll(async () => { await api.close() })

  it.each([['7.x (current)', OpenAI], ['6.48 (oldest accepted)', OpenAIV6]] as const)('openai %s: GPT-6.3 runs a tool and streams', async (_v, Sdk) => {
    api.requests.length = 0
    const sdk = new Sdk({ apiKey: 'test-key', baseURL: `${api.base}/v1`, maxRetries: 0 }) as unknown as OpenAILike
    const p = new OpenAIProvider(sdk, { model: 'gpt-6.3-astra' })
    const r = await runToolLoop({
      tools: { stock: { description: 'Stock', schema: TOOL.parameters, handler: () => '12' } },
      generate: (input) => p.generate(input), base: { system: 'S' }, messages: ASK,
    })
    expect(r.text).toBe('tool said 12')
    expect(api.requests.map((q) => q.url)).toEqual(['/v1/responses', '/v1/responses'])

    let out = ''
    let end: string | undefined
    for await (const t of new OpenAIProvider(sdk, { model: 'gpt-6.3-astra' }, { api: 'responses' }).stream({ messages: ASK, onStreamEnd: (e) => { end = e.stopReason } })) out += t
    expect({ out, end }).toEqual({ out: 'Hola responses', end: 'completed' })

    // What used to happen: OpenAI refuses the same request on Chat Completions.
    await expect(new OpenAIProvider(sdk, { model: 'gpt-6.3-astra' }, { api: 'chat' }).generate(ask())).rejects.toThrow(/v1\/responses/)
  })

  it('aiPlugin answers a chat with a tool through `api: responses` on a proxy', async () => {
    api.requests.length = 0
    const t = await createTestBot()
    t.bot.plug(aiPlugin({
      provider: 'openai', apiKey: 'test-key', baseUrl: `${api.base}/v1`, model: 'gpt-6.2-sol', api: 'responses',
      tools: { stock: { description: 'Stock', schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }, handler: () => '12' } },
    }))
    await t.chat.send('¿hay pan?')
    await t.chat.expectReply('tool said 12', 5000)
    await t.bot.stop()
    expect(api.requests.map((q) => q.url)).toEqual(['/v1/responses', '/v1/responses'])
  })
})
