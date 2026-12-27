/** CX fills `intent` only for an intent match; its other answers are not fallbacks. */
import { describe, expect, it } from 'vitest'
import { createTestBot } from '@botmesh/core/testing'
import { normalizeCxResult } from '../src/client.js'
import { dialogflowPlugin } from '../src/index.js'
import { FakeGoogle, credentials } from './fakes.js'

const INTENT = { name: 'projects/p/locations/l/agents/a/intents/i1', displayName: 'book.table' }
const result = (matchType: string | undefined, intent?: unknown) => ({
  match: { ...(matchType !== undefined ? { matchType } : {}), ...(intent ? { intent } : {}), confidence: 1 },
  responseMessages: [{ text: { text: ['respuesta de CX'] } }],
})

const CASES: Array<[matchType: string | undefined, intent: unknown, isFallback: boolean]> = [
  ['INTENT', INTENT, false],
  ['DIRECT_INTENT', INTENT, false],
  ['PARAMETER_FILLING', undefined, false],
  ['PLAYBOOK', undefined, false],
  ['KNOWLEDGE_CONNECTOR', undefined, false],
  ['EVENT', undefined, false],
  ['NO_MATCH', undefined, true],
  ['NO_INPUT', undefined, true],
  ['MATCH_TYPE_UNSPECIFIED', undefined, true],
  [undefined, undefined, true],
  [undefined, INTENT, false],
]

describe('Dialogflow CX match types', () => {
  it.each(CASES)('%s: normalized and answered in unrouted mode', async (matchType, intent, isFallback) => {
    const r = normalizeCxResult(result(matchType, intent))
    expect(r.isFallback).toBe(isFallback)
    expect(r.matchType).toBe(matchType)
    expect(r.intent).toBe(intent ? 'book.table' : null)

    const google = new FakeGoogle()
    google.detect = () => ({ json: { queryResult: result(matchType, intent) } })
    const { bot, chat } = await createTestBot()
    bot.plug(dialogflowPlugin({ credentials, http: google.http, cx: { agentId: 'a', location: 'global' }, fulfillment: 'unrouted' }))
    bot.onMessage((ctx) => ctx.reply('mi fallback'))
    await chat.send('12345')
    await chat.expectReply(isFallback ? 'mi fallback' : 'respuesta de CX')
    expect(chat.replies()).toHaveLength(1)
    await bot.stop()
  })
})
