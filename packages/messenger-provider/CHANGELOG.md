# @botmesh/messenger

## 1.0.0-beta.2

### Patch Changes

- e75e09b: - Messenger and Instagram: the notices Meta sends the business when its Business Agent hands a chat over (`admin_text`, `handoff_reason`) are dropped, and so is any message without text, attachments or payload. The bot used to answer them to the customer, or take them as the customer's reply.
  - Cloud API: when Meta delivers to a `wa_id` other than the number used (`+57…`, Mexico, Brazil), the receipts and replies of that person keep the chat id you sent to. They used to open a second chat, so the flow never saw the answer and the queued messages never left.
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

### Patch Changes

- The package homepage and the README's channel guide link point at the channel's own docs page (the channels guide is now split into one page per channel).
- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.
- 0f4e2b5: `typing()` accepts the third parameter of `IProvider.typing`.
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
- Updated dependencies [71b9b9c]
  - @botmesh/core@2.0.0-beta.5
  - @botmesh/graph-core@1.0.0-beta.3
  - @botmesh/http@1.0.0-beta.2

## 1.0.0-beta.0

### Major Changes

- 2a2f9b2: First public release. `@botmesh/messenger` (Facebook Messenger Send API) and `@botmesh/instagram` (Instagram DMs through the Messenger API for Instagram) were private workspace packages and are now published alongside the other public packages, with their API frozen and covered by semver from 1.0.0.
  
  - Main entries keep what an application needs: the provider, its config, the typed error mapper (`toMessengerError` / `toInstagramError`), the send response type and the webhook payload types. Instagram exports the webhook sub-types it was missing (`IgEntry`, `IgMessage`, `IgAttachment`, `IgAttachmentPayload`, `IgReaction`, `IgPostback`), and `GraphSendResponse` is now `InstagramSendResponse`.
  - The wire helpers moved to a new `/internal` entry with no semver promise: `parseInbound`, `toOutbound` and `toOutboundMessages` in `@botmesh/messenger/internal`; `GraphClient`, `parseInbound` and `toOutbound` in `@botmesh/instagram/internal`.
  - Removed before the first publish: the `toProviderError` aliases and the `verifyChallenge` / `verifySignature` re-exports (use `provider.verifyChallenge(query)` and `provider.ingest()`, or import them from `@botmesh/graph-core`).
  - The `debug` option is deprecated: pass a `logger` (any `LoggerLike`).
  
  What to change when upgrading from a workspace copy: "Upgrade notes: channels and plugins" in the guide (`docs/guide/upgrade-channels-plugins.md`).

### Patch Changes

- 48d1479: Fixes from the beta release test:
  
  - No outbound text is cut or rejected: a list sends its text before the generic template (the template has no header, so the text was dropped), button text past the template's 640 characters goes first as plain text, `buttons` with no buttons is plain text, and card or list text over 2000 characters is split into several messages instead of failing at Graph.
  - Button and template labels are cut on grapheme boundaries (an emoji ZWJ sequence was split into a different symbol).
  - Inbound: a `message_edits` webhook arrives as a message with the original id (new `isEditedMessage()` export); every attachment of a multi-attachment message reaches the bot (ids `<mid>`, `<mid>#2`…; only the first one did); a location keeps the place name Meta sends next to its payload; a shared link (`fallback` attachment) is a text message with its title and URL instead of a "document" whose download fetched the web page; a postback without `mid` gets a stable id from its timestamp, so a Meta retry is deduplicated.
  - Message tags: `options.platformData` sets `tag`, `messaging_type`, `notification_type` and `persona_id` (a tag implies `MESSAGE_TAG`; a wrong type throws a `TypeError`; other keys are ignored). The README pointed to `ctx.sendNative()` for tags, which could not set them.
  - The page id and API version are URL-encoded in the Send API path.
- 591b510: `CloudAPIProvider.ingest()` and `MessengerProvider.ingest()` answer `503` while the provider is stopped (after `bot.stop()`, until the next `bot.start()`), like `@botmesh/instagram` and `@botmesh/telegram`. Before, a webhook that arrived while the bot was stopped was acknowledged with `200` and the message was lost; now Meta delivers it again after the restart.
- Updated dependencies [591b510]
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/graph-core@1.0.0-beta.2
  - @botmesh/core@2.0.0-beta.4
