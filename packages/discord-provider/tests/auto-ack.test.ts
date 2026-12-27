/**
 * Interaction auto-acknowledgement: Discord fails an interaction the bot does not answer
 * within ~3 s, so the provider defers it on its own when no handler acknowledged it in
 * time (`autoAcknowledgeMs`), and a late `ctx.acknowledge(text)` still shows its text.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import pino from 'pino'
import { Bot, type MessageContext } from '@botmesh/core'
import { DiscordProvider } from '../src/DiscordProvider.js'
import { fakeSocketFactory, wait } from './_fakeSocket.js'

interface Call { url: string; body: unknown; method?: string }
function stubRest(): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), method: init.method, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body })
    return new Response(JSON.stringify({ id: `OUT${calls.length}` }), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
  return calls
}
afterEach(() => { vi.unstubAllGlobals() })

const hello = { op: 10, d: { heartbeat_interval: 45_000 } }
const ready = { op: 0, s: 1, t: 'READY', d: { session_id: 'S1', resume_gateway_url: 'wss://resume.discord.gg', user: { id: 'BOT' } } }
const click = (id: string, type = 3, data: Record<string, unknown> = { component_type: 2, custom_id: 'confirm' }) => ({
  op: 0, s: 50, t: 'INTERACTION_CREATE',
  d: { id, token: `tok-${id}`, type, channel_id: 'C1', guild_id: 'G1', member: { user: { id: 'U1' } }, data, message: { id: 'M1' } },
})
const callbacks = (calls: Call[]) => calls.filter((c) => c.url.includes('/callback'))

async function setup(extra: Record<string, unknown> = {}) {
  const calls = stubRest()
  const { sockets, factory } = fakeSocketFactory()
  const provider = new DiscordProvider({ token: 'TOKEN', appId: 'APP', socketFactory: factory, logger: pino({ level: 'silent' }), ...extra })
  const bot = new Bot({ provider })
  return { calls, sockets, provider, bot }
}

describe('Discord interaction auto-acknowledgement', () => {
  it('defers a component interaction no handler acknowledged (type 6)', async () => {
    const { calls, sockets, bot } = await setup({ autoAcknowledgeMs: 30 })
    bot.when('confirm', async () => { /* slow handler that never acknowledges */ })
    await bot.start()
    try {
      sockets[0].serverSend(hello); sockets[0].serverSend(ready)
      sockets[0].serverSend(click('1234567890123456789'))
      await wait(80)
      expect(callbacks(calls)).toMatchObject([{ url: 'https://discord.com/api/v10/interactions/1234567890123456789/tok-1234567890123456789/callback', body: { type: 6 } }])
    } finally { await bot.stop() }
  })

  it('defers a slash command with "thinking" (type 5)', async () => {
    const { calls, sockets, bot } = await setup({ autoAcknowledgeMs: 30 })
    await bot.start()
    try {
      sockets[0].serverSend(hello); sockets[0].serverSend(ready)
      sockets[0].serverSend(click('1234567890123456790', 2, { name: 'menu' }))
      await wait(80)
      expect(callbacks(calls).map((c) => c.body)).toEqual([{ type: 5 }])
    } finally { await bot.stop() }
  })

  it('does not ack twice when the handler acknowledged in time', async () => {
    const { calls, sockets, bot } = await setup({ autoAcknowledgeMs: 40 })
    bot.when('confirm', async (ctx) => { await ctx.acknowledge?.() })
    await bot.start()
    try {
      sockets[0].serverSend(hello); sockets[0].serverSend(ready)
      sockets[0].serverSend(click('1234567890123456791'))
      await wait(100)
      expect(callbacks(calls)).toHaveLength(1)
    } finally { await bot.stop() }
  })

  it('a late acknowledge(text) after the auto-defer posts the text as a followup', async () => {
    const { calls, sockets, bot } = await setup({ autoAcknowledgeMs: 20 })
    bot.when('confirm', async (ctx) => { await wait(60); await ctx.acknowledge?.('Listo') })
    await bot.start()
    try {
      sockets[0].serverSend(hello); sockets[0].serverSend(ready)
      sockets[0].serverSend(click('1234567890123456792'))
      await wait(150)
      expect(callbacks(calls)).toHaveLength(1)
      const followup = calls.find((c) => c.url === 'https://discord.com/api/v10/webhooks/APP/tok-1234567890123456792')
      expect(followup?.body).toEqual({ content: 'Listo', allowed_mentions: { parse: ['users'] } })
    } finally { await bot.stop() }
  })

  it('without appId, a late acknowledge(text) uses the application id from READY', async () => {
    const { calls, sockets, bot } = await setup({ autoAcknowledgeMs: 20, appId: undefined })
    bot.when('confirm', async (ctx) => { await wait(60); await ctx.acknowledge?.('Listo') })
    await bot.start()
    try {
      sockets[0].serverSend(hello)
      sockets[0].serverSend({ ...ready, d: { ...ready.d, application: { id: '987654321098765432' } } })
      sockets[0].serverSend(click('1234567890123456795'))
      await wait(150)
      const followup = calls.find((c) => c.url === 'https://discord.com/api/v10/webhooks/987654321098765432/tok-1234567890123456795')
      expect(followup?.body).toEqual({ content: 'Listo', allowed_mentions: { parse: ['users'] } })
    } finally { await bot.stop() }
  })

  it('without appId, the application id of the interaction itself is used', async () => {
    const { calls, sockets, bot } = await setup({ autoAcknowledgeMs: 20, appId: undefined })
    bot.when('confirm', async (ctx) => { await wait(60); await ctx.acknowledge?.('Listo') })
    await bot.start()
    try {
      sockets[0].serverSend(hello); sockets[0].serverSend(ready)
      const event = click('1234567890123456796')
      sockets[0].serverSend({ ...event, d: { ...event.d, application_id: '987654321098765433' } })
      await wait(150)
      expect(calls.some((c) => c.url === 'https://discord.com/api/v10/webhooks/987654321098765433/tok-1234567890123456796')).toBe(true)
    } finally { await bot.stop() }
  })

  it('a late acknowledge(text) that cannot be delivered rejects instead of dropping the text', async () => {
    const { sockets, provider } = await setup({ autoAcknowledgeMs: 20, appId: undefined })
    let seen: string | undefined
    provider.onEvent((e) => { if (e.kind === 'interaction') seen = e.interaction.interactionId })
    await provider.start()
    try {
      sockets[0].serverSend(hello); sockets[0].serverSend(ready)
      sockets[0].serverSend(click('1234567890123456797'))
      await wait(60)
      expect(seen).toBeDefined()
      await expect(provider.acknowledgeInteraction(seen!, { text: 'Listo' })).rejects.toThrow(/appId/)
      // A plain acknowledge (no text) after the auto-defer is still a no-op.
      await expect(provider.acknowledgeInteraction(seen!)).resolves.toBeUndefined()
    } finally { await provider.stop() }
  })

  describe('the "thinking" reply of a deferred command', () => {
    const sends = (calls: Call[]) => calls.filter((c) => !c.url.includes('/callback')).map((c) => [c.method, c.url.replace('https://discord.com/api/v10/', ''), (c.body as { content?: string }).content])
    async function run(handler: (ctx: MessageContext) => Promise<unknown>, extra: Record<string, unknown> = {}, type = 2, before?: () => void) {
      // A current id: its timestamp sets the deadline, and the core does not ack past it.
      const id = String((BigInt(Date.now()) - 1_420_070_400_000n) << 22n)
      const { calls, sockets, bot } = await setup(extra)
      before?.()
      bot.when(type === 3 ? 'confirm' : 'menu', async (ctx) => { await handler(ctx) })
      await bot.start()
      try {
        sockets[0].serverSend(hello); sockets[0].serverSend(ready)
        sockets[0].serverSend(click(id, type, type === 3 ? undefined : { name: 'menu' }))
        await wait(120)
        return sends(calls).map(([m, url, text]) => [m, url!.replace(`tok-${id}`, '<token>'), text])
      } finally { await bot.stop() }
    }

    it('is replaced by the first message; the next ones go to the channel', async () => {
      expect(await run(async (ctx) => { await ctx.reply('uno'); await ctx.say('dos') })).toEqual([
        ['PATCH', 'webhooks/APP/<token>/messages/@original', 'uno'],
        ['POST', 'channels/C1/messages', 'dos'],
      ])
    })

    it('is replaced after the provider deferred on its own, also by a late acknowledge(text)', async () => {
      expect(await run(async (ctx) => { await wait(50); await ctx.say('uno') }, { autoAcknowledgeMs: 20 })).toEqual([
        ['PATCH', 'webhooks/APP/<token>/messages/@original', 'uno'],
      ])
      vi.unstubAllGlobals()
      expect(await run(async (ctx) => { await wait(50); await ctx.acknowledge?.('listo') }, { autoAcknowledgeMs: 20 })).toEqual([
        ['PATCH', 'webhooks/APP/<token>/messages/@original', 'listo'],
      ])
    })

    it('does not exist for a component or an immediate text answer', async () => {
      expect(await run((ctx) => ctx.say('uno'), {}, 3)).toEqual([['POST', 'channels/C1/messages', 'uno']])
      vi.unstubAllGlobals()
      expect(await run(async (ctx) => { await ctx.acknowledge?.('ya'); await ctx.say('uno') })).toEqual([['POST', 'channels/C1/messages', 'uno']])
    })

    it.each([[404, 'webhook'], [401, 'webhook'], [500, 'callback']])('a message still reaches the channel when Discord answers %i to the %s', async (status, what) => {
      const failing = () => {
        const real = globalThis.fetch
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
          const res = await real(url, init)
          return (what === 'callback' ? String(url).includes('/callback') : String(url).includes('@original')) ? new Response('{}', { status }) : res
        })
      }
      const out = await run((ctx) => ctx.say('uno'), {}, 2, failing)
      expect(out.at(-1)).toEqual(['POST', 'channels/C1/messages', 'uno'])
      expect(out.filter((c) => c[0] === 'POST')).toHaveLength(1)
    })
  })

  it('autoAcknowledgeMs: false turns it off; invalid values are rejected', async () => {
    const { calls, sockets, bot } = await setup({ autoAcknowledgeMs: false })
    await bot.start()
    try {
      sockets[0].serverSend(hello); sockets[0].serverSend(ready)
      sockets[0].serverSend(click('1234567890123456793'))
      await wait(60)
      expect(callbacks(calls)).toHaveLength(0)
    } finally { await bot.stop() }
    expect(() => new DiscordProvider({ token: 'T', autoAcknowledgeMs: 3000 })).toThrow(/autoAcknowledgeMs/)
    expect(() => new DiscordProvider({ token: 'T', autoAcknowledgeMs: -1 })).toThrow(/autoAcknowledgeMs/)
  })

  it('stop() cancels pending auto-acks', async () => {
    const { calls, sockets, bot } = await setup({ autoAcknowledgeMs: 40 })
    await bot.start()
    sockets[0].serverSend(hello); sockets[0].serverSend(ready)
    sockets[0].serverSend(click('1234567890123456794'))
    await bot.stop()
    await wait(80)
    expect(callbacks(calls)).toHaveLength(0)
  })
})
