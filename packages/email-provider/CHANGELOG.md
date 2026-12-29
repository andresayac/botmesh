# @botmesh/email

## 1.0.0-beta.2

### Minor Changes

- 3d47c4a: - **Breaking, `@botmesh/email`:** `nodemailer` must be 10.6.11 or later, or 11.2 or later, and `imapflow` 2.15.2 or later. Older versions have known security problems. `nodemailer` 11 is now supported.
  - **Breaking, `@botmesh/rag`:** `pdf-parse` must be 1.1.2 or later, or 2.

### Patch Changes

- Updated dependencies [3d47c4a]
  - @botmesh/http@1.0.0-beta.3

## 1.0.0-beta.1

### Minor Changes

- 4a66262: Security and reliability fixes:
  
  - A small email made of millions of empty MIME parts can no longer exhaust the memory: over 1000 parts or 10,000 header lines it is skipped as `invalid`.
  - `requireAuthentication` cannot be fooled by text the sender places inside a quoted address. `dmarc=fail` always wins, `dmarc=pass` needs `header.from`, and an email with several `From` addresses is rejected.
  - A login refused for now (`UNAVAILABLE`, `LIMIT`, too many connections) is retried instead of stopping the channel, and `start()` works again after `sessionInvalid`.
  - `accessToken` accepts a function, called at every login, so OAuth2 keeps working after the first token expires.
  - If the thread store fails, the inbound email is retried (then left unread) instead of lost, and an email SMTP already accepted is not sent twice.
- 72e0671: Messages are no longer lost when the bot cannot take them.
  
  - A channel now learns whether the bot accepted a message: recorded in the journal or, without durability, stored and queued. Webhooks answer 503 when it was not (stopped, stopping, or the store or journal is down), Telegram polling keeps its offset and IMAP its cursor, so the message is delivered again.
  - **`provider.ingest()` may return a promise:** use `await provider.ingest(...)` in your own webhook routes. `@botmesh/server` needs no change.
  - When the store or journal fails, the bot also retries the message after 1, 5 and 15 seconds. With durability, what arrives while the bot stops is journaled and processed on the next start.
  - `metrics().dropped` gains `stopped` and `failed`. `InboundFeed`, `ingestStatus` and `InboundNotAcceptedError` in `@botmesh/core/spi` help custom providers.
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
- 7139d71: An email-only bot no longer exits with code 0 when the IMAP connection drops: the reconnect timer keeps the process alive.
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

- 71a69de: Harden inbound header parsing and outbound validation: addresses with whitespace or control
  characters are rejected (they never reach the SMTP envelope), Message-IDs over 998 characters are
  ignored and `References` chains are capped at 100 ids, replies only thread on real Message-IDs, a
  `Date` header in the future no longer becomes `ctx.timestamp`, invalid attachment media types or
  control characters in native attachment fields reject with `UnsupportedContentError`, and TLS
  mismatches, missing mailboxes and SMTP connection failures reject with actionable messages.
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/core@2.0.0-beta.4
