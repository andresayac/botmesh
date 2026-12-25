/** OpenAI turns off its speech models in 2027: whoever uses them must find out before that, in the log. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestBot } from '@botmesh/core/testing'
import { voicePlugin, type VoicePluginConfig } from '../src/index.js'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }) })
afterEach(() => { vi.useRealTimers() })

async function notices(now: string, config: VoicePluginConfig): Promise<Array<[string, string]>> {
  vi.setSystemTime(new Date(now))
  const logged: Array<[string, string]> = []
  const log = (level: string) => (...args: unknown[]) => {
    const text = args.map(String).join(' ')
    if (text.includes('OpenAI')) logged.push([level, text])
  }
  const logger = { debug() {}, info() {}, warn: log('warn'), error: log('error'), child() { return logger } }
  const { bot } = await createTestBot({ logger: logger as never })
  bot.plug(voicePlugin(config))
  await bot.stop()
  return logged
}

describe('voicePlugin — OpenAI models with a shutdown date', () => {
  it('warns about the default TTS model and the old STT ones, with the date and the alternative', async () => {
    const logged = await notices('2026-12-25', { tts: { provider: 'openai', apiKey: 'k' }, stt: { provider: 'openai', apiKey: 'k', model: 'whisper-1' } })
    expect(logged.map(([level]) => level)).toEqual(['warn', 'warn'])
    expect(logged.map(([, text]) => text).join('\n')).toMatch(/whisper-1.*2027-02-26[\s\S]*gpt-4o-mini-tts.*2027-01-06.*elevenlabs/i)
  })

  it('does not warn about the default STT model', async () => {
    expect(await notices('2027-06-01', { stt: { provider: 'openai', apiKey: 'k' } })).toEqual([])
  })

  it('is an error once the date has passed', async () => {
    const logged = await notices('2027-01-06', { tts: { provider: 'openai', apiKey: 'k', model: 'tts-1' } })
    expect(logged.map(([level]) => level)).toEqual(['error'])
  })

  it('says nothing for compatible servers, other models, other services or own adapters', async () => {
    expect(await notices('2027-06-01', { tts: { provider: 'openai', apiKey: 'k', baseUrl: 'https://tts.example.com/v1' }, stt: { provider: 'openai', apiKey: 'k', baseUrl: 'https://api.groq.com/openai/v1' } })).toEqual([])
    expect(await notices('2027-06-01', { tts: { provider: 'openai', apiKey: 'k', model: 'future-tts' }, stt: { provider: 'deepgram', apiKey: 'k' } })).toEqual([])
    expect(await notices('2027-06-01', { tts: { name: 'mine', synthesize: async () => { throw new Error('unused') } } })).toEqual([])
  })
})
