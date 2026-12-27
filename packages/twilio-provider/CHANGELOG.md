# @botmesh/twilio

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
- 8c8be37: The same option now has the same name everywhere. `PostgresStore`, `PostgresDurability` and `MysqlStore` accept `url`, like the Redis and Mongo stores; `DiscordProvider`, `TwilioProvider` and `DialogflowClient` accept `baseUrl`, like the other channels. The previous names (`connectionString`, `uri`, `apiUrl`, `apiBaseUrl`) keep working; giving both with different values throws. The Redis classes take any partial `LoggerLike` as `logger`.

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
- bb1fd93: The request URL handed to `ingest()` (third argument) now carries the query string exactly as received instead of `URLSearchParams.toString()`, which re-encoded it. `IngressRequest` takes an optional `rawQuery` (filled by `createNodeHandler`, the Express/Fastify/Hono adapters and `createFetchHandler`; custom adapters that omit it keep the old behaviour) and `splitUrl()` returns it. Before, `TwilioProvider` with `webhookPath` behind `@botmesh/server` answered 403 to every correctly signed request whose console URL had a query such as `?tenant=a%20b`, `?flag`, `?next=/x` or `?t=~x`.
- c361ba3: Webhook params named like `Object.prototype` members (`constructor`, `toString`, `__proto__`…) are kept as plain own params: before, they read inherited members or swapped the params object's prototype, and the signature check rejected a correctly signed request. With `webhookPath`, `ingest(body, headers, requestUrl)` now takes the request's query string (which Twilio signs) when `webhookPath` has none; `@botmesh/server` passes it. The constructor rejects whitespace in `accountSid`, `authToken`, `apiKeySid`, `apiKeySecret` and `webhookUrl` and a `whatsapp:` `smsFrom`, and a REST 401 names the credentials to check.
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/core@2.0.0-beta.4
