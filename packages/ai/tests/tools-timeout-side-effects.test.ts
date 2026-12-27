/** A side-effecting tool that outlives its timeout may still do its work: it is never repeated blindly. */
import { describe, expect, it } from 'vitest'
import { MemoryStore } from '@botmesh/core'
import { AIClient } from '../src/AIClient.js'
import { ContextManager } from '../src/ContextManager.js'
import { MockAIProvider } from '../src/MockAIProvider.js'
import type { AITool, AIToolEvent } from '../src/tools/types.js'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A model that insists: it calls `pagar` in each of its first `times` steps of a turn, then answers with the last result. */
function setup(tool: Partial<AITool<unknown>> & Pick<AITool<unknown>, 'handler'>, times = 2, args: unknown = { monto: 50 }) {
  const events: string[] = []
  const provider = new MockAIProvider({
    reply: (input) => {
      const done = input.messages.length - 1 - input.messages.map((m) => m.role).lastIndexOf('user')
      const last = input.messages.at(-1)
      if (done / 2 >= times && last?.role === 'tool') return last.results[0]!.content
      return { toolCalls: [{ name: 'pagar', args }] }
    },
  })
  const client = new AIClient(provider, new ContextManager(new MemoryStore()), {
    tools: { pagar: { description: 'Cobra', timeoutMs: 20, ...tool } as AITool<unknown> },
    onToolEvent: (e: AIToolEvent) => { events.push(e.type) },
  })
  const ask = (chatKey?: string) => client.ask('paga', { ...(chatKey ? { chatKey } : {}), confirm: async () => 'approved' } as never)
  return { client, events, ask }
}

describe.each([['confirm', { confirm: true }], ['dedupe', { dedupe: 'args' as const }]])('timeout of a %s tool', (_name, kind) => {
  it.each([['with a chat', 'c1'], ['without one', undefined]])('does not start a second run while the first goes on (%s)', async (_n, chatKey) => {
    let runs = 0
    const { ask, events } = setup({ ...kind, handler: async () => { runs++; await wait(150); return 'pagado' } })
    expect(JSON.parse(String(await ask(chatKey)))).toMatchObject({ executed: false, reason: 'in_progress' })
    expect(runs).toBe(1)
    expect(events).toContain('tool.timeout')
    expect(events).toContain('tool.duplicate')
  })

  it('does not repeat it in the turn when the abort made it reject', async () => {
    let runs = 0
    const { ask } = setup({
      ...kind,
      handler: (_a, t) => { runs++; return new Promise((_, reject) => { t.signal.addEventListener('abort', () => reject(new Error('aborted'))) }) },
    })
    expect(JSON.parse(String(await ask('c1')))).toMatchObject({ executed: false, reason: 'outcome_unknown' })
    expect(runs).toBe(1)
  })

  it('tells the model the outcome is unknown', async () => {
    const { ask } = setup({ ...kind, handler: () => wait(60) }, 1)
    expect(await ask('c1')).toMatch(/timed out after 20ms\. Its outcome is unknown.*Do not call it again/s)
  })
})

describe('a late result', () => {
  it('counts as a run: the next turn gets the duplicate answer', async () => {
    let runs = 0
    const { ask } = setup({ dedupe: 'args', handler: async () => { runs++; await wait(60); return 'pagado' } }, 1)
    await ask('c1')
    await wait(80)
    expect(JSON.parse(String(await ask('c1')))).toMatchObject({ reason: 'duplicate', previous: { result: 'pagado' } })
    expect(runs).toBe(1)
  })

  it('that reports an error did nothing: it can run again', async () => {
    let runs = 0
    const { ask } = setup({ dedupe: 'args', handler: async () => { runs++; await wait(40); return { error: 'sin saldo' } } }, 1)
    await ask('c1')
    await wait(60)
    await ask('c1')
    expect(runs).toBe(2)
  })
})

describe('what does not change', () => {
  it('a confirm tool that failed late runs again in a later turn, once the user confirms it', async () => {
    let runs = 0
    const { ask } = setup({ confirm: true, handler: (_a, t) => { runs++; return new Promise((_, reject) => { t.signal.addEventListener('abort', () => reject(new Error('x'))) }) } }, 1)
    await ask('c1')
    await ask('c1')
    expect(runs).toBe(2)
  })

  it('a tool without side effects can be retried', async () => {
    let runs = 0
    const { ask } = setup({ handler: async () => { runs++; await wait(60) } })
    expect(await ask('c1')).toBe('Error: Tool "pagar" timed out after 20ms')
    expect(runs).toBe(2)
  })
})
