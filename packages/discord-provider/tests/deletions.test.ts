/** `MESSAGE_DELETE` and `MESSAGE_DELETE_BULK` frames. */
import { expect, it } from 'vitest'
import type { InboundEvent } from '@botmesh/core'
import { DiscordProvider } from '../src/DiscordProvider.js'

it('reports deleted messages, one by one, without an author', () => {
  const provider = new DiscordProvider({ token: 'T' })
  const events: InboundEvent[] = []
  provider.onEvent((e) => { events.push(e) })
  const frame = (t: string, d: unknown) => { (provider as unknown as { onGatewayDispatch(t: string, d: unknown): void }).onGatewayDispatch(t, d) }
  frame('MESSAGE_DELETE', { id: '1', channel_id: '10', guild_id: '9' })
  frame('MESSAGE_DELETE_BULK', { ids: ['2', '3'], channel_id: '10' })
  frame('MESSAGE_DELETE', { channel_id: '10' })
  frame('MESSAGE_DELETE_BULK', null)
  expect(events).toEqual(['1', '2', '3'].map((id) => ({ kind: 'message-deleted', deletion: { ref: { id, chatId: '10' }, timestamp: expect.any(Number) } })))
})
