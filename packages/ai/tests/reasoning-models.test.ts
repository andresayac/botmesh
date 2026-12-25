/** Presets on current models: reasoning settings, and `reasoning_content` kept inside the tool loop. */
import { describe, expect, it, vi } from 'vitest'
import { assertAIConfig } from '../src/config.js'
import { OpenAIProvider, type OpenAIChatCompletion, type OpenAILike } from '../src/providers/openai.js'
import { PRESETS, presetExtraBody } from '../src/providers/presets.js'

type Args = Record<string, unknown> & { messages: Array<Record<string, unknown>> }
const TOOL = { name: 'stock', description: 'Stock', parameters: { type: 'object', properties: {} } }
const ASK = [{ role: 'user' as const, content: 'x' }]

const answer = (message: Record<string, unknown>) => ({ model: 'm', choices: [{ message }] }) as unknown as OpenAIChatCompletion
const toolCall = (extra: Record<string, unknown> = {}) =>
  answer({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'stock', arguments: '{}' } }], ...extra })

function fake(...completions: OpenAIChatCompletion[]) {
  const calls: Args[] = []
  const create = vi.fn(async (args: Record<string, unknown>) => {
    calls.push(structuredClone(args) as Args)
    return completions[Math.min(calls.length, completions.length) - 1]!
  })
  return { client: { chat: { completions: { create } } } as OpenAILike, calls }
}

describe('OpenAIProvider — reasoning_content', () => {
  it('is sent back with the tool results (DeepSeek answers 400 without it)', async () => {
    const { client, calls } = fake(toolCall({ reasoning_content: 'R1' }), answer({ content: 'done' }))
    const provider = new OpenAIProvider(client, { model: 'm' })
    const first = await provider.generate({ messages: ASK, tools: [TOOL] })
    await provider.generate({
      messages: [...ASK,
        { role: 'assistant', content: first.text ?? '', toolCalls: first.toolCalls, providerData: first.providerData },
        { role: 'tool', content: '', results: [{ callId: 'c1', name: 'stock', content: '3' }] }],
      tools: [TOOL],
    })
    expect(calls[1]!.messages[1]).toMatchObject({ role: 'assistant', reasoning_content: 'R1', tool_calls: [{ id: 'c1' }] })
  })

  it('is not invented for servers that do not send it', async () => {
    const { client } = fake(toolCall())
    const r = await new OpenAIProvider(client, { model: 'm' }).generate({ messages: ASK, tools: [TOOL] })
    expect(r).not.toHaveProperty('providerData')
  })

  it("ignores another provider's native content", async () => {
    const { client, calls } = fake(answer({ content: 'ok' }))
    await new OpenAIProvider(client, { model: 'm' }).generate({
      messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'stock', args: {} }], providerData: [{ type: 'thinking' }] }],
    })
    expect(calls[0]!.messages[0]).not.toHaveProperty('reasoning_content')
  })
})

describe('extra request fields', () => {
  it('each preset tames the reasoning of its default model', () => {
    expect(presetExtraBody('deepseek', PRESETS.deepseek.model)).toEqual({ thinking: { type: 'disabled' } })
    expect(presetExtraBody('qwen', PRESETS.qwen.model)).toEqual({ enable_thinking: false })
    expect(presetExtraBody('kimi', PRESETS.kimi.model)).toEqual({ reasoning_effort: 'low' })
    expect(presetExtraBody('groq', PRESETS.groq.model)).toEqual({ reasoning_effort: 'low' })
    expect(presetExtraBody('together', PRESETS.together.model)).toEqual({ reasoning: { enabled: false } })
    expect(presetExtraBody('mistral', PRESETS.mistral.model)).toBeUndefined()
  })

  it('other models of a preset get none, except on DeepSeek, whose API has one switch for all', () => {
    expect(presetExtraBody('qwen', 'qwen3.7-max')).toBeUndefined()
    expect(presetExtraBody('groq', 'qwen/qwen3.8-27b')).toBeUndefined()
    expect(presetExtraBody('deepseek', 'deepseek-v4-pro')).toEqual({ thinking: { type: 'disabled' } })
  })

  it('go in the body of generate() and stream(), chosen by the model of the call; `extraBody` wins', async () => {
    const { client, calls } = fake(answer({ content: 'ok' }))
    const provider = new OpenAIProvider(client, { model: 'a', extraBody: { mine: 1, model: 'hijack' } }, { extraBody: (m) => (m === 'a' ? { theirs: 1, mine: 0 } : undefined) })
    await provider.generate({ messages: ASK })
    await provider.generate({ messages: ASK, model: 'b' })
    expect(calls[0]).toMatchObject({ model: 'a', theirs: 1, mine: 1 })
    expect(calls[1]).toMatchObject({ model: 'b', mine: 1 })
    expect(calls[1]).not.toHaveProperty('theirs')
  })

  it('extraBody must be an object', () => {
    expect(() => assertAIConfig({ extraBody: 'x' as never })).toThrow(/extraBody/)
    expect(() => assertAIConfig({ extraBody: [] as never })).toThrow(/extraBody/)
    expect(() => assertAIConfig({ extraBody: { a: 1 } })).not.toThrow()
  })
})

describe('preset models', () => {
  it('none is retired or deprecated upstream (checked 2026-12-25)', () => {
    expect(Object.fromEntries(Object.entries(PRESETS).map(([name, p]) => [name, p.model]))).toEqual({
      deepseek: 'deepseek-flash',
      qwen: 'qwen3.7-plus',
      glm: 'glm-5.3',
      kimi: 'kimi-k3.2-flash',
      groq: 'openai/gpt-oss-120b',
      openrouter: 'openrouter/auto',
      mistral: 'mistral-small-latest',
      grok: 'grok-4.7',
      together: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
    })
  })
})

