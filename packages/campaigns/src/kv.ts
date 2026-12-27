/**
 * KvCampaignStore — {@link CampaignStore} persisted through any `DurableKv` of
 * `@botmesh/core` (SQLite, PostgreSQL, Redis, file or memory) via `@botmesh/tenant-kv`.
 *
 * One table per tenant and campaign, `product/campaigns/state/<tenant>/<campaign>`:
 * id = recipient id and the document holds `sent`, the live reservations and the recent
 * deliveries. Reservation and settlement are compare-and-set loops over that single
 * document, so the operation is atomic in the backend, even between processes.
 *
 * `product/campaigns/index/<tenant>` lists the campaigns, so a person can be found in all of
 * them. A campaign enters it with its next new recipient: one written by an older version and
 * never planned again is only reached by passing its id in `campaignIds`.
 */

import type { DurableKv } from '@botmesh/core'
import { TenantDocs, assertTenantId } from '@botmesh/tenant-kv'
import {
  applyRenew,
  applyReserve,
  applySettle,
  assertReserveInput,
  emptyState,
  parseDeliveryId,
  recordOf,
  unresolvedOf,
  type RecipientState,
  type TrackedDelivery,
} from './memory.js'
import type { CampaignStore } from './store.js'
import { UnknownDeliveryError, type Delivery, type RecipientRecord, type RenewInput, type ReserveInput, type ReservationOutcome, type SettleOutcome } from './types.js'

export interface KvCampaignStoreOptions {
  /** Time source (epoch ms). Default `Date.now`. */
  clock?: () => number
  /** Compare-and-set retries before reporting contention (default 32). */
  attempts?: number
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isString = (v: unknown): v is string => typeof v === 'string'
const STATES = new Set(['queued', 'sending', 'sent', 'failed', 'unknown'])

function parseTracked(value: unknown): TrackedDelivery {
  if (!isRecord(value) || !isString(value.state) || !STATES.has(value.state) || typeof value.at !== 'number' || !Number.isFinite(value.at)) {
    throw new TypeError('bad delivery record')
  }
  if (value.error !== undefined && !isString(value.error)) throw new TypeError('bad delivery error')
  return {
    state: value.state as TrackedDelivery['state'],
    at: value.at,
    ...(value.error !== undefined ? { error: value.error } : {}),
  }
}

function parseState(value: unknown): RecipientState {
  if (!isRecord(value)) throw new TypeError('campaign state is not an object')
  const { tenantId, campaignId, recipientId, sent, inflight, deliveries } = value
  if (!isString(tenantId) || !isString(campaignId) || !isString(recipientId)) throw new TypeError('bad campaign state ids')
  if (!Number.isSafeInteger(sent) || (sent as number) < 0) throw new TypeError('bad campaign sent counter')
  if (!isRecord(inflight) || !Object.values(inflight).every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw new TypeError('bad campaign reservations')
  }
  if (!isRecord(deliveries)) throw new TypeError('bad campaign deliveries')
  const parsed: Record<string, TrackedDelivery> = {}
  for (const [id, record] of Object.entries(deliveries)) parsed[id] = parseTracked(record)
  return {
    tenantId,
    campaignId,
    recipientId,
    sent: sent as number,
    inflight: { ...(inflight as Record<string, number>) },
    deliveries: parsed,
  }
}

const backoff = (attempt: number): Promise<void> => {
  if (attempt === 0) return Promise.resolve()
  const ms = Math.random() * Math.min(64, 2 ** attempt)
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class KvCampaignStore implements CampaignStore {
  private readonly states: TenantDocs<RecipientState>
  private readonly index: TenantDocs<{ id: string }>
  private readonly clock: () => number
  private readonly attempts: number

  constructor(kv: DurableKv, options: KvCampaignStoreOptions = {}) {
    this.clock = options.clock ?? Date.now
    this.attempts = options.attempts ?? 32
    if (!Number.isInteger(this.attempts) || this.attempts < 1) throw new RangeError('attempts must be a positive integer')
    this.states = new TenantDocs<RecipientState>(kv, {
      family: ['campaigns', 'state'],
      parse: parseState,
      order: (state) => -(state.sent + Object.keys(state.inflight).length),
    })
    this.index = new TenantDocs<{ id: string }>(kv, {
      family: ['campaigns', 'index'],
      parse: (value) => {
        if (!isRecord(value) || !isString(value.id)) throw new TypeError('bad campaign index entry')
        return { id: value.id }
      },
      order: () => 0,
    })
  }

  async reserve(input: ReserveInput): Promise<ReservationOutcome> {
    assertReserveInput(input)
    const table = this.states.in(input.tenantId, input.campaignId)
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      await backoff(attempt)
      const current = await table.get(input.recipientId)
      const state = current?.doc ?? emptyState(input.tenantId, input.campaignId, input.recipientId)
      const reservations = Object.keys(state.inflight).length
      const outcome = applyReserve(state, input) ?? 'duplicate'
      // A refused reservation is still written when it expired stale ones (as the memory
      // store does): an expired delivery can then no longer be settled and over-count.
      if (outcome !== 'reserved' && (!current || Object.keys(state.inflight).length === reservations)) return outcome
      // Listed before the first write, so no recipient is ever stored in an unlisted campaign.
      if (!current) await this.index.in(input.tenantId).insert(input.campaignId, { id: input.campaignId })
      const written = current ? await table.replace(input.recipientId, current.version, state) : await table.insert(input.recipientId, state)
      if (written) return outcome
    }
    throw new Error(`too much contention reserving ${JSON.stringify(input.recipientId)} after ${this.attempts} attempts`)
  }

  async settle(deliveryId: string, outcome: SettleOutcome, options: { now?: number } = {}): Promise<Delivery> {
    const now = options.now ?? this.clock()
    return this.update(deliveryId, 'settling', (state) => applySettle(state, deliveryId, outcome, now))
  }

  async renew(deliveryId: string, input: RenewInput): Promise<void> {
    await this.update(deliveryId, 'renewing', (state) => applyRenew(state, deliveryId, input))
  }

  async unresolved(tenantId: string, campaignId: string, recipientId: string): Promise<string[]> {
    const current = await this.states.in(tenantId, campaignId).get(recipientId)
    return current ? unresolvedOf(current.doc) : []
  }

  /** Apply `change` to the state that holds a delivery, as a compare-and-set loop. */
  private async update<T>(deliveryId: string, what: string, change: (state: RecipientState) => T): Promise<T> {
    const ids = parseDeliveryId(deliveryId)
    if (!ids) throw new UnknownDeliveryError()
    assertTenantId(ids.tenantId)
    const table = this.states.in(ids.tenantId, ids.campaignId)
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      await backoff(attempt)
      const current = await table.get(ids.recipientId)
      if (!current) throw new UnknownDeliveryError()
      const result = change(current.doc)
      if (await table.replace(ids.recipientId, current.version, current.doc)) return result
    }
    throw new Error(`too much contention ${what} a delivery after ${this.attempts} attempts`)
  }

  async sentCount(tenantId: string, campaignId: string, recipientId: string): Promise<number> {
    assertTenantId(tenantId)
    assertTenantId(campaignId, 'campaignId')
    assertTenantId(recipientId, 'recipientId')
    return (await this.states.in(tenantId, campaignId).get(recipientId))?.doc.sent ?? 0
  }

  async campaigns(tenantId: string): Promise<string[]> {
    return this.index.in(tenantId).ids({ limit: Number.POSITIVE_INFINITY })
  }

  async exportRecipient(tenantId: string, recipientId: string, options: { campaignIds?: Iterable<string> } = {}): Promise<RecipientRecord[]> {
    assertTenantId(recipientId, 'recipientId')
    const records: RecipientRecord[] = []
    for (const campaignId of new Set([...await this.campaigns(tenantId), ...(options.campaignIds ?? [])])) {
      const state = await this.states.in(tenantId, campaignId).get(recipientId)
      if (state) records.push(recordOf(state.doc))
    }
    return records
  }

  async eraseRecipient(tenantId: string, recipientId: string, options: { campaignIds?: Iterable<string> } = {}): Promise<number> {
    assertTenantId(recipientId, 'recipientId')
    let erased = 0
    for (const campaignId of new Set([...await this.campaigns(tenantId), ...(options.campaignIds ?? [])])) {
      if (await this.states.in(tenantId, campaignId).delete(recipientId)) erased++
    }
    return erased
  }

  async deleteCampaign(tenantId: string, campaignId: string): Promise<boolean> {
    assertTenantId(tenantId)
    assertTenantId(campaignId, 'campaignId')
    const table = this.states.in(tenantId, campaignId)
    let deleted = false
    for (;;) {
      const ids = await table.ids({ limit: 100 })
      if (ids.length === 0) break
      for (const id of ids) if (await table.delete(id)) deleted = true
    }
    await this.index.in(tenantId).delete(campaignId)
    return deleted
  }
}
