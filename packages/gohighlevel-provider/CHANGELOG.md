# @botmesh/gohighlevel

## 1.0.0-beta.3

### Patch Changes

- 03282ca: - Buttons with a `url` keep their link where the channel shows them as text (Evolution, WPPConnect, Twilio, HighLevel and Instagram): `1. Pay: https://…`. The customer used to get only the title. Lists shown as text keep the description of each row.
  - Instagram: a button with `url` is part of the text and no longer a quick reply, which could not open it.
  - Messenger: the `caption` of an image, video or document is sent as a text message right after it. It was dropped.
- Updated dependencies [dc74996]
- Updated dependencies [a15c932]
- Updated dependencies [c725b42]
- Updated dependencies [cc97123]
  - @botmesh/core@2.0.0-beta.7

## 1.0.0-beta.2

### Minor Changes

- 72e0671: Messages are no longer lost when the bot cannot take them.
  
  - A channel now learns whether the bot accepted a message: recorded in the journal or, without durability, stored and queued. Webhooks answer 503 when it was not (stopped, stopping, or the store or journal is down), Telegram polling keeps its offset and IMAP its cursor, so the message is delivered again.
  - **`provider.ingest()` may return a promise:** use `await provider.ingest(...)` in your own webhook routes. `@botmesh/server` needs no change.
  - When the store or journal fails, the bot also retries the message after 1, 5 and 15 seconds. With durability, what arrives while the bot stops is journaled and processed on the next start.
  - `metrics().dropped` gains `stopped` and `failed`. `InboundFeed`, `ingestStatus` and `InboundNotAcceptedError` in `@botmesh/core/spi` help custom providers.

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

## 1.0.0-beta.1

### Patch Changes

- cbccd99: The bundled webhook key is the one HighLevel signs with since 2026-12-21 07:30 UTC; with the old one every webhook was answered `401`. `publicKey` also takes an array (any key may match), so a future rotation can be configured in advance, and the first signature mismatch is logged as an error instead of a warning.

## 1.0.0-beta.0

### Major Changes

- b1713db: First npm release of the Discord, Twilio, Gupshup, email and HighLevel channels (they were
  private workspace packages). The API was frozen for the release: each main entry keeps what an
  application needs (provider class, config types, typed error mapper, signature helpers) and is
  covered by semver; the wire mappers, gateway/REST clients, MIME helpers and payload types moved
  to a new `/internal` entry with no semver promise. `debug` is deprecated in favour of `logger`
  and Discord's `GatewayIntents` is frozen.

### Patch Changes

- ea39765: Email `InboundMessage` bodies (HTML) now arrive as plain text in `ctx.body`, with the subject,
  thread id and email message id in `ctx.chat.platformData`; `ctx.raw.body` keeps the HTML.
  `accessToken` is validated at construction (string, no `Bearer ` prefix, no spaces, line breaks or
  non-ASCII characters, which made every send fail with an error quoting the token), `baseUrl` must be
  an absolute http(s) URL, and channel names in `defaultChannel` / `platformData.type` match in any
  casing. Entity and channel-name lookups ignore `Object.prototype` names, so an email
  containing `&constructor;` or a webhook `messageType` of `constructor` no longer injects function
  source into `ctx.body` or the chat's channel.
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/core@2.0.0-beta.4
