# Channels (providers)

The bot engine (`@botmesh/core`) does not know about any transport. A
**provider** connects it to one channel: it receives the channel's events,
turns them into neutral `InboundEvent`s and sends `OutboundContent` back. The
same flows, triggers and plugins run on every channel; only the constructor
changes.

```ts
import { Bot } from '@botmesh/core'

const bot = new Bot({ provider }) // any provider below
```

Install the core plus the channel you need:

```bash
pnpm add @botmesh/core @botmesh/baileys   # or @botmesh/meta, @botmesh/telegram, @botmesh/discord, @botmesh/twilio...
```

## Available channels

Each channel has its own page with setup, options and limits.

| Channel | Package | Connects by | What you need |
| --- | --- | --- | --- |
| [WhatsApp Web (Baileys)](/guide/baileys) | `@botmesh/baileys` | its own socket | A WhatsApp number to link by QR or code. **Unofficial** |
| [WhatsApp Cloud API](/guide/whatsapp-cloud-api) | `@botmesh/meta` | webhook | A Meta app with a WhatsApp number. Official |
| [Evolution API](/guide/evolution) | `@botmesh/evolution` | webhook | Your own Evolution API v2 server. **Unofficial** |
| [WPPConnect](/guide/wppconnect) | `@botmesh/wppconnect` | webhook | Your own WPPConnect Server. **Unofficial** |
| [Twilio](/guide/twilio) | `@botmesh/twilio` | webhook | A Twilio account: WhatsApp, SMS and MMS |
| [Gupshup](/guide/gupshup) | `@botmesh/gupshup` | webhook | A Gupshup app with a WhatsApp number |
| [HighLevel](/guide/gohighlevel) | `@botmesh/gohighlevel` | webhook | A HighLevel location: SMS, WhatsApp, email, Facebook, Instagram, live chat |
| [Messenger](/guide/messenger) | `@botmesh/messenger` | webhook | A Meta app and a Facebook Page |
| [Instagram](/guide/instagram) | `@botmesh/instagram` | webhook | A Meta app and a professional account linked to a Page |
| [Telegram](/guide/telegram) | `@botmesh/telegram` | polling or webhook | A bot token from @BotFather |
| [Discord](/guide/discord) | `@botmesh/discord` | its own socket | A bot token from the developer portal |
| [Email](/guide/email) | `@botmesh/email` | IMAP and SMTP | A mailbox |
| [TikTok](/guide/tiktok) | `@botmesh/tiktok` | webhook | Access to the TikTok API for Business |

All of them are on npm except `@botmesh/tiktok`, which is implemented and tested
but private: use it from a clone of the monorepo. Versions and tags are in
[Packages and versions](/guide/packages).

::: tip Try a channel without an account
The [terminal simulator](/guide/dev-simulator) lets you chat with your bot with
no app, phone number or public URL. From a clone of the monorepo, the
[platform sandbox](/guide/sandbox) also runs most of the real providers against local
simulators of each platform.
:::

## Choosing a channel

### Which WhatsApp?

- **Official, for a business that cannot lose its number:** `@botmesh/meta`.
  Native buttons, lists, templates and [WhatsApp Flows forms](/guide/forms). It
  needs a public HTTPS webhook, and outside the
  [24-hour window](/guide/session-window) you can only send templates.
- **You already pay for Twilio, Gupshup or HighLevel:** use that account with its
  provider. They are official routes to WhatsApp too, with the same 24-hour window.
- **Groups, or no Meta account:** `@botmesh/baileys`. It links as a WhatsApp Web
  device, with no public server and no cost per message.
- **You already run Evolution API or WPPConnect:** their providers talk to that
  server over REST and receive its webhooks.

::: warning Baileys, Evolution API and WPPConnect are unofficial
The three automate WhatsApp Web. That can break WhatsApp's terms and end with the
number banned. Use a number you can afford to lose, write only to people who
expect it and avoid bulk sends. Baileys paces its sends by default
([rate limiting](/guide/rate-limiting)); the two gateways do not.
:::

### Socket, polling or webhook

- **Socket or polling** (the provider opens the connection): Baileys, Discord,
  Telegram by default, and email over IMAP. Nothing to expose to the internet.
- **Webhook** (`capabilities.pushIngress: true`): all the others, and Telegram with
  `polling: false`. **Your** HTTP server receives the POST and hands the **raw
  body** and the headers to `provider.ingest()`, which checks the signature or
  token and returns the HTTP status to answer.

For webhooks use [`@botmesh/server`](/guide/server) (`pnpm add @botmesh/server`). It
takes care of the raw body, size limits, timeouts, health endpoints and Meta's
`GET` handshake, on `node:http`, Express, Fastify and Hono:

```ts
import { createServer } from 'node:http'
import { createIngress, createNodeHandler } from '@botmesh/server'

const ingress = createIngress({ routes: [{ path: '/webhook', provider }], bot })
createServer(createNodeHandler(ingress)).listen(3000) // also /healthz and /readyz
```

Without it, a route in any framework is enough. Read the body **as bytes**
(the signature covers the exact bytes, so never pass a re-serialized JSON
object) and answer with the status `ingest()` returns:

```ts
import { createServer } from 'node:http'
import { Bot } from '@botmesh/core'
import { CloudAPIProvider } from '@botmesh/meta'

const provider = new CloudAPIProvider({
  accessToken: process.env.META_TOKEN!,
  phoneNumberId: process.env.META_PHONE_ID!,
  verifyToken: process.env.META_VERIFY_TOKEN!,
  appSecret: process.env.META_APP_SECRET!,
})
const bot = new Bot({ provider })
await bot.start()

createServer(async (req, res) => {
  const url = URL.parse(req.url ?? '/', 'http://localhost')
  if (!url) return void res.writeHead(400).end() // e.g. `GET //`
  if (url.pathname !== '/webhook') return void res.writeHead(404).end()
  if (req.method === 'GET') { // Meta's subscription handshake
    const challenge = provider.verifyChallenge(Object.fromEntries(url.searchParams))
    return void (challenge ? res.writeHead(200).end(challenge) : res.writeHead(403).end())
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      if ((size += chunk.length) > 1024 * 1024) return void res.writeHead(413).end() // 1 MiB cap
      chunks.push(chunk)
    }
  } catch {
    return void res.destroy() // client aborted mid-upload: drop it, never crash the process
  }
  res.writeHead(await provider.ingest(Buffer.concat(chunks), req.headers)).end()
}).listen(3000)
```

The other webhook providers follow the same pattern. Messenger and Instagram have the
same `GET` handshake; Telegram has none. Providers whose authentication covers the
URL take it too: `ingest(body, headers, url)` on WPPConnect, and
`ingestRequest({ url, body, headers })` on Twilio and Gupshup.

- **Always `await` `ingest()`.** It answers once the bot has accepted the message
  (stored and queued), without waiting for your handlers. If the bot is stopped or its
  store is down it returns `503`, and most platforms deliver the message again.
- **The webhook credential is required.** Without its app secret, auth token or shared
  token, the constructor throws. `allowUnsignedWebhooks: true` skips the check: only
  for isolated local development. HighLevel needs none, because its public key is
  bundled.

## Capability matrix

What each provider does today; the platform behind it may offer more.

### What the bot can send

| Provider | Buttons | Lists | Polls | Reactions | Edit | Delete | Templates | Forms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Baileys | with `interactive: 'native'` | with `interactive: 'native'` | yes | yes | yes (text) | yes | no | field by field |
| Cloud API (`meta`) | yes (3) | yes | no | yes | no | no | yes | native (WhatsApp Flows) |
| Evolution | no | no | yes | yes | yes (text) | yes | no | field by field |
| WPPConnect | no | no | yes | yes | yes (text) | yes | no | field by field |
| Twilio | no | no | no | no | no | no | yes | field by field |
| Gupshup | yes (3) | yes | no | no | no | no | yes | field by field |
| HighLevel | no | no | no | no | no | no | yes | field by field |
| Messenger | yes (3) | yes | no | no | no | no | no | field by field |
| Instagram | yes (13 quick replies) | no | no | no | no | no | no | field by field |
| Telegram | yes | no (inline keyboard) | yes | yes | yes | yes | no | field by field |
| Discord | yes (25) | yes | yes | yes | yes | yes | no | field by field |
| Email | no | no | no | no | no | no | no | field by field |
| TikTok | yes (3, in DMs) | yes (3 rows, in DMs) | no | no | no | no | no | field by field |

A "no" does not break your flow, except in polls and templates:

- **Buttons and lists** go out as a numbered text menu, with the link of each button
  and the description of each row. On Telegram a list is an inline keyboard.
- **`ctx.edit`** sends a new message, **`ctx.react`** resolves `{ skipped: true }`
  and **`ctx.delete`** does nothing.
- **Polls and templates** reject with `UnsupportedContentError`.
- **Forms** (`flow().form()`) are a WhatsApp Flow on the Cloud API; elsewhere the bot
  asks for each field with a message.

### Files and other content

| Provider | Media from | Sticker | Location | Contact | Card | `ctx.quote` |
| --- | --- | --- | --- | --- | --- | --- |
| Baileys | file, buffer or URL | yes | yes | yes | image and text | yes |
| Cloud API (`meta`) | file, buffer or URL | yes | yes | yes | yes | yes |
| Evolution | file, buffer or URL | yes | yes | yes | image and text | yes |
| WPPConnect | file, buffer or URL | yes | yes | yes | image and text | yes |
| Twilio | public URL | as an image | yes (WhatsApp) | no | no | without the quote |
| Gupshup | public URL | yes | yes | yes | no | without the quote |
| HighLevel | public URL | no | no | no | no | yes |
| Messenger | public URL | no | no | no | yes | without the quote |
| Instagram | public URL | no | no | no | text, then the image | without the quote |
| Telegram | file, buffer or URL | yes | yes | yes | yes | yes |
| Discord | file, buffer or URL | as an image | as text | as text | yes | yes |
| Email | file, buffer or URL | as an attachment | as text | as text | as text | yes (thread) |
| TikTok | images only, in DMs | no | no | no | no | yes (DMs) |

Here a "no" rejects with `UnsupportedContentError`. For what a channel has and the core
does not, use `ctx.sendNative('<provider id>', payload)`: it sends a payload of that
channel's own API, such as Baileys carousels.

### What reaches the bot

| Provider | Edits | Deletes | Reactions | Poll votes | Location | Contacts | Delivery status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Baileys | yes | yes | yes | yes | yes | yes | yes |
| Cloud API (`meta`) | no | no | yes | no | yes | yes | yes |
| Evolution | no | yes | yes | no | yes | yes | yes |
| WPPConnect | no | yes | yes | no | yes | yes | yes |
| Twilio | no | no | no | no | yes | no | yes |
| Gupshup | no | no | yes | no | yes | yes | yes |
| HighLevel | no | no | no | no | no | no | no |
| Messenger | yes | no | yes | no | yes | no | no |
| Instagram | no | yes | yes | no | yes | no | no |
| Telegram | yes | no | no | yes | yes | yes | no |
| Discord | yes | yes | no | no | no | no | no |
| Email | no | no | no | no | no | no | bounces only |
| TikTok | no | no | yes | no | no | no | yes |

- Text, media and button presses arrive on every channel. Evolution, WPPConnect, Twilio,
  HighLevel and email show buttons as text, so the answer is the text the person types.
- **Calls** (`bot.on('call')`) arrive on Baileys, Evolution, WPPConnect and HighLevel, and
  **group changes** (`bot.on('group')`) on Baileys, Evolution and WPPConnect.
- A message with several files arrives as one message per file on Messenger, Instagram and
  Twilio. Discord and HighLevel deliver the first one; the rest are in `ctx.raw`.
- How to read each one: [Messages & media](/guide/messages#receive-media).

### Presence, groups and streaming

| Provider | Typing | Mark as read | Groups | `ctx.stream` |
| --- | --- | --- | --- | --- |
| Baileys | yes | yes | yes | chunks |
| Cloud API (`meta`) | no | yes | no | chunks |
| Evolution | yes | yes | yes | chunks |
| WPPConnect | yes | yes (the whole chat) | yes | chunks |
| Twilio | yes (WhatsApp) | no | no | chunks |
| Gupshup | no | no | no | chunks |
| HighLevel | no | in the CRM only | no | chunks |
| Messenger | yes | yes | no | chunks |
| Instagram | yes | yes | no | chunks |
| Telegram | yes | no | yes, with topics | draft |
| Discord | yes | no | yes | edit |
| Email | no | no | no | chunks |
| TikTok | yes (DMs) | yes (DMs) | no | chunks |

- **`ctx.stream`**: `draft` shows a native preview and then one final message (Telegram
  private chats; edits elsewhere), `edit` updates one message as the text grows, and
  `chunks` sends sentence-sized messages. See [Streaming replies](/guide/streaming).
- **Group administration** (members, admins, invite links) is available on Baileys, in
  `provider.groups`. See [Sub-APIs](/guide/sub-apis).

### Text format

Producers of Markdown, such as `@botmesh/ai`, convert it to what each channel shows.
`ctx.textFormat` tells you which one applies:

- `'whatsapp'` (`*bold*`, `_italic_`, `~strike~`): Baileys, Cloud API, Evolution,
  WPPConnect, Gupshup, and the WhatsApp chats of Twilio and HighLevel.
- `'markdown'`: Discord.
- `'plain'` (no markup): Telegram, Messenger, Instagram, TikTok, and the other chats of
  Twilio and HighLevel.
- Email declares none, so its text goes out untouched.

## In production

| Provider | With several replicas | Free-form replies | Longest text |
| --- | --- | --- | --- |
| Baileys | one connects | always | 65,536 |
| Cloud API (`meta`) | all receive | 24 h | 4096 |
| Evolution, WPPConnect | all receive | always | 65,536 |
| Twilio | all receive | 24 h on WhatsApp | 1600 |
| Gupshup | all receive | 24 h | 4096 |
| HighLevel | all receive | depends on the contact's channel | not declared |
| Messenger | all receive | 24 h | 2000 |
| Instagram | all receive | 24 h | 1000 bytes |
| Telegram | one with polling, all with a webhook | always | 4096 |
| Discord | one connects | always | 2000 |
| Email | one with IMAP | always | not declared |
| TikTok | all receive | 48 h | 6000 in DMs, 150 in comments |

- **Replicas.** "One connects" means the account allows a single connection. Turn on
  [coordination](/guide/replicas) so that only the elected replica opens it.
- **Free-form replies** count from the person's last message. After that, the send rejects
  with `OutsideSessionWindowError`: on WhatsApp send a template
  ([24-hour window](/guide/session-window)).
- **Longest text.** The core splits a longer text into several messages
  ([details](/guide/messages#long-text-is-split-automatically)).
- **After a stop.** Baileys processes what arrived in the last 24 hours when it reconnects
  (`offlineMessages`). Email resumes after the last message it processed, if you save its
  cursor in a store. Telegram and the webhook platforms deliver it again.
- **When a channel closes for good**, `bot.on('connection')` reports `terminal: true`:
  the provider will not reconnect by itself. See [Health checks](/guide/deploy#health-checks).

## Cross-channel contract

The same rules hold on every channel, so a bot behaves the same wherever it runs.
Provider authors check them with the helpers of `@botmesh/core/testing`
(see [Testing](/guide/testing#provider-contracts)).

- **One id per person.** `ctx.sender` is the same for the same person in every event,
  even when the platform uses several ids (see
  [Identity per transport](/guide/messages#identity-per-transport)).
- **Timestamps are epoch milliseconds**, in messages, interactions and delivery statuses.
  When the platform gives no time (Twilio, a Telegram button), it is the receive time.
- **What a channel cannot do is absent.** `typing`, `markRead`, `editMessage` and
  `deleteMessage` exist on the provider only if they really work, and their flag in
  `provider.capabilities` says so.
- **Presence never fails for lack of connection.** While the channel is disconnected,
  `ctx.typing()` and `ctx.markRead()` do nothing; `metrics().presenceSkipped` counts them.
- **Too many options reject** with `UnsupportedContentError` on the Cloud API, Messenger,
  Instagram and Discord. Baileys, Gupshup and TikTok fall back to numbered text.
- **A local file that cannot be read** rejects with `UnsupportedContentError`, with the
  original error in `cause`.
- **Waits are bounded.** Every REST call has a timeout, and a `RateLimitedError` never
  asks for more than 24 h.
- **An edit keeps the original id.** It arrives as a message with the new text and the
  same `ref.id`. `isEditedMessage(ctx)`, exported by the Baileys, Telegram, Discord and
  Messenger packages, tells it apart. `editedMessages: 'ignore'` drops edits (all but
  Messenger, where you choose it by subscribing to `message_edits`).
- **A delete names its author** when the platform says who it was, and the bot erases the
  stored content (see [Deleted messages](/guide/messages#deleted-messages)).
- **Poll votes have one shape** on Baileys and Telegram:
  `bot.on('poll', (vote) => …)`, with the current tally of every option.
- **Errors are typed.** Every provider rejects with the `ProviderError` classes of the
  core, and exports its mapper as `to<Channel>Error` (`toTelegramError`,
  `toTwilioError`…; the Cloud API uses `toGraphError` from `@botmesh/graph-core`).

If you ran a bot on an early 2.0 alpha, some of this changed: see
[Upgrade notes: channels & plugins](/guide/upgrade-channels-plugins#every-channel).

## Next steps

- [Messages & media](/guide/messages): what each helper does.
- [Webhook server](/guide/server): mount webhook channels with `@botmesh/server`.
- [Replicas](/guide/replicas): run several copies of the same bot.
- [Privacy](/guide/privacy): what each part stores and how to erase it.
- [Platform sandbox](/guide/sandbox): test the real providers without accounts.
