/** Baileys receipt and send-result payloads → neutral {@link DeliveryStatus} fields. */

import { proto } from '@whiskeysockets/baileys'
import type { WAMessage, WAMessageKey } from '@whiskeysockets/baileys'
import type { DeliveryStatus } from '@botmesh/core'

type Reported = Pick<DeliveryStatus, 'status' | 'timestamp' | 'error'>

/** Epoch ms from the epoch seconds WhatsApp sends (`number | Long`); now when there are none. */
const at = (seconds: unknown): number => {
  const n = Number(seconds ?? NaN)
  return Number.isFinite(n) && n > 0 ? n * 1000 : Date.now()
}

/** The status in a `messages.update` payload, if it carries one worth reporting. */
export function statusOfUpdate(update: Partial<WAMessage>): Reported | undefined {
  const S = proto.WebMessageInfo.Status
  switch (update.status) {
    case S.ERROR: {
      const [code, message] = update.messageStubParameters ?? []
      const error = { ...(code ? { code } : {}), ...(message ? { message } : {}) }
      return { status: 'failed', timestamp: at(update.messageTimestamp), ...(code || message ? { error } : {}) }
    }
    case S.SERVER_ACK: return { status: 'sent', timestamp: at(update.messageTimestamp) }
    case S.DELIVERY_ACK: return { status: 'delivered', timestamp: at(update.messageTimestamp) }
    case S.READ:
    case S.PLAYED: return { status: 'read', timestamp: at(update.messageTimestamp) }
    default: return undefined
  }
}

/** The status in one member's `message-receipt.update` payload (group messages). */
export function statusOfReceipt(receipt: proto.IUserReceipt): Reported | undefined {
  const read = receipt.readTimestamp ?? receipt.playedTimestamp
  if (read) return { status: 'read', timestamp: at(read) }
  return receipt.receiptTimestamp ? { status: 'delivered', timestamp: at(receipt.receiptTimestamp) } : undefined
}

/** Whether a `messages.update` payload is a deletion for everyone; its own key says who sent it. */
export function isRevoke(update: Partial<WAMessage>): update is Partial<WAMessage> & { key?: WAMessageKey } {
  return update.message === null && update.messageStubType === proto.WebMessageInfo.StubType.REVOKE
}
