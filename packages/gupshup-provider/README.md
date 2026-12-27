# @botmesh/gupshup

**Gupshup WhatsApp API** transport for [`@botmesh/core`](https://github.com/andresayac/botmesh/tree/main/packages/core): sending through `POST /wa/api/v1/msg` (and `/wa/api/v1/template/msg`) and receiving through callbacks in **v2 format**. No SDK: everything goes through [`@botmesh/http`](https://www.npmjs.com/package/@botmesh/http)'s `secureFetch` (timeouts, size limits, anti-SSRF).

## Install

```bash
pnpm add @botmesh/core @botmesh/gupshup
```

> **Beta.** botmesh is in beta: a plain install gets the beta, and `@beta` always resolves to the newest one (`latest` is moved by hand after each publish).

## Requirements

1. A WhatsApp app in Gupshup: **app id**, **customer secret** (see [Authentication](#authentication)), **app name** (`src.name`) and the app **number**.
2. A callback URL configured in the console with **v2 payload**, including a secret token in the query: `https://bot.example.com/gupshup?token=<secret>`.

Gupshup does **not sign** its callbacks: the provider authenticates them with that token (constant-time comparison). Generate it URL-safe, e.g. `openssl rand -hex 32`. A base64 secret pasted raw also works (a literal `+` in the query is matched as `+`, not as a space), and so does the percent-encoded form (`encodeURIComponent(secret)`). Gupshup also recommends restricting by IP; do both in production.

## Usage

```ts
import express from 'express'
import { Bot } from '@botmesh/core'
import { GupshupProvider } from '@botmesh/gupshup'

const provider = new GupshupProvider({
  appId: process.env.GUPSHUP_APP_ID!,
  customerSecret: process.env.GUPSHUP_CUSTOMER_SECRET!,
  appName: 'MyBotApp',
  source: '917834811114',
  webhookToken: process.env.GUPSHUP_WEBHOOK_TOKEN!,
})

const bot = new Bot({ provider })
bot.when('hello', (ctx) => ctx.buttons('What do you need?', [
  { id: 'balance', title: 'Balance' },
  { id: 'agent', title: 'Agent' },
]))
bot.when('balance', (ctx) => ctx.reply('Your balance is…'))
await bot.start()

const app = express()
app.post('/gupshup', express.raw({ type: '*/*' }), async (req, res) => {
  res.sendStatus(await provider.ingestRequest({ url: req.originalUrl, body: req.body, headers: req.headers }))
})
app.listen(3000)
```

- `ingestRequest({ url, body, headers })` and `ingest(body, headers, url)` read the token from the query of `url` (`webhookTokenParam`, `token` by default) or, when it has none, from the header (`webhookTokenHeader`, `x-webhook-token` by default). Without `url`, `ingest(body, headers)` only reads the header.
- With [`@botmesh/server`](https://github.com/andresayac/botmesh/tree/main/packages/server) no route code is needed: the ingress passes the request path and query to `ingest()`, so `createIngress({ routes: [{ path: '/gupshup', provider }] })` accepts the `?token=` callback URL.
- Responses: `200` accepted (also the empty validation ping), `400` invalid JSON, `401` missing or wrong token.
- `allowUnsignedWebhooks: true` disables the token (isolated local development only).

## Identity

`chatId` = `senderId` = `sender.phone` (digits with country code, no `+`), which is exactly the `destination` the send API expects. Inbound messages carry the WhatsApp id; outbound ones the Gupshup `messageId` (= `gsId` in callbacks), so statuses, reactions and quotes of bot messages link through `gsId`.

A user with a WhatsApp username may arrive without a phone, named by a business-scoped id (`CO.1349…`). Turn on `enableBSUID` for the app, or Gupshup holds those messages. The provider keeps one id per person (the first one seen, preferring the phone) and sends to a BSUID through `userId`.

## Content

| Kind | Gupshup |
| --- | --- |
| `text` | `{ type: 'text' }` |
| `image` / `video` / `audio` / `voice` / `document` / `sticker` | `image` (`originalUrl`/`previewUrl`), `video`, `audio`, `file`, `sticker` (**public URL**) |
| `location` / `contact` | `location` / `contact` |
| `buttons` | `quick_reply` (≤ 3, `postbackText` = button `id`) → `list` (≤ 10, list button labelled `listButtonText`, default `'Options'`) → numbered text (a URL button keeps its link: `1. Pay: https://…`) |
| `list` | interactive `list` (`postbackText` = row `id`; > 10 rows → numbered text) |
| `template` | `/template/msg` with `{ id: name, params: components }` (`components` = array of strings or `{ params }`) |
| `native` (`provider: 'gupshup'`) | `message` object as-is |

Labels longer than WhatsApp allows are cut on a character (grapheme) boundary instead of being rejected by the API: quick-reply titles and the list button at 20 characters, section and row titles at 24, row descriptions at 72, footers at 60. Quick-reply titles must stay unique after the cut, or the send rejects `UnsupportedContentError`.

`platformData` in the send options overrides form fields (e.g. `{ source: '…' }` for another number).

Inbound: text, media (`ctx.media`, expiring URL `urlExpiry`), location, contact, quotes (`quoted`), `quick_reply`/`button_reply`/`list_reply` and template buttons → interactions (the `postbackText` arrives as `ctx.body`), reactions → `reaction` event, `message-event` → `status` (`enqueued`/`deleted` are discarded; `failed` carries `code` and `reason`).

## Authentication

Gupshup [stops accepting API keys on 31 March 2027](https://docs.gupshup.io/docs/cats). Set exactly one of:

- **`appId` + `customerSecret`**: the provider asks Gupshup for the 24-hour Customer App Token, keeps it in memory, renews it before it expires and once more if a send answers `401`. The customer secret is shown once in the Gupshup dashboard and lasts at most 90 days: rotate it before that, or sends reject with `GupshupApiError` naming it.
- **`token`**: a token you manage, sent as `Authorization: Bearer`; a function is asked before every send. Use it for the Universal Token of an app linked to a partner.
- **`apiKey`**: works until that date and logs a warning.

The token flow follows Gupshup's documentation and is tested against a simulator, not yet against a live account.

## Errors

`429` → `RateLimitedError` · "not opted in / inactive / invalid destination" → `RecipientUnreachableError` · "24 hours" → `OutsideSessionWindowError` · size → `PayloadTooLargeError` · the rest → `GupshupApiError` (`status`; a `401`/`403` says which settings to check). A network failure rejects `ProviderError` naming the code (`fetch failed (ECONNREFUSED)`). A `200` response with `status: 'error'` also rejects.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `appId` + `customerSecret` | one of the three is required | Generate and renew the Customer App Token. |
| `token` | — | Bearer token, or a function that returns it (Universal Token). |
| `apiKey` | — | **Deprecated**: `apikey` header; Gupshup stops accepting it on 31 March 2027. |
| `appName` | required | Gupshup app name (`src.name`). |
| `source` | required | The app's WhatsApp number, digits with country code. |
| `webhookToken` | required (unless `allowUnsignedWebhooks`) | Shared secret that authenticates callbacks (constant-time comparison). |
| `webhookTokenParam` | `'token'` | Query parameter read from the request URL (`ingestRequest()`, or `ingest()` with its third argument). |
| `webhookTokenHeader` | `'x-webhook-token'` | Header read by `ingest()` and `ingestRequest()`. |
| `allowUnsignedWebhooks` | `false` | Accept callbacks without the token. Isolated local development only. |
| `identityMap` | in memory | BSUID → phone links (`get`/`set`; any `Map`), so a user keeps the phone as their id across restarts. |
| `listButtonText` | `'Options'` (`DEFAULT_LIST_BUTTON_TEXT`) | Label of the list button when 4–10 buttons go out as a list (max 20 characters; e.g. `'Opciones'`). |
| `baseUrl` | `https://api.gupshup.io` | API base (a proxy or a local simulator). |
| `http` | `@botmesh/http` defaults | `secureFetch` options for every request. |
| `selfId` | `source` | The bot's own id. |
| `logger` | pino, `error` level | Any `LoggerLike`. `debug: true` is deprecated: pass a logger. |

## Entries

- `@botmesh/gupshup`: `GupshupProvider`, `GupshupApiError`, `toGupshupError`,
  `DEFAULT_LIST_BUTTON_TEXT`, the config types and the v2 callback types
  (`GupshupCallback`, the shape of `ctx.raw`). Covered by semver.
- `@botmesh/gupshup/internal`: the callback parser and the outbound mapper, for tests
  and custom tooling. **No semver**: they may change in any release.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Every callback is answered `401` | The token is missing or different (a proxy or console that re-encodes the URL can change it; prefer a hex secret): register the callback URL with `?token=<webhookToken>` and pass the request URL to `ingestRequest({ url })` / `ingest(body, headers, url)` (the `@botmesh/server` ingress does it), or forward the token in `webhookTokenHeader`. A proxy that strips the query string also causes it. |
| Callbacks answered `400` | The body is not the raw JSON Gupshup sent: mount the route with `express.raw`. Also check that the app sends **v2** payloads. |
| Nothing reaches the bot, no errors | The callback URL in the Gupshup console points elsewhere, or the empty validation ping was the only request (it is answered `200` and ignored). |
| Sends reject with `OutsideSessionWindowError` | WhatsApp's 24-hour window closed: send an approved template (`kind: 'template'`). |
| Sends reject with `RecipientUnreachableError` | The user has not opted in or the number is not on WhatsApp. |
| A media send rejects with `UnsupportedContentError` | Gupshup only takes media by **public URL**. |

## Notes

- Timestamps are epoch **milliseconds**.
- ESM only, Node.js 22.19 or later.

## Links

- [Channel guide](https://botmesh.afaya.com.co/guide/gupshup) · [Session window](https://botmesh.afaya.com.co/guide/session-window) · [Security](https://botmesh.afaya.com.co/guide/security) · [Troubleshooting](https://botmesh.afaya.com.co/guide/troubleshooting)
- [Changelog](https://github.com/andresayac/botmesh/blob/main/packages/gupshup-provider/CHANGELOG.md) · [Source](https://github.com/andresayac/botmesh/tree/main/packages/gupshup-provider) · [Issues](https://github.com/andresayac/botmesh/issues)
