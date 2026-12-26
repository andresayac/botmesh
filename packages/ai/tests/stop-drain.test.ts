/** `bot.stop()` with a model call in progress: the drain lets it answer; an aborted turn is answered after the restart. */
import { describe, expect, it } from 'vitest'
import { Bot, MemoryDurability } from '@botmesh/core'
import { MockProvider } from '@botmesh/core/testing'
import { aiPlugin } from '../src/index.js'
import type { AIProvider, GenerateInput } from '../src/index.js'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** A model that takes `delay` ms and honours the abort signal. */
class SlowModel implements AIProvider {
  readonly name = 'slow'
  calls = 0
  constructor(public delay: number) {}
  private wait(input: GenerateInput): Promise<void> {
    this.calls++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, this.delay)
      input.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
    })
  }
  async generate(input: GenerateInput) { await this.wait(input); return { text: 'respuesta', model: 'slow', usage: { input: 0, output: 0 } } }
  async *stream(input: GenerateInput) { await this.wait(input); yield 'respuesta' }
}

const texts = (p: MockProvider) => p.outbox.map((o) => (o.content as { text?: string }).text)

describe.each([{ stream: false }, { stream: true }])('stop() during an autoreply (stream: $stream)', ({ stream }) => {
  function make(delay: number) {
    const provider = new MockProvider()
    const model = new SlowModel(delay)
    const bot = new Bot({ provider, durability: { journal: new MemoryDurability() } })
    bot.plug(aiPlugin({ instance: model, stream, humanizeTyping: false } as never))
    return { provider, model, bot }
  }

  it('the drain waits for the answer', async () => {
    const { provider, bot } = make(60)
    await bot.start()
    provider.incoming('hola')
    await sleep(20)
    await bot.stop({ drain: true, timeout: '5s' })
    expect(texts(provider)).toEqual(['respuesta'])
  })

  it.each([{ drain: false }, { drain: true }])('a turn cut short is answered after the restart ($drain)', async ({ drain }) => {
    const { provider, model, bot } = make(60_000)
    await bot.start()
    provider.incoming('hola')
    await sleep(20)
    await bot.stop({ drain, timeout: 30 })
    expect(texts(provider)).toEqual([])
    model.delay = 1
    await bot.start()
    await sleep(80)
    expect(texts(provider)).toEqual(['respuesta'])
    await bot.stop()
  })
})
