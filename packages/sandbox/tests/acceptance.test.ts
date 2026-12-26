/** Every webhook channel answers 503 when the bot could not record a message, over real HTTP. */
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore } from '@botmesh/core'
import { GoHighLevelProvider } from '@botmesh/gohighlevel'
import { GupshupProvider } from '@botmesh/gupshup'
import { InstagramProvider } from '@botmesh/instagram'
import { MessengerProvider } from '@botmesh/messenger'
import { CloudAPIProvider } from '@botmesh/meta'
import { TelegramProvider } from '@botmesh/telegram'
import { TikTokProvider } from '@botmesh/tiktok'
import { TwilioProvider } from '@botmesh/twilio'
import {
  GoHighLevelSimulator, GupshupSimulator, InstagramSimulator, MessengerSimulator, TelegramSimulator, TikTokSimulator,
  TwilioSimulator, WhatsAppSimulator, startHarness, type HarnessOptions,
} from '../src/index.js'
import { silent } from './_bot.js'

class FlakyStore extends MemoryStore {
  down = false
  override async saveMessage(...args: Parameters<MemoryStore['saveMessage']>): Promise<void> {
    if (this.down) throw new Error('store down')
    return super.saveMessage(...args)
  }
}

const logger = silent
const onBot = () => undefined
type Started = { sim: { sendText(text: string): Promise<{ deliveries: Array<{ status: number }> }> }; bot: { on(e: 'error', l: () => void): unknown }; stop(): Promise<void> }
const channels: Record<string, (o: HarnessOptions) => Promise<unknown>> = {
  whatsapp: (o) => startHarness(new WhatsAppSimulator(), (s) => new CloudAPIProvider({ ...s.providerConfig(), logger }), onBot, o),
  messenger: (o) => startHarness(new MessengerSimulator(), (s) => new MessengerProvider({ ...s.providerConfig(), logger }), onBot, o),
  instagram: (o) => startHarness(new InstagramSimulator(), (s) => new InstagramProvider({ ...s.providerConfig(), logger }), onBot, o),
  telegram: (o) => startHarness(new TelegramSimulator(), (s) => new TelegramProvider({ ...s.providerConfig('webhook'), logger }), onBot, { ...o, body: 'text' }),
  twilio: (o) => startHarness(new TwilioSimulator(), (s, ctx) => new TwilioProvider({ ...s.providerConfig(ctx.webhookUrl), logger }), onBot, o),
  gupshup: (o) => startHarness(new GupshupSimulator(), (s) => new GupshupProvider({ ...s.providerConfig(), logger }), onBot, o),
  gohighlevel: (o) => startHarness(new GoHighLevelSimulator(), (s) => new GoHighLevelProvider({ ...s.providerConfig(), logger }), onBot, o),
  tiktok: (o) => startHarness(new TikTokSimulator(), (s) => new TikTokProvider({ ...s.providerConfig(), logger }), onBot, o),
}

let h: Started | undefined
afterEach(async () => { await h?.stop(); h = undefined })

describe('webhook acceptance', () => {
  it.each(Object.keys(channels))('%s: 503 while the store is down, 200 once it is back', async (name) => {
    const store = new FlakyStore()
    h = await channels[name]!({ bot: { logger: silent, store } }) as Started
    h.bot.on('error', () => {})
    store.down = true
    expect((await h.sim.sendText('uno')).deliveries[0]!.status).toBe(503)
    store.down = false
    expect((await h.sim.sendText('dos')).deliveries[0]!.status).toBe(200)
  })
})
