import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bot, ProviderError } from '@botmesh/core'
import { CloudAPIProvider, type CloudAPIProviderConfig } from '@botmesh/meta'
import pino from 'pino'
import { WhatsAppSimulator, serveWebhooks, type BotIngress } from '../src/index.js'

const silent = pino({ level: 'silent' })
const TO = '573001112233'

describe('marketing templates over real HTTP', () => {
  let sim: WhatsAppSimulator
  let bot: Bot
  let ingress: BotIngress

  const start = async (config: Partial<CloudAPIProviderConfig>): Promise<CloudAPIProvider> => {
    const provider = new CloudAPIProvider({ ...sim.providerConfig(), logger: silent, ...config })
    bot = new Bot({ provider, logger: silent })
    ingress = await serveWebhooks([{ path: '/webhook', provider }])
    sim.setWebhook(ingress.webhook('/webhook'))
    await bot.start()
    return provider
  }
  const send = (name: string, language = 'es') => bot.send(TO, { kind: 'template', name, language })
  /** The last path segment of every template request, in order. */
  const paths = (): string[] => sim.requests.map((r) => r.path.split('/').at(-1)!)

  beforeEach(async () => {
    sim = new WhatsAppSimulator({
      templates: [
        // More than one page of names that contain "promo" before the one the bot sends.
        ...Array.from({ length: 120 }, (_, i) => ({ name: `promo_${i}`, language: 'es', category: 'UTILITY' as const })),
        { name: 'promo', language: 'es', category: 'MARKETING' },
        { name: 'pedido', language: 'es', category: 'UTILITY' },
      ],
    })
    await sim.start()
  })
  afterEach(async () => {
    await bot.stop()
    await ingress.close()
    await sim.stop()
  })

  it('reads the categories from Meta and splits the templates between both endpoints', async () => {
    await start({ marketingMessages: true })
    await send('promo')
    await send('pedido')
    await send('promo')
    expect(paths()).toEqual([
      'message_templates', 'message_templates', 'marketing_messages',
      'message_templates', 'messages',
      'marketing_messages',
    ])
    expect(sim.outbox.map((o) => o.template?.name)).toEqual(['promo', 'pedido', 'promo'])
    expect(sim.issues()).toEqual([])
  })

  it('without the option, a marketing template on /messages is refused with a message that says what to do', async () => {
    sim.marketingOnMessages = false
    await start({})
    const err: unknown = await send('promo').then(() => undefined, (e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderError)
    expect((err as Error).message).toMatch(/131063.*marketingMessages/)
    expect(paths()).toEqual(['messages'])
  })

  it('recovers when the configured category is wrong, in both directions', async () => {
    sim.marketingOnMessages = false
    await start({ marketingMessages: { categories: { promo: 'UTILITY', pedido: 'MARKETING' } } })
    await send('promo')
    await send('pedido')
    expect(paths()).toEqual(['messages', 'marketing_messages', 'marketing_messages', 'messages'])
    sim.requests.length = 0
    await send('promo')
    await send('pedido')
    expect(paths()).toEqual(['marketing_messages', 'messages'])
    expect(sim.outbox).toHaveLength(4)
  })

  it('follows a category change that Meta reports through the webhook', async () => {
    await start({ marketingMessages: true })
    await send('pedido')
    const [delivery] = await sim.changeTemplateCategory('pedido', 'es', 'MARKETING')
    expect(delivery).toMatchObject({ status: 200, ok: true })
    sim.requests.length = 0
    await send('pedido')
    expect(paths()).toEqual(['marketing_messages'])
  })

  it('counts the price of a marketing message with the marketing rate', async () => {
    const provider = await start({ marketingMessages: true, usage: { rates: { marketing: 0.05 } } })
    const result = await send('promo')
    await sim.status(result.ref.id, 'delivered')
    expect(provider.usage!.forChat(TO)).toMatchObject({ messages: 1, billable: 1, estimatedCost: 0.05 })
    expect(sim.issues()).toEqual([])
  })
})
