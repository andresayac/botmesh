import { describe, expect, it } from 'vitest'
import { TwilioProvider } from '../src/TwilioProvider.js'

describe('TwilioProvider — configuration errors are actionable', () => {
  const base = { accountSid: 'AC1', authToken: 'tok', webhookUrl: 'https://bot.example.com/hook' }
  it('rejects a whatsappFrom without the whatsapp: prefix (Twilio would send an SMS pair and fail)', () => {
    expect(() => new TwilioProvider({ ...base, whatsappFrom: '+14155238886' })).toThrow(/whatsappFrom.*'whatsapp:\+14155238886'/)
    expect(() => new TwilioProvider({ ...base, whatsappFrom: 'whatsapp:+14155238886' })).not.toThrow()
  })
  it('rejects a webhookUrl that is not an absolute http(s) URL', () => {
    expect(() => new TwilioProvider({ ...base, webhookUrl: '/twilio/webhook' })).toThrow(/webhookUrl.*absolute/)
  })
})

describe('TwilioProvider — `baseUrl` and `apiBaseUrl` are one option', () => {
  const base = { accountSid: 'AC1', authToken: 'tok', webhookUrl: 'https://bot.example.com/hook' }
  const url = (over: object) => (new TwilioProvider({ ...base, ...over }) as unknown as { config: { apiBaseUrl: string } }).config.apiBaseUrl
  it('accepts either and rejects two different values', () => {
    expect(url({ baseUrl: 'https://p.test' })).toBe('https://p.test')
    expect(url({ apiBaseUrl: 'https://p.test' })).toBe('https://p.test')
    expect(url({})).toBe('https://api.twilio.com')
    expect(() => url({ baseUrl: 'https://a.test', apiBaseUrl: 'https://b.test' })).toThrow(TypeError)
  })
})
