# @botmesh/discord

## 1.0.0-beta.2

### Patch Changes

- c725b42: - Discord: the first message sent after deferring a slash command or a modal takes the place of the "thinking…" reply. It used to stay on screen until Discord showed it as failed. The core sets `SendOptions.interactionId` on that message; buttons and menus do not change.
- cc97123: - `ConnectionUpdate.terminal`: `true` on a `'closed'` the provider will not recover from by itself (Baileys out of reconnection attempts, session taken over or unreadable; a token Discord or Telegram rejects; another Telegram poller). The deployment guides use it to end the process when a restart helps. Before, a bot out of attempts looked like one that was still retrying, and its health check kept passing.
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
- 8c8be37: The same option now has the same name everywhere. `PostgresStore`, `PostgresDurability` and `MysqlStore` accept `url`, like the Redis and Mongo stores; `DiscordProvider`, `TwilioProvider` and `DialogflowClient` accept `baseUrl`, like the other channels. The previous names (`connectionString`, `uri`, `apiUrl`, `apiBaseUrl`) keep working; giving both with different values throws. The Redis classes take any partial `LoggerLike` as `logger`.

### Patch Changes

- 5a69dca: Stopping or restarting while the gateway is still connecting no longer ends the process.
- f852178: `ws` 8.23 or later, which fixes a security advisory.
- The package homepage and the README's channel guide link point at the channel's own docs page (the channels guide is now split into one page per channel).
- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.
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

- a340249: Release review fixes. Ids and interaction tokens are percent-encoded as single REST path
  segments (an empty, `.` or `..` id rejects with `ProviderError`), so a crafted chat or message
  id can no longer reach another route with the bot token. Every sent message carries
  `allowed_mentions` (new `allowedMentions` option, default `{ parse: ['users'] }`), so echoed
  text cannot ping `@everyone`, `@here` or roles; a quoted reply still pings the replied author
  (`replied_user: true` unless `allowedMentions.replied_user` is `false`). A caption over 1024 characters no longer
  breaks the upload (the alt text is cut). A message without text or file arrives as `sticker`
  or `unknown`, never as an empty text; guild interactions carry `chat.platformData.guildId`.
  A second `start()`, also one overlapping another `start()` or a `stop()`, closes the
  previous gateway and never leaves an orphan socket, and frames from a superseded socket are
  ignored. An explicit `undefined` keeps the config defaults; a `Bot `-prefixed token, a
  negative `reconnectDelayMs` or non-integer `intents` throw clear errors. 40003 `retry_after`
  is validated. `GatewayIntents` gains the scheduled-events, auto-moderation and poll bits.
  The alpha aliases `toProviderError`, `autoAckMs` and the `"<id>:<token>"` interaction form
  were removed before the first publish.
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/core@2.0.0-beta.4
