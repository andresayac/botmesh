# @botmesh/server

## 1.0.0-beta.1

### Minor Changes

- 0a89d81: Slow connections can no longer block every webhook. Bodies being received used to count against `maxConcurrent`, so 64 unauthenticated connections sending a byte at a time left all routes answering 503. They now have their own limit, `maxReading` (256): past it the oldest unfinished body is dropped with 408. `maxConcurrent` only counts webhooks being ingested.

### Patch Changes

- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.
- a4f03f4: A webhook rejected with 413 is logged as an error that names the provider and how to fix it.

## 1.0.0-beta.0

### Major Changes

- 821d766: First public release of `@botmesh/server` (webhook ingress: raw body, size and time limits, concurrency cap, health endpoints, adapters for `node:http`, Express, Fastify and Hono), `@botmesh/events` (event envelopes, leased journals with fencing tokens, `EventWorker` with retries and a dead-letter state, and the bot durability backend in `@botmesh/events/durability`) and `@botmesh/otel` (OpenTelemetry tracer and `bot.metrics()` bridge for `@botmesh/core`). Their API is frozen and covered by semver from 1.0.0. Engine helpers left the main entries: `normalizePath`/`splitUrl` are in `@botmesh/server/internal` and `SpanMetrics`/`METRIC_SOURCE_KEYS` in `@botmesh/otel/internal` (no semver); the `__testing` seam of `@botmesh/events` is no longer exported, and its `AppendLogOptions` type is.

### Patch Changes

- 591b510: README fixes: the `@botmesh/server` examples mount `TelegramProvider` without the `body: 'text'` it no longer needs; `@botmesh/graph-core` names Messenger and Instagram as its other dependents; Twilio explains that the core splits text over 1600 characters; Gupshup's `webhookTokenParam` is also read by `ingest()` with a URL; Evolution says poll votes are not emitted as `'poll'` events yet (it named a `poll-vote` event that does not exist); and the prerelease notes of the packages first published in the beta no longer mention an older alpha.
- bb1fd93: The request URL handed to `ingest()` (third argument) now carries the query string exactly as received instead of `URLSearchParams.toString()`, which re-encoded it. `IngressRequest` takes an optional `rawQuery` (filled by `createNodeHandler`, the Express/Fastify/Hono adapters and `createFetchHandler`; custom adapters that omit it keep the old behaviour) and `splitUrl()` returns it. Before, `TwilioProvider` with `webhookPath` behind `@botmesh/server` answered 403 to every correctly signed request whose console URL had a query such as `?tenant=a%20b`, `?flag`, `?next=/x` or `?t=~x`.
- a472dda: Release-test fixes: an `ingest()` status is used only when it is an integer 200-599 (a `1xx` code used to hang the client on `node:http` and throw on the fetch path), `205` no longer throws in `serveFetch`/Hono, `/readyz` answers `503` instead of rejecting when `bot.getConnectionState()` throws, absolute-form request targets are routed by their path, and configuration mistakes (missing `routes`, an unknown `body` mode, `healthPath` equal to `readyPath`, a `bot` without `getConnectionState()`, a timeout `setTimeout` would clamp to 1 ms, an invalid `close()` timeout) throw a `TypeError` naming the option. The docs now say that the request URL reaches `ingest()` as its third argument.
- 63b7713: Headers returned by `ingest()` as `{ status, body, headers }` now replace the ingress's own headers case-insensitively (`Content-Type` no longer yields `application/json; charset=utf-8, application/json`), and framing/hop-by-hop headers (`content-length`, `transfer-encoding`, `connection`, `keep-alive`, `upgrade`, `proxy-connection`, `te`, `trailer`) are dropped, so a result can no longer produce a response with conflicting lengths that clients reject.
