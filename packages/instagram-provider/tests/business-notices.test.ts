/** Notices Meta sends to the business inside `messages` are not something the customer said. */
import { describe, expect, it } from 'vitest'
import { parseInbound } from '../src/parseInbound.js'

const parse = (message: Record<string, unknown>) => parseInbound({
  object: 'page',
  entry: [{ id: 'PAGE', messaging: [{ sender: { id: 'USER' }, recipient: { id: 'PAGE' }, timestamp: 1_760_000_000_000, message }] }],
} as never)

describe('Instagram — notices for the business', () => {
  it.each([
    ['admin_text', { admin_text: 'The AI handed the conversation over' }],
    ['handoff_reason', { handoff_reason: 'customer_request' }],
    ['both, with a mid', { mid: 'm1', admin_text: 'x', handoff_reason: 'y' }],
    ['a shape this version does not know', { mid: 'm1', something_new: { a: 1 } }],
    ['an empty message', {}],
  ])('drops %s', (_name, message) => {
    expect(parse(message)).toEqual([])
  })

  it('keeps what the customer sends', () => {
    expect(parse({ mid: 'm1', text: 'hola' })).toMatchObject([{ kind: 'message', message: { type: 'text', body: 'hola' } }])
    expect(parse({ mid: 'm2', attachments: [{ type: 'image', payload: { url: 'https://cdn/x.jpg' } }] })).toMatchObject([{ kind: 'message', message: { type: 'image' } }])
    expect(parse({ mid: 'm3', text: 'Sí', quick_reply: { payload: 'yes' } })).toMatchObject([{ kind: 'interaction' }])
    expect(parse({ mid: 'm4', is_unsupported: true })).toMatchObject([{ kind: 'message', message: { type: 'unknown' } }])
  })
})
