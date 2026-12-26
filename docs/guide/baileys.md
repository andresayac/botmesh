# Baileys (WhatsApp Web)

WhatsApp Web through [Baileys](https://github.com/WhiskeySockets/Baileys).
Links with a QR code (or a pairing code, `pairingPhoneNumber`) and keeps the session in
`sessionsDir` (`./sessions/<session>`): later starts reconnect without a QR. It
depends on the exact `@whiskeysockets/baileys` `7.3.1`; the README explains the pin and the upgrade policy.

## Install

```bash
pnpm add @botmesh/core @botmesh/baileys
```

## Usage

```ts
import { BaileysProvider } from '@botmesh/baileys'

const provider = new BaileysProvider({ session: 'my-bot' })
```

- Socket owned by the provider, with reconnection and backoff
  (`reconnect: { maxAttempts, baseMs, capMs }` tunes it, `false` turns it
  off).
- LID and phone-number forms of a user are merged into one stable
  `senderId`.
- Buttons and lists are numbered text by default. `interactive: 'native'` sends real
  ones (up to 10 reply buttons or 3 links) and a tap arrives with the button `id`.
  `ctx.sendNative('baileys', …)` adds carousels, call and copy buttons and offers
  ([details](https://github.com/andresayac/botmesh/tree/main/packages/baileys-provider#buttons-and-lists)).
  Try them on real phones first: WhatsApp has broken them before.
- `ctx.edit()` corrects a text the bot sent (about 15 minutes), and
  `bot.send(chat, content, { mentions: [userId] })` mentions people; write `@number` in the text too.
- `provider.groups` manages groups: members, admins, settings, invite links and join
  requests ([details](https://github.com/andresayac/botmesh/tree/main/packages/baileys-provider#groups)).
  The bot must be a group admin for most changes. A request to enter arrives as
  `bot.on('group')` with `action: 'join-request'`.
- Anti-ban send rate limiting is on by default (`rateLimit`).
- Reactions and [deletes](/guide/messages#deleted-messages) arrive as events, never as messages, so a
  catch-all handler or an open `ask` does not take them as text. A **text
  edit** arrives as a message with the new text and the original `ref.id`,
  like on Telegram: `isEditedMessage(ctx)` (from `@botmesh/baileys`) tells it
  apart, and `editedMessages: 'ignore'` drops edits. Only the author of a
  message this process has seen can edit it: an edit of someone else's
  message, of the bot's own or of an original no longer cached is dropped.
- `bot.on('status')` reports when a message of the bot was delivered and read in a 1:1
  chat, and when WhatsApp refuses one (`failed`). `receipts: 'all'` adds one event per
  member in groups; `'off'` leaves only the failures.
- What people wrote **while the bot was disconnected** is processed on reconnect if
  it is less than 24 hours old. `offlineMessages: { maxAge: '2h' }` changes the limit
  and `'drop'` ignores it all.
- `ctx.voice()` and `ctx.sticker()` accept URLs and streams (downloaded with
  the same SSRF checks as other media); `ctx.poll()` needs 2 to 12 unique
  options.

## Next steps

- [Channels](/guide/channels): choosing a channel, the capability matrix and the cross-channel contract.
- [Rate limiting (anti-ban)](/guide/rate-limiting): the send pacing that is on by default.
- [Sub-APIs](/guide/sub-apis): groups, and profile and privacy through the native socket.
- [Package README](https://github.com/andresayac/botmesh/tree/main/packages/baileys-provider)
