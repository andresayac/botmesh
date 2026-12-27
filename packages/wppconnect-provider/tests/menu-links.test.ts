import { describe, expect, it } from 'vitest'
import type { OutboundContent } from '@botmesh/core'
import { toOutbound } from '../src/toOutbound.js'

const render = async (content: OutboundContent) => JSON.stringify(await toOutbound('573001112233@s.whatsapp.net', content))

describe('numbered menus', () => {
  it('keeps the link of a URL button', async () => {
    expect(await render({ kind: 'buttons', text: 'Order 1', buttons: [{ id: 'p', title: 'Pay', url: 'https://pay.example/1' }, { id: 'c', title: 'Cancel' }] }))
      .toContain('Pay: https://pay.example/1')
  })

  it('keeps the description of a list row', async () => {
    expect(await render({ kind: 'list', text: 'Menu', buttonText: 'See', sections: [{ rows: [{ id: 'a', title: 'Bread', description: '2 USD' }] }] }))
      .toContain('Bread — 2 USD')
  })
})
