# @botmesh/events

## 1.0.0-beta.1

### Patch Changes

- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.
- f843bd9: `bot.deleteSubject()` and `bot.exportSubject()` now reach all of a person's data. Before this, erasure missed the direct chats of channels where the chat id is not the user id (Discord, email), the AI history and the open flows kept in them, the durable journals, tickets and Chatwoot links.
  
  - A direct chat that is only theirs goes whole, with the bot's replies. In groups, what they wrote goes, and the bot's replies that quote it.
  - The journals of `BotConfig.durability` are cleaned too (`result.journal`). Inbound records that failed for good are now dropped after 30 days: `durability.deadRetention`, `0` keeps them.
  - Other ids of the same person are covered: the LID and phone number of WhatsApp, a BSUID, and any you pass in `{ aliases }`.
  - Plugins take part with `ctx.onSubjectData({ export, erase })`; `tickets` and `chatwoot` do, and `email` forgets its threads.
  - **Check `result.failures`** before confirming an erasure: a plugin or journal that could not be cleaned is listed there.
  
  Store, journal and provider authors: optional `IStore.getMessagesBySender`, `IStore.listConversations`, `InboxJournal.discard`, `IProvider.userAliases` and `IProvider.eraseSubject`.
- 837f937: Work started in the background (socket close, sweeps, timers, queued sends) can no longer end the process with an unhandled rejection: every such promise now has an error handler.
- Updated dependencies [8828664]
- Updated dependencies [4d0f4a3]
- Updated dependencies [7905edc]
- Updated dependencies [cba7d87]
- Updated dependencies [72e0671]
- Updated dependencies [8dadc1c]
- Updated dependencies [d551bed]
- Updated dependencies [72e0671]
- Updated dependencies [121984d]
- Updated dependencies [f843bd9]
- Updated dependencies [837f937]
- Updated dependencies [4342dd5]
  - @botmesh/core@2.0.0-beta.5

## 1.0.0-beta.0

### Major Changes

- 821d766: First public release of `@botmesh/server` (webhook ingress: raw body, size and time limits, concurrency cap, health endpoints, adapters for `node:http`, Express, Fastify and Hono), `@botmesh/events` (event envelopes, leased journals with fencing tokens, `EventWorker` with retries and a dead-letter state, and the bot durability backend in `@botmesh/events/durability`) and `@botmesh/otel` (OpenTelemetry tracer and `bot.metrics()` bridge for `@botmesh/core`). Their API is frozen and covered by semver from 1.0.0. Engine helpers left the main entries: `normalizePath`/`splitUrl` are in `@botmesh/server/internal` and `SpanMetrics`/`METRIC_SOURCE_KEYS` in `@botmesh/otel/internal` (no semver); the `__testing` seam of `@botmesh/events` is no longer exported, and its `AppendLogOptions` type is.

### Patch Changes

- 8582b8e: File journals reject an envelope JSON cannot hold (a `BigInt`, a circular reference) with a clear `TypeError` instead of keeping it in memory and failing every later write; what they read back is the JSON form they wrote. `MemoryEventJournal` stores a copy of the envelope. `EventWorker` validates its options and the journals validate their time, duration and limit arguments before changing anything, so a `NaN` can no longer strand a record. Every journal checks a record before storing it with the rules the file reader applies (string ids and keys, a finite `occurredAt`, an object `context`, the JSON form keeping the event identity, a string lease owner and channel), so nothing a journal accepts can stop it from reopening or strand it unclaimable; the reader also refuses damaged lease fields (`leaseUntil`, `fencingToken`, `owner`, `channel`, `completedAt`, `lastError`). `createEnvelope` names the missing field and rejects a non-finite `occurredAt`, a damaged snapshot or append-log entry is refused with an error naming the file and the bad record, and a closed `FileEventJournal` no longer applies a write in memory that it then rejects.
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/core@2.0.0-beta.4
