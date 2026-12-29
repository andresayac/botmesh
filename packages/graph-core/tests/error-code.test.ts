import { describe, expect, it } from 'vitest'
import { ProviderError, RateLimitedError } from '@botmesh/core'
import { graphErrorCode, readGraphResponse, toGraphError } from '../src/index.js'

describe('graphErrorCode', () => {
  it('returns the Graph code of a mapped error, whatever its class', () => {
    expect(graphErrorCode(toGraphError({ code: 999, message: 'weird' }))).toBe(999)
    expect(graphErrorCode(toGraphError({ code: 130429 }))).toBe(130429)
    expect(toGraphError({ code: 130429 })).toBeInstanceOf(RateLimitedError)
    expect(graphErrorCode(toGraphError({ code: '131063' as unknown as number }))).toBe(131063)
  })

  it('is undefined for errors that did not come from Graph, or without a code', () => {
    expect(graphErrorCode(new ProviderError('x (code 131063)'))).toBeUndefined()
    expect(graphErrorCode(toGraphError({ message: 'no code' }))).toBeUndefined()
    for (const value of [undefined, null, 'x', 5, {}]) expect(graphErrorCode(value)).toBeUndefined()
  })

  it('survives readGraphResponse', async () => {
    const res = { ok: false, status: 400, headers: { get: () => null }, json: async () => ({ error: { code: 134100, message: '(#134100) Only marketing messages supported' } }) }
    const err = await readGraphResponse(res).catch((e: unknown) => e)
    expect(graphErrorCode(err)).toBe(134100)
  })

  it('does not change how the error is serialized', () => {
    expect(Object.keys(toGraphError({ code: 999, message: 'weird' }))).toEqual(Object.keys(new ProviderError('weird')))
  })
})

describe('marketing template errors carry a hint', () => {
  it.each([
    [131063, /marketingMessages/],
    [134100, /template.*not.*marketing/i],
    [134101, /10 minutes/],
    [134102, /accept.*terms/i],
  ])('%i', (code, hint) => {
    const err = toGraphError({ code, message: `(#${code}) m` })
    expect(err.constructor).toBe(ProviderError)
    expect(err.message).toMatch(hint)
    expect(err.message).toContain(String(code))
  })
})
