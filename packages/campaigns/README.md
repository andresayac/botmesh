# @botmesh/campaigns

> **Private package** (`"private": true`, not published to npm). Real, persistent implementation; the API may change without notice during the beta.

Campaign planner with consent, tag-based segmentation and durable reservations per tenant/campaign/recipient.

```ts
import { CampaignPlanner, KvCampaignStore, sendCampaign } from '@botmesh/campaigns'
import { PostgresDurableKv } from '@botmesh/postgres-store'

const kv = new PostgresDurableKv({ pool })
await kv.start() // creates the table; whoever creates the kv also stops it
const planner = new CampaignPlanner(new KvCampaignStore(kv))
const run = await sendCampaign(
  bot, planner,
  { id: 'sale', tenantId: 'acme', requiredTags: ['vip'] },
  [{ id: 'person-1', tenantId: 'acme', channel: 'whatsapp', optedIn: true, tags: ['vip'], chatId: '57300@s.whatsapp.net' }],
  'Nueva promo',
)
// run.deliveries[0].state === 'sent' (o 'failed' con el error real)
```

`CampaignPlanner.plan()` returns `queued` deliveries (with a `deliveryId`) and explainable discards (`opt_out`, `segment`, `duplicate`, `limit`, `unknown`). Planning is separate from sending: a worker calls `begin(deliveryId)` right before sending and reports the real outcome with `markSent(deliveryId)` or `markFailed(deliveryId, error?)`.

- `maxPerRecipient` (integer ≥ 0, default `1`) counts only deliveries confirmed with `markSent`. A `queued` delivery reserves its slot until it settles (so a re-plan does not duplicate sends) and `markFailed` releases it.
- An unresolved reservation stops holding its slot once its TTL expires (`reservationTtl`, 15 minutes by default): a worker that crashed before sending never blocks the recipient. `renew(deliveryId)` extends it.
- A delivery interrupted **after** `begin()` may have reached the person, so it keeps its slot: the next `plan()` discards the recipient as `unknown`, with that delivery's `deliveryId`. Check it and call `markSent` or `markFailed`; it is never sent again by itself.
- `maxPerRecipient: 0` pauses the campaign: eligible recipients are discarded as `limit`, not `duplicate`.
- `sentCount(tenantId, campaignId, recipientId)` returns the confirmed deliveries.
- `plan()` validates the campaign and the whole recipient list (non-empty `id`/`tenantId`, `chatId` when given) **before** reserving anything, so an invalid entry never leaves the earlier recipients reserved.

## Real sending

`sendCampaign(bot, planner, campaign, recipients, content, options?)` plans and sends with `bot.broadcast()` (batched, with concurrency, rate limiting and cancellation), and settles each delivery as soon as its outcome is known, renewing the reservations it has not reached yet:

- Accepted by the provider → `markSent` (counts towards `maxPerRecipient`).
- Definitive failure → `markFailed` with the error message.
- Skipped by a `before('send')` hook or left pending by an abort → `markFailed` with `'skipped'` / `'cancelled'` (releases the slot).
- Interrupted while sending, or left in the durable outbox (`SendDeferredError`) → `unknown`.
- Reservation lost to another run → `failed` with `'reservation lost'`, without sending.
- Two recipients with the same `chatId` (default `recipient.id`) are sent once; the repeats fail with `duplicate chatId`.
- Outcomes are matched by the **target** chat id, not by the provider's `ref.chatId`, so a channel that answers with a canonical id (a phone number as a JID) still settles the delivery as `sent`.
- If `bot.broadcast()` itself rejects (invalid options), every queued delivery is released as `failed` (`'broadcast rejected'`) and the error is rethrown, so a retry can send.

`CampaignRun` returns the final deliveries, the raw `BroadcastResult` and the settlement errors (if the backend could not commit a change, the delivery ends as `unknown`). Each send carries its `deliveryId` as `idempotencyKey`, unless `sendOptions` sets one.

## Storage

- `MemoryCampaignStore` — reference implementation, in RAM. Lost on restart; use it in tests.
- `KvCampaignStore` — persists over any core [`DurableKv`](../core/src/durability/kv.ts) (`MemoryKv`, `FileDurability`, `SQLiteDurableKv`, `PostgresDurableKv`, `RedisDurableKv`). The state of each `(tenant, campaign, recipient)` is a single document with `sent`, the reservations and the latest deliveries: reservation and settlement are atomic compare-and-set on the backend, even across processes.

Both pass the same conformance suite (`test-utils/campaign-store-conformance.ts`). The suites against real servers (`tests/integration.test.ts`) are enabled with `BOTWA_TEST_POSTGRES_URL`, `BOTWA_TEST_REDIS_URL` and `BOTWA_TEST_REDIS_CLUSTER_URL`; SQLite always runs on a temporary file.

```ts
const sqlite = new SQLiteStore({ file: 'campaigns.db' })
const planner = new CampaignPlanner(new KvCampaignStore(sqlite.durability().kv))
```
