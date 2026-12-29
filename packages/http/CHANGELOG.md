# @botmesh/http

## 1.0.0-beta.3

### Patch Changes

- 3d47c4a: - `@botmesh/http` requires `undici` 8.14.1 or later.
  - `@botmesh/evolution` is tested against Evolution API 2.3.8. The README covers two problems: an instance that stays `open` but delivers no messages, and `503 LICENSE_REQUIRED` with Evolution 2.4.

## 1.0.0-beta.2

### Patch Changes

- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.

## 1.0.0-beta.1

### Major Changes

- 79af076: First stable line: the public API of this package is frozen and covered by semver from 1.0.0 (alongside `@botmesh/core` 2.0.0). The breaking changes made during the alpha are listed in the other notes of this release and in the stable migration guides. `@botmesh/baileys` ships stable on the exact `@whiskeysockets/baileys` `7.0.0-rc14` pin, which is upstream's npm `latest` tag (there is no stable Baileys 7.x); moving to a newer upstream release is a minor or patch of `@botmesh/baileys` unless its public API changes (see the README's upstream upgrade policy).

### Minor Changes

- c60603f: **Breaking (types only):** `SecureFetchOptions` no longer extends `RequestInit`. It holds `method`, `headers`, `body` and `signal` plus the policy options (`allowHttp`, `allowPrivateHosts`, `timeoutMs`, `maxBytes`, `maxRedirects`, `resolver`, `fetch`). `redirect` is gone: it was always overridden with `'manual'`; use `maxRedirects`. Other `RequestInit` fields (`cache`, `keepalive`...) still type-check through a deprecated overload of `secureFetch`/`fetchBuffer` (`LegacySecureFetchOptions`) and are still forwarded to `fetch` until stable. A `ReadableStream` (or async iterable) `body` is sent as a streaming upload with no extra option: the client sets the `duplex: 'half'` fetch requires. `resolvePublicHost` is renamed `resolveHost` (it resolves any host; `assertSafeTarget` judges the answer); the old name stays as a deprecated alias.

### Patch Changes

- 2c9bfb4: `undici` `^8.12.3`: picks up the upstream fixes for the advisories reported against 8.8.
- 54ebba3: README rework for the stable line: one structure (what it is, install, quick start, options, errors, links), a single note about the prerelease dist-tag instead of hard-coded `@alpha` commands, no stale "alpha/experimental" banners, English examples and canonical option names only. Fixes wrong samples: `secureFetch` resolves `{ url, response, body }` with the body already read (the old sample called `response.json()`), the Meta webhook sample keeps the raw body with `express.raw()` (no `any` casts), the Meta pricing sample was not valid TypeScript, and the Redis Cluster sample passes `rootNodes` as URL strings. Documents the previously missing exports (`assertSafeTarget`, `isAllowedHostUrl`, `isPrivateAddress`, `graphRequest`, `DEFAULT_GRAPH_REQUEST_TIMEOUT_MS`) and the errors users hit (pnpm build scripts, `better-sqlite3` on Node.js 24.19, Graph `190`/`100`/`131030`, Telegram `404`).
- 5ad624e: The docs site is now published at https://andresayac.github.io/botmesh/. Each package's `homepage` points to its page there (the site root for `@botmesh/core`), and the README links to the guides open the site instead of the Markdown sources on GitHub (the `@botmesh/ai` README link to the side-effecting tools section also had a stale anchor).
- 949f9fa: A caller-supplied `fetch` works again: `secureFetch(url, { fetch: globalThis.fetch })` used to fail with an opaque `fetch failed` (`UND_ERR_INVALID_ARG`) because the pinned connection belongs to this package's undici. A custom `fetch` now gets no pinned dispatcher; URLs, redirects and DNS answers are still validated, and the docs say that DNS-rebinding protection is then up to that `fetch`. `isPrivateAddress()` also treats fully-qualified names (`localhost.`, `foo.localhost.`) as private.
- f4b0623: - `isPrivateAddress` (and so `secureFetch`) now judges the IPv4 embedded in an IPv4-translated IPv6 address (`::ffff:0:a.b.c.d`, RFC 2765), so `::ffff:0:127.0.0.1` or `::ffff:0:10.0.0.1` are blocked like their IPv4 forms.
  - `timeoutMs` now bounds the whole request even when a caller-supplied `fetch` or `resolver` ignores the abort signal: DNS resolution, waiting for the response headers and reading the body (also after a non-2xx status). The call rejects with the `TIMEOUT` error (or the caller's `signal` reason) instead of waiting forever; a response that arrives after the deadline is released unread.
- 28e8b2b: `secureFetch` now sends a `FormData` body as real `multipart/form-data`. The package's own undici did not recognize Node's global `FormData` and sent the string `"[object FormData]"` with `Content-Type: text/plain`, so every multipart upload made through `secureFetch` (for example TikTok image uploads) reached the server empty. The body is encoded with the runtime's encoder and sent with its boundary; a caller `Content-Type` is replaced because the boundary must match the body. Bodies sent through a custom `fetch` are untouched.

## 0.2.0-alpha.0

### Minor Changes

- 1af5d4c: Precise `SecureHttpError` codes. Out-of-range `timeoutMs`, `maxBytes` or `maxRedirects` now reject with `INVALID_OPTIONS`, and a non-2xx response in `fetchBuffer` rejects with `HTTP_STATUS` plus the response code in the new `error.status`; both used to reuse `INVALID_URL`, which now means only an unparseable URL or redirect `Location`. Code that matched `INVALID_URL` to catch HTTP failures must switch to `HTTP_STATUS`.
- f8c1d4f: Helpers for durable media references whose token is a hosted URL. `@bot-wa/http` adds `isAllowedHostUrl(url, { hosts, allowHttp?, maxLength? })`, a synchronous host allow-list check (a name also allows its subdomains, an IP literal only itself) for URLs read back from storage. `@bot-wa/graph-core` adds `META_MEDIA_HOSTS` (the Messenger/Instagram attachment CDNs), `serializeUrlMediaRef` and `rehydrateUrlMediaRef`, which the Messenger and Instagram providers use for `serializeMediaRef`/`rehydrateMediaRef`.

### Patch Changes

- c5f5090: `secureFetch` rejects right away (without any request) when the caller's `signal` is already aborted; before, the request went out ignoring it. A followed redirect's body is now released instead of left unread, and the per-hop connections are destroyed at the end: a server answering a redirect with a body that never ends could stall `secureFetch` forever (past `timeoutMs`).
- 9ec06c8: Security: `isPrivateAddress` now parses IPv6 and blocks forms that embed a private IPv4 (IPv4-mapped in hex such as `::ffff:7f00:1`, IPv4-compatible `::127.0.0.1`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, Teredo, site-local, `100::/64`). Cross-origin redirects also drop credential-looking headers (`apikey`, `x-api-key`, `xi-api-key`, `x-auth-token`, ...), and a `303` (or a `301`/`302` after a `POST`) continues as a body-less `GET`.
- ce7790f: Packaging: dependencies between `@bot-wa/*` packages are published as caret ranges (`^x.y.z`, from `workspace:^`) instead of exact versions, so npm dedupes a single `@bot-wa/core` instead of installing a second copy when one package lags a patch behind. Published READMEs use absolute GitHub links (relative links broke on npmjs.com), and `@bot-wa/core`/`@bot-wa/http` gain `repository.directory`, `homepage` and `bugs` metadata.
