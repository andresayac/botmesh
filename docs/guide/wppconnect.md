# WPPConnect

[WPPConnect Server](https://github.com/wppconnect-team/wppconnect-server),
a self-hosted gateway on WhatsApp Web (WA-JS). REST with a Bearer token;
webhooks authenticated with a token in the webhook URL.

::: warning Unofficial: the number can be banned
Automating WhatsApp Web can break WhatsApp's terms. Use a number you can afford to lose and
avoid bulk sends. This provider does not pace its sends. The official route is the
[WhatsApp Cloud API](/guide/whatsapp-cloud-api).
:::

## Install

```bash
pnpm add @botmesh/core @botmesh/wppconnect
```

::: warning Check the server version
Use `wppconnect/server-cli:1.3.103` (server 2.10.103) or later. Servers older
than 2.10.77 let anyone who reaches the port delete folders or restore sessions
without the secret, and the npm releases `@wppconnect/server` 2.10.82–2.10.83 and
`@wppconnect-team/wppconnect` 2.4.1 and 2.4.3 (15–16 November 2026) stole
credentials: if you installed the server from npm on those days, rotate them.
Never expose its port to the internet.
:::

## Usage

```ts
import { WPPConnectProvider } from '@botmesh/wppconnect'

const provider = new WPPConnectProvider({
  baseUrl: 'http://localhost:21465',
  session: 'my-bot',
  secretKey: process.env.WPP_SECRET_KEY!,       // or token: '<generated bearer>'
  webhookToken: process.env.WPP_WEBHOOK_TOKEN!, // webhook URL: …/webhooks/wpp?token=<it>
})
// POST /webhooks/wpp → res.sendStatus(await provider.ingest(body, headers, req.originalUrl))
```

- `ingest()` is **async** and takes the request URL as third argument,
  because wppconnect-server cannot add headers: the token travels in the
  query string.
- Unknown LIDs are resolved to phone numbers (`contact/pn-lid`) before
  emitting.
- `markRead` marks the whole chat as seen; buttons and lists degrade to
  numbered text.
- The connection follows the server's `status-find` webhooks: `isLogged` /
  `qrReadSuccess` → `ready`, `notLogged` and `qrcode` → `authenticating`,
  unlinking the device from the phone (`disconnectedMobile`) → `closed`
  with `sessionInvalid`. `bot.stop()` does not close the session on the
  server.

## Next steps

- [Channels](/guide/channels): choosing a channel, the capability matrix and the cross-channel contract.
- [Evolution API](/guide/evolution): the other self-hosted gateway, sharing `@botmesh/wa-gateway-kit`.
- [Webhook server](/guide/server): mount the provider with `@botmesh/server`.
- [Package README](https://github.com/andresayac/botmesh/tree/main/packages/wppconnect-provider)
