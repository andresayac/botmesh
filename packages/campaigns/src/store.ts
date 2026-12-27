/**
 * CampaignStore — the storage contract of `@botmesh/campaigns`. `MemoryCampaignStore` is
 * the reference implementation and `KvCampaignStore` persists through any `DurableKv` of
 * `@botmesh/core`; both pass `test-utils/campaign-store-conformance.ts`.
 *
 * The per-(tenant, campaign, recipient) state document is the atomic unit: a
 * reservation, its settlement and the `sent` counter live together, so two workers can
 * never exceed `maxPerRecipient` and a settled delivery is never counted twice. A
 * reservation that is not settled before its TTL stops reserving the slot, unless its message
 * was already being sent: then its outcome is `unknown` and the slot waits for a settlement.
 */

import type { Delivery, RecipientRecord, RenewInput, ReserveInput, ReservationOutcome, SettleOutcome } from './types.js'

export interface CampaignStore {
  /** Reserve one send slot for a recipient, or explain why it cannot be reserved. */
  reserve(input: ReserveInput): Promise<ReservationOutcome>
  /**
   * Extend a live reservation; with `sending`, also record that its message is about to go out.
   * @throws {UnknownDeliveryError} when it expired, was settled or (with `sending`) already began.
   */
  renew(deliveryId: string, input: RenewInput): Promise<void>
  /** Ids of the recipient's deliveries in state `unknown`. */
  unresolved(tenantId: string, campaignId: string, recipientId: string): Promise<string[]>
  /**
   * Settle a delivery not settled yet (from its encoded id) as `sent` (counts), `failed`
   * (releases the slot) or `unknown` (keeps it until another settlement).
   * @throws {UnknownDeliveryError} when the id is unknown or was already settled.
   */
  settle(deliveryId: string, outcome: SettleOutcome, options?: { now?: number }): Promise<Delivery>
  /** Confirmed sends for one tenant/campaign/recipient. */
  sentCount(tenantId: string, campaignId: string, recipientId: string): Promise<number>
  /** Ids of the tenant's campaigns with a stored recipient. */
  campaigns(tenantId: string): Promise<string[]>
  /** What is stored about a recipient, one entry per campaign (data-subject access). */
  exportRecipient(tenantId: string, recipientId: string): Promise<RecipientRecord[]>
  /**
   * Erase a recipient from every campaign of the tenant. Resolves with how many campaigns
   * held it. Their send count goes too: take the person off your recipient lists first, or
   * the next `plan()` treats them as new.
   */
  eraseRecipient(tenantId: string, recipientId: string): Promise<number>
  /** Delete a finished campaign with all its recipients; `false` when there was none. */
  deleteCampaign(tenantId: string, campaignId: string): Promise<boolean>
}
