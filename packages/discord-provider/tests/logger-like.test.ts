/**
 * `logger` takes any core `LoggerLike` (pino still accepted): a plain object or `console`
 * constructs the provider and receives its log lines.
 */
import { describe, expect, it, vi } from 'vitest'
import type { LoggerLike } from '@botmesh/core'
import { DiscordProvider } from '../src/DiscordProvider.js'

describe('DiscordProvider logger', () => {
  it('accepts a plain LoggerLike and console', () => {
    const spy = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const base = { token: 'TOK', reconnectDelayMs: 0 }
    expect(new DiscordProvider({ ...base, logger: spy })).toBeInstanceOf(DiscordProvider)
    const consoleLike: LoggerLike = console
    expect(new DiscordProvider({ ...base, logger: consoleLike })).toBeInstanceOf(DiscordProvider)
  })
})

describe('DiscordProvider `baseUrl`', () => {
  const url = (over: object) => (new DiscordProvider({ token: 'TOK', ...over }) as unknown as { config: { apiUrl: string } }).config.apiUrl
  it('is the same option as `apiUrl`; two different values are rejected', () => {
    expect(url({ baseUrl: 'https://p.test' })).toBe('https://p.test')
    expect(url({ apiUrl: 'https://p.test' })).toBe('https://p.test')
    expect(url({})).toBe('https://discord.com/api')
    expect(() => url({ baseUrl: 'https://a.test', apiUrl: 'https://b.test' })).toThrow(TypeError)
  })
})
