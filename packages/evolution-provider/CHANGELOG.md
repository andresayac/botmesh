# @botmesh/evolution

## 1.0.0-beta.3

### Patch Changes

- 3d47c4a: - `@botmesh/http` requires `undici` 8.14.1 or later.
  - `@botmesh/evolution` is tested against Evolution API 2.3.8. The README covers two problems: an instance that stays `open` but delivers no messages, and `503 LICENSE_REQUIRED` with Evolution 2.4.
- Updated dependencies [3d47c4a]
  - @botmesh/http@1.0.0-beta.3

## 1.0.0-beta.2

### Patch Changes

- 03282ca: - Buttons with a `url` keep their link where the channel shows them as text (Evolution, WPPConnect, Twilio, HighLevel and Instagram): `1. Pay: https://…`. The customer used to get only the title. Lists shown as text keep the description of each row.
  - Instagram: a button with `url` is part of the text and no longer a quick reply, which could not open it.
  - Messenger: the `caption` of an image, video or document is sent as a text message right after it. It was dropped.
- Updated dependencies [dc74996]
- Updated dependencies [a15c932]
- Updated dependencies [c725b42]
- Updated dependencies [cc97123]
  - @botmesh/core@2.0.0-beta.7

## 1.0.0-beta.1

### Minor Changes

- 72e0671: Messages are no longer lost when the bot cannot take them.
  
  - A channel now learns whether the bot accepted a message: recorded in the journal or, without durability, stored and queued. Webhooks answer 503 when it was not (stopped, stopping, or the store or journal is down), Telegram polling keeps its offset and IMAP its cursor, so the message is delivered again.
  - **`provider.ingest()` may return a promise:** use `await provider.ingest(...)` in your own webhook routes. `@botmesh/server` needs no change.
  - When the store or journal fails, the bot also retries the message after 1, 5 and 15 seconds. With durability, what arrives while the bot stops is journaled and processed on the next start.
  - `metrics().dropped` gains `stopped` and `failed`. `InboundFeed`, `ingestStatus` and `InboundNotAcceptedError` in `@botmesh/core/spi` help custom providers.
- 8dadc1c: Three things the channel contract was missing:
  
  - **Threads.** `ctx.threadId` is the topic of a message in a Telegram forum. Replies, typing, previews and conversations stay in it, each topic has its own conversations, and `bot.send(chatId, content, { threadId })` and `bot.trigger(name, { threadId })` reach one from outside. Before this, replies in a forum went to the General topic.
  - **Deleted messages.** `bot.on('message-deleted')` with Baileys, Evolution API, WPPConnect, Instagram and Discord. The content of the stored message is erased; `deletedMessages: 'keep'` keeps it and only sets `deletedAt`.
  - **Contacts.** `ctx.sharedContacts` has the names, phones and user ids of shared contact cards.
  
  Provider authors: `toInboundContacts()` in `@botmesh/core/spi`, `ChatInfo.threadId`, `SendOptions.threadId` and the `message-deleted` event.
- f843bd9: `bot.deleteSubject()` and `bot.exportSubject()` now reach all of a person's data. Before this, erasure missed the direct chats of channels where the chat id is not the user id (Discord, email), the AI history and the open flows kept in them, the durable journals, tickets and Chatwoot links.
  
  - A direct chat that is only theirs goes whole, with the bot's replies. In groups, what they wrote goes, and the bot's replies that quote it.
  - The journals of `BotConfig.durability` are cleaned too (`result.journal`). Inbound records that failed for good are now dropped after 30 days: `durability.deadRetention`, `0` keeps them.
  - Other ids of the same person are covered: the LID and phone number of WhatsApp, a BSUID, and any you pass in `{ aliases }`.
  - Plugins take part with `ctx.onSubjectData({ export, erase })`; `tickets` and `chatwoot` do, and `email` forgets its threads.
  - **Check `result.failures`** before confirming an erasure: a plugin or journal that could not be cleaned is listed there.
  
  Store, journal and provider authors: optional `IStore.getMessagesBySender`, `IStore.listConversations`, `InboxJournal.discard`, `IProvider.userAliases` and `IProvider.eraseSubject`.

### Patch Changes

- The package homepage and the README's channel guide link point at the channel's own docs page (the channels guide is now split into one page per channel).
- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.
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
  - @botmesh/http@1.0.0-beta.2
  - @botmesh/wa-gateway-kit@1.0.0-beta.1

## 1.0.0-beta.0

### Major Changes

- b4bee97: First public release of the WhatsApp REST gateway transports: `@botmesh/evolution` (Evolution API v2) and `@botmesh/wppconnect` (WPPConnect Server), plus the kit they share, `@botmesh/wa-gateway-kit` (REST client over `secureFetch`, outbound media, LID/PN identity reconciliation). Their API is frozen and covered by semver from 1.0.0:
  
  - The providers' main entry holds the provider class, its config, the error mapper (`toEvolutionError`, `toWppError`), `HeaderBag` and the option types (`IdentityPersistence`, `RestHttpOptions`). The webhook wire types (`EvolutionMessage`, `EvolutionWebhook`, `EvolutionMessageKey`, `EvolutionContextInfo`, `WppMessage`, `WppSender`, `WppId`) are `@experimental`.
  - The webhook parsers, outbound mappers, media tokens and the HS256 JWT helpers moved to `@botmesh/evolution/internal` and `@botmesh/wppconnect/internal` (no semver). `WaIdentityStore` and `normalizeJid` are no longer re-exported by the providers: import them from `@botmesh/wa-gateway-kit`.
  - The `debug` option was removed: pass a `logger`.
  - Invalid options throw a `TypeError` from the constructor (also `gatewayBaseUrl()` in the kit).

### Patch Changes

- 591b510: README fixes: the `@botmesh/server` examples mount `TelegramProvider` without the `body: 'text'` it no longer needs; `@botmesh/graph-core` names Messenger and Instagram as its other dependents; Twilio explains that the core splits text over 1600 characters; Gupshup's `webhookTokenParam` is also read by `ingest()` with a URL; Evolution says poll votes are not emitted as `'poll'` events yet (it named a `poll-vote` event that does not exist); and the prerelease notes of the packages first published in the beta no longer mention an older alpha.
- 7f8831a: Fixes found against a real Evolution API v2.3.4 server:
  
  - A `connection.update` with `state: 'refused'` (Evolution stopped offering QR codes at `QRCODE_LIMIT` without pairing) was dropped, so the bot waited for a QR that never came. It is now a `closed` update with reason `sessionInvalid` and a `detail.message` telling you to call `start()` again. Close codes are classified like `@botmesh/baileys`: 401/500/411 → `sessionInvalid`, 440/403 → `sessionTakenOver`, anything else → `transient`.
  - `deleteMessage(ref)` with a ref that has no native key (read back from a store) sent `fromMe: false`, so Evolution tried to delete someone else's message. It now assumes the bot's own message (`fromMe: true`), like Baileys; a native key keeps its `fromMe`.
  - Polls are checked before calling Evolution (2 to 12 options, no empty question or option, no repeated options) and reject with `UnsupportedContentError`, like Baileys.
  - `toEvolutionError` explains the errors Evolution answers when the instance has no WhatsApp session (the `TypeError` of an instance that never connected, and HTTP 500 `Connection Closed` after a logout): "The Evolution instance is not connected to WhatsApp: call start() and pair it".
  - `ingest()` logs a warning when an authenticated webhook body is not Evolution JSON (usually a missing body parser), and a 401 log names the expected header (never the secret).
  - `key.previousRemoteJid` (the LID Evolution swaps for `senderPn`) is linked to the contact's canonical id on messages that are not `fromMe`.
- e385a57: Hardening of the WhatsApp REST gateway kit: `gatewayBaseUrl()` rejects credentials, query strings and fragments (and masks credentials in the message); `resolveHttpPolicy()` and `WaIdentityStore` (`identityCacheSize`) validate their numbers with a `TypeError`; `resolveMedia()` only hands `http(s)` URLs to the gateway (a `{ url }` must be `http(s)` or a base64 `data:` URI, which is sent inline; a local path or `file:` URL in `{ url }` rejects with `UnsupportedContentError` and is never read, so send local files as `{ path }` or a plain path string) and rejects malformed sources with `UnsupportedContentError`; `restCall()` explains a 3xx answer and reports invalid URLs and unserializable bodies as `ProviderError`; `parseRetryAfter()` follows RFC 9110; `describeErrorBody()` always caps at 300 characters; `normalizeJid()` is idempotent and runs in linear time.
- Updated dependencies [591b510]
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
- Updated dependencies [e385a57]
- Updated dependencies [b4bee97]
  - @botmesh/wa-gateway-kit@1.0.0-beta.0
  - @botmesh/core@2.0.0-beta.4
