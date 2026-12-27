import { describe, expect, it } from 'vitest'
import type { OutboundContent } from '@botmesh/core'
import { toOutbound } from '../src/toOutbound.js'

const render = async (content: OutboundContent) => JSON.stringify(await toOutbound(content))

describe('numbered menus', () => {
  it('keeps the link of a URL button', async () => {
    expect(await render({ kind: 'buttons', text: 'Order 1', buttons: [{ id: 'p', title: 'Pay', url: 'https://pay.example/1' }, { id: 'c', title: 'Cancel' }] }))
      .toContain('Pay: https://pay.example/1')
  })

  it('keeps the description of a list row', async () => {
    expect(await render({ kind: 'list', text: 'Menu', buttonText: 'See', sections: [{ rows: [{ id: 'a', title: 'Bread', description: '2 USD' }] }] }))
      .toContain('Bread — 2 USD')
  })

  it('sends only text when every button is a link, and keeps the others as quick replies', () => {
    const link = { id: 'p', title: 'Pay', url: 'https://pay.example/1' }
    expect(toOutbound({ kind: 'buttons', text: 'Order 1', buttons: [link] })).toEqual({ text: 'Order 1\n\nPay: https://pay.example/1' })
    expect(toOutbound({ kind: 'card', title: 'Order 1', buttons: [link, { id: 'c', title: 'Cancel' }] })).toEqual({
      text: 'Order 1\n\nPay: https://pay.example/1',
      quick_replies: [{ content_type: 'text', title: 'Cancel', payload: 'c' }],
    })
  })
})
