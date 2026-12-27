# @botmesh/gupshup

## 1.0.0-beta.2

### Minor Changes

- 4172253: - Authentication without an API key, which Gupshup stops accepting on 31 March 2027: `appId` + `customerSecret` (the provider generates the 24-hour app token and renews it) or `token` (a string or a function, for a Universal Token). `apiKey` is now optional and deprecated: it works until that date and logs a warning.

### Patch Changes

- Updated dependencies [dc74996]
- Updated dependencies [a15c932]
- Updated dependencies [c725b42]
- Updated dependencies [cc97123]
  - @botmesh/core@2.0.0-beta.7

## 1.0.0-beta.1

### Minor Changes

- 85c248d: Users with a WhatsApp username who arrive without a phone are no longer dropped: their business-scoped id is the chat id, and sends to it go through `userId`. The new `identityMap` option keeps the phone as their id across restarts.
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

## 1.0.0-beta.0

### Major Changes

- b1713db: First npm release of the Discord, Twilio, Gupshup, email and HighLevel channels (they were
  private workspace packages). The API was frozen for the release: each main entry keeps what an
  application needs (provider class, config types, typed error mapper, signature helpers) and is
  covered by semver; the wire mappers, gateway/REST clients, MIME helpers and payload types moved
  to a new `/internal` entry with no semver promise. `debug` is deprecated in favour of `logger`
  and Discord's `GatewayIntents` is frozen.

### Patch Changes

- 591b510: README fixes: the `@botmesh/server` examples mount `TelegramProvider` without the `body: 'text'` it no longer needs; `@botmesh/graph-core` names Messenger and Instagram as its other dependents; Twilio explains that the core splits text over 1600 characters; Gupshup's `webhookTokenParam` is also read by `ingest()` with a URL; Evolution says poll votes are not emitted as `'poll'` events yet (it named a `poll-vote` event that does not exist); and the prerelease notes of the packages first published in the beta no longer mention an older alpha.
- ac98575: `ingest(body, headers, url)` reads the webhook token from the query string of `url`, so the `?token=` callback URL works behind the `@botmesh/server` ingress (it answered 401); a base64 `webhookToken` pasted raw into `?token=` also matches (a literal `+` is no longer read as a space). Interactive labels are cut to WhatsApp limits on grapheme boundaries (quick-reply titles must stay unique), URL buttons degraded to numbered text keep their link, and 401/403 and network failures carry actionable messages.
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/core@2.0.0-beta.4
