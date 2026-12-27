/** A deferred command leaves a "thinking" reply: the context's first message must answer into it. */
import { describe, expect, it, vi } from 'vitest'
import { Bot } from '../src/core/Bot.js'
import { MockProvider } from '../src/testing/MockProvider.js'
import type { ChatId, MessageContext, OutboundContent, SendOptions, SendResult } from '../src/index.js'

class Recorder extends MockProvider {
  seen: Array<[text: string, interactionId: string | undefined]> = []
  failures = 0
  override async send(chatId: ChatId, content: OutboundContent, options?: SendOptions): Promise<SendResult> {
    this.seen.push([content.kind === 'text' ? content.text : content.kind, options?.interactionId])
    if (this.failures-- > 0) throw new Error('rejected')
    return super.send(chatId, content, options)
  }
}

async function run(kind: 'command' | 'modal' | 'button', handler: (ctx: MessageContext, bot: Bot) => Promise<unknown>, requiresAck = true, failures = 0) {
  const provider = new Recorder({ interactionsRequireAck: requiresAck })
  provider.failures = failures
  const bot = new Bot({ provider })
  const done = vi.fn()
  bot.when('menu', async (ctx) => { await handler(ctx, bot); done() })
  await bot.start()
  provider.interaction('menu', { kind })
  await vi.waitFor(() => expect(done).toHaveBeenCalled())
  await bot.stop()
  const id = provider.acks[0]?.interactionId
  return provider.seen.map(([text, i]) => [text, i === undefined ? 'chat' : i === id ? 'interaction' : i])
}
const two = async (ctx: MessageContext) => { await ctx.reply('uno'); await ctx.say('dos') }

describe('placeholder of a deferred interaction', () => {
  it.each(['command', 'modal'] as const)('%s: only the first message goes into the interaction', async (kind) => {
    expect(await run(kind, two)).toEqual([['uno', 'interaction'], ['dos', 'chat']])
  })

  it('a button, or a transport without the ack deadline, sends as always', async () => {
    expect(await run('button', two)).toEqual([['uno', 'chat'], ['dos', 'chat']])
    expect(await run('command', two, false)).toEqual([['uno', 'chat'], ['dos', 'chat']])
  })

  it('an acknowledgement with text leaves nothing to replace; one without text does', async () => {
    expect(await run('command', async (ctx) => { await ctx.acknowledge?.('ya'); await two(ctx) })).toEqual([['uno', 'chat'], ['dos', 'chat']])
    expect(await run('command', async (ctx) => { await ctx.acknowledge?.(); await two(ctx) })).toEqual([['uno', 'interaction'], ['dos', 'chat']])
  })

  it('messages to other chats and reactions do not take it', async () => {
    expect(await run('command', async (ctx, bot) => { await bot.send('otro', 'aviso'); await ctx.react('👍'); await ctx.say('uno') }))
      .toEqual([['aviso', 'chat'], ['reaction', 'chat'], ['uno', 'interaction']])
  })

  it('a rejected message leaves it for the next one', async () => {
    expect(await run('command', async (ctx) => { await ctx.say('uno').catch(() => {}); await ctx.say('dos') }, true, 1))
      .toEqual([['uno', 'interaction'], ['dos', 'interaction']])
  })
})
