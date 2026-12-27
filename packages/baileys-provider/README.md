# @botmesh/baileys

The **WhatsApp via [Baileys 7](https://github.com/WhiskeySockets/Baileys)** transport ([`IProvider` v2](https://github.com/andresayac/botmesh/blob/main/packages/core/src/core/provider.ts)) for [`@botmesh/core`](https://github.com/andresayac/botmesh/tree/main/packages/core). It links the bot as a WhatsApp Web device (QR or pairing code) and opens its own WebSocket: no public server and no webhook needed.

> **Unofficial client.** Baileys implements the WhatsApp Web protocol by reverse engineering; neither WhatsApp nor Meta endorses it. Automating an account may break the [WhatsApp Terms of Service](https://www.whatsapp.com/legal/terms-of-service) and end in **a banned number**. Use a dedicated number, write only to people who asked you to (opt-in), do not send bulk messages and keep the rate limiter on. If you need an official route with no ban risk, use [`@botmesh/meta`](https://github.com/andresayac/botmesh/tree/main/packages/meta-provider) (WhatsApp Cloud API).

- **Ingress:** own socket with reconnect and backoff; Baileys events are translated into neutral `InboundEvent`s: messages, reactions, poll votes (decrypted by the provider), group changes, calls and presence. Protocol stanzas (reactions, deletes, placeholders for messages that failed to decrypt) never reach the bot as messages. A text edit is delivered as a message with the new text and the original `ref.id` (`isEditedMessage(ctx)` tells it apart; `editedMessages: 'ignore'` drops edits). Only the author of a message the provider has seen (in its message cache) can edit it: an edit of someone else's message, of the bot's own or of a message from another chat is dropped.
- **Outbound:** text, image, video, audio, voice note (transcoded to Opus), document, sticker (converted with `sharp`, with its pack name and author), location, contact, **native polls** and reactions. Buttons, lists and cards degrade to numbered text.
- **Actions:** read receipts, typing/recording, deleting messages and downloading inbound media.
- **Stable identity:** the provider resolves WhatsApp's LID/PN duality before emitting every event, so the core always sees the same `senderId` for the same person.

## Requirements

- **Node ≥ 22** (ESM-only).
- **`@whiskeysockets/baileys` 7.3.1**, installed with this package. Do not override it with an older one: 7.0.0-rc14 and most of the 7.x releases before 7.3.1 have published security advisories, and WhatsApp closes connections that use the handshake from before July 2026 with `428 Connection Terminated`. See [Upstream upgrade policy](#upstream-upgrade-policy).
- Network egress to `wss://web.whatsapp.com` and, at startup, to `raw.githubusercontent.com`: the provider queries the latest WhatsApp Web version published by Baileys. Without access it uses the version bundled in the installed release.

## Installation

```bash
pnpm add @botmesh/core @botmesh/baileys
```

> **Beta.** botmesh is in beta: a plain install gets the beta, and `@beta` always resolves to the newest one (`latest` is moved by hand after each publish).

- **pnpm ≥ 10** blocks dependency build scripts, and **pnpm 11 fails the install** (`ERR_PNPM_IGNORED_BUILDS`) until you decide. `@whiskeysockets/baileys` (a Node version check) and `protobufjs` (a version notice) need none of theirs, so deny them in `pnpm-workspace.yaml` (npm runs them and installs normally):

  ```yaml
  allowBuilds:
    '@whiskeysockets/baileys': false
    protobufjs: false
  ```

- **With npm and `better-sqlite3`** (for example through `@botmesh/sqlite-store`), add this to your `package.json`. Baileys 7.3.1 declares `better-sqlite3` 11 or 12 as an optional peer it does not use here, so npm refuses version 13 (`ERESOLVE`) or silently installs 12, which can abort the process on Node.js 24.19 or later. pnpm only warns.

  ```json
  "overrides": { "@whiskeysockets/baileys": { "better-sqlite3": "$better-sqlite3" } }
  ```

- **ffmpeg** converts voice notes to Ogg/Opus. No binary is bundled: the provider runs `FFMPEG_PATH` when it is set, else the binary of the optional `ffmpeg-static` package when it is installed (with pnpm, allow its build script so it can download the binary), else `ffmpeg` on the `PATH` (`apt install ffmpeg`, `brew install ffmpeg`, `choco install ffmpeg`). `sharp` converts stickers. Both are only needed for those sends: without them the package still imports and sends everything else, and a voice note or sticker fails with an `UnsupportedContentError` that says how to install the missing tool.
- **TypeScript:** the main entry (`@botmesh/baileys`) pulls in no Baileys declarations (its native values are typed as opaque `unknown` aliases), so a project that imports only from it type-checks with `"skipLibCheck": false`. `@botmesh/baileys/internal` is different: its types reference Baileys' own (`socketOf()` returns the Baileys socket type), and Baileys' `.d.ts` files do not compile with `skipLibCheck: false` (missing `@types/ws`, extensionless imports, an undeclared `EncodingNode`). If you import from `/internal`, for example `socketOf` for group or profile operations, keep `"skipLibCheck": true`, the default of most templates.

## Quickstart

```ts
import { Bot } from '@botmesh/core'
import { BaileysProvider } from '@botmesh/baileys'

const bot = new Bot({ provider: new BaileysProvider({ session: 'my-bot' }) })

bot.on('ready', () => console.log('✅ Connected'))
bot.when('hi', (ctx) => ctx.reply('👋 Hello!'))

await bot.start()   // the first time it prints the QR in the terminal: scan it from WhatsApp → Linked devices
```

The session is stored in `./sessions/my-bot`; later starts reconnect without a QR. The folder holds thousands of small files (keys, their `.bak` copies and one file per message that can receive votes or encrypted edits) and grows with traffic: put it on a disk with room for them. Never share it between two processes. There is a full example (commands, flows, media, hooks, DI and scheduler) in [`examples/bot.ts`](https://github.com/andresayac/botmesh/blob/main/packages/baileys-provider/examples/bot.ts) (`pnpm --filter @botmesh/baileys example`).

## Configuration

```ts
interface BaileysProviderConfig {
  session?: string            // session id, 'default' by default
  sessionsDir?: string        // root folder for sessions, './sessions' by default
  sessionStore?: SessionStore // keep the session in a database instead of sessionsDir (see Session in a database)
  pairingPhoneNumber?: string // the bot's phone in international format: pair with a code instead of a QR
  interactive?: 'text' | 'native' // buttons, lists and cards: numbered text (default) or native (see Buttons and lists)
  qr?: QrConfig               // how to show the QR (terminal, small size by default)
  rateLimit?: RateLimitConfig // anti-ban send pacing (on by default)
  reconnect?: boolean | { maxAttempts?: number; baseMs?: number; capMs?: number } // true by default
  offlineMessages?: 'deliver' | 'drop' | { maxAge } // messages received while disconnected ('deliver' by default: up to 24 h old)
  receipts?: 'off' | 'direct' | 'all' // delivered/read events: 1:1 chats by default, 'all' adds group members; refused sends always
  editedMessages?: 'deliver' | 'ignore' // text edits as messages with the original ref.id ('deliver' by default)
  browser?: BrowserConfig     // device identity; better leave it alone (see below)
  markOnlineOnConnect?: boolean // false by default: the phone keeps receiving notifications
  syncFullHistory?: boolean     // false by default
  ignoreBroadcasts?: boolean    // true by default (status@broadcast is always ignored)
  ignoreNewsletters?: boolean   // true by default
  pollStore?: PollStore         // poll persistence to read votes after a restart (see Polls and votes)
  remoteMedia?: RemoteMediaConfig // how outbound media URLs are downloaded (see Outbound media)
  inboundMedia?: InboundMediaConfig // limits of the media users send (100 MiB, 2 minutes)
  durableMedia?: { viewOnce?: boolean } // with durability: journal view-once media too (off by default)
  logger?: LoggerLike           // any logger with debug/info/warn/error (pino, console…); Baileys gets an adapter
}
```

Deprecated options, kept until v3: `pairingCode` (use `pairingPhoneNumber`) and `debug` (pass a logger such as `pino({ level: 'debug' })`).

### Session

Each session lives in `<sessionsDir>/<session>` and holds the linked device's credentials. For several numbers, use a different `session` per number. The validation rules are in [Session security](#session-security).

### Session in a database

`sessionStore` keeps the session in PostgreSQL, MySQL, SQLite or Redis instead of a folder. It cannot be combined with `sessionsDir`.

```ts
import { Bot } from '@botmesh/core'
import { BaileysProvider, encryptSessionStore, importSession } from '@botmesh/baileys'
import { PostgresStore } from '@botmesh/postgres-store'

const store = new PostgresStore({ url: process.env.DATABASE_URL })
// Optional: encrypt the values. Key: openssl rand -base64 32
const sessionStore = encryptSessionStore(store.sessions(), process.env.SESSION_KEY!)

const bot = new Bot({ provider: new BaileysProvider({ session: 'my-bot', sessionStore }), store })
await bot.start() // starts the store first, then the provider
```

- **Only one process can use a session.** The last one to start takes it over; the previous one can no longer write to it, closes and emits `closed` with the reason `sessionTakenOver`.
- **A store that is not the bot's own `store`** must be started before the provider (`await store.start()`).
- **Moving a folder:** stop the bot and call `await importSession({ session, sessionsDir, sessionStore })` once. It only reads the folder and refuses to overwrite a session the store already has. After the bot has connected from the database, never connect with the folder again: its keys are out of date.
- **Encryption** (AES-256-GCM) covers the values, not the record names, which contain phone numbers and WhatsApp ids of contacts. Losing or changing the key means linking the phone again, and a session stored without encryption is refused.
- **Redis** needs `appendonly yes` and `maxmemory-policy noeviction`: a lost session has to be linked again. `@botmesh/mongo-store` has no session store.

### QR or pairing code

By default the provider emits a QR. If the server has no camera or terminal at hand, ask for a **pairing code**:

```ts
const provider = new BaileysProvider({
  session: 'my-bot',
  pairingPhoneNumber: '+57 300 123 4567',   // only the digits count
  qr: { terminal: false },
})
const bot = new Bot({ provider })
bot.on('qr', (artifact) => {
  // Both the QR (long strings) and the 8-character code arrive here.
  if (artifact.length === 8) notifyOperator(artifact)
})
await bot.start()
```

On the phone: **Linked devices → Link with phone number** and enter the code. The code is requested once per start, together with the first QR. If the request fails, the provider logs it and keeps offering the QR. The QR and the code also arrive in the `connection` event, as `authPayload`. A `pairingPhoneNumber` that is not a phone number (6 to 15 digits once spaces, `+` and dashes are dropped) throws a `TypeError` in the constructor.

### QR rendering

```ts
interface QrConfig {
  terminal?: boolean        // draw the QR on stdout
  small?: boolean           // compact QR (true by default)
  file?: boolean | string   // PNG: true → '<session>.qr.png' in the CWD; a string fixes the path
  handler?: (qr: string) => void | Promise<void>  // your own render (web, Slack…)
}
```

Without `qr`, it is drawn in the terminal. If you pass a `qr` object, only what you set is enabled. Errors writing the PNG, and a `handler` that throws or rejects, are logged, never thrown.

> The QR and the pairing code grant access to the account while they are valid. Never log them or send them over unencrypted channels, and delete the PNG when you no longer need it.

### Browser identity (`browser`)

**Leave it undefined.** The provider then omits the option and Baileys uses its default identity (`Browsers.macOS('Chrome')`), which is the one the rc14 handshake validates. The `'macOS' | 'ubuntu' | 'windows' | 'appropriate'` presets announce **Chrome** on that operating system. An unknown preset, or a tuple that is not three non-empty strings, throws a `TypeError` in the constructor. A custom tuple `[os, browser, version]` is passed through and leaves a warning in the log: with non-standard identities (e.g. `'Desktop'` or an invented name), WhatsApp may close the connection with `428` before the QR.

### Rate limiter (anti-ban)

Every `send()` goes through a token bucket before reaching the socket. Sends that exceed the limit are **queued, not dropped**, and a throttled chat does not hold the others back.

```ts
new BaileysProvider({
  session: 'my-bot',
  rateLimit: {
    perChat: { max: 5, window: '10s' },   // default
    global: { max: 50, window: '60s' },   // default
    jitter: { min: 500, max: 1500 },      // "human" pause between sends (off by default)
    maxWait: '30s',                       // after this long in the queue the send fails with RateLimiterTimeout (a RateLimitedError)
    // enabled: false                     // turn it off completely (not recommended)
  },
})
```

More detail in the [Rate limiting](https://botmesh.afaya.com.co/guide/rate-limiting) guide.

### Reconnect and backoff

When the socket closes, the provider emits `connection` with `state: 'closed'` and decides based on the Baileys code:

| Code | Meaning | What the provider does | `reason` |
| --- | --- | --- | --- |
| 401 `loggedOut`, 411 `multideviceMismatch` | The session is no longer valid (WhatsApp unlinked the device) | Deletes **only** that session's folder and starts over (new QR) | `sessionInvalid` |
| 440 `connectionReplaced`, 403 `forbidden` | Another instance uses the session, or forbidden | **Does not reconnect** (fighting the other instance risks the number) | `sessionTakenOver` |
| 515 `restartRequired` | Normal restart after pairing | Reconnects instantly | `transient` |
| Everything else (428, 408, 500, 503…) | Transient drop. Baileys also uses 500 (`badSession`) for TLS failures and stream errors without a code, so the session is kept | Exponential backoff: 1 s, 2 s, 4 s… up to 30 s, at most 10 attempts | `transient` |

If `start()` fails during a reconnect (for example, no network), it is retried with the same backoff and the same cap. A damaged session file is the exception: `start()` rejects naming the file, a reconnect stops at once with `reason: 'unknown'`, and nothing is deleted, so you can restore the folder from a backup. When the attempts run out, through transient drops or failed starts, a final `closed` is emitted with `detail.message: 'reconnect exhausted'`. Every close the provider does not recover from by itself (this one, a session taken over or forbidden, a damaged file, `reconnect: false`) carries `terminal: true`: restart the process when its `reason` is `'transient'`, and alert somebody otherwise. With `reconnect: false` it never retries. The counter goes back to zero every time the connection opens. Tune the policy with an object: `reconnect: { maxAttempts: 20, baseMs: 2_000, capMs: 60_000 }` (an invalid value throws a `RangeError` at construction).

### Outbound media

`ctx.photo`, `ctx.video`, `ctx.audio`, `ctx.file`, `ctx.voice` and `ctx.sticker` take a URL, a local path, a `Buffer`, `{ buffer }`, `{ path }`, `{ url }` or `{ stream }`.

- **URLs are downloaded by the provider**, not by Baileys: through `@botmesh/http`, with every redirect hop checked and private, loopback and link-local hosts refused (SSRF), at most 64 MiB and 60 s. Tune it with `remoteMedia: { maxBytes, timeoutMs, maxRedirects, allowHttp }`; `allowPrivateHosts: true` accepts internal hosts (and, for photos, videos, audio and files, hands the URL to Baileys untouched).
- **Inbound media** is downloaded only from WhatsApp's media servers, whatever address the message carries, and its integrity is checked. Files over 100 MiB reject with `MediaTooLargeError`; change it with `inboundMedia: { maxBytes, timeoutMs }`. `ctx.media.size` is the size the sender declared.
- **Voice notes and stickers** are converted locally (`ffmpeg` to Opus, `sharp` to a 512×512 WebP), so a URL or a stream is read in full first, capped at `remoteMedia.maxBytes`. `ctx.sticker(media, { pack, author })` writes the pack name and author into the sticker's metadata.
- A local path that does not exist rejects with `UnsupportedContentError` before anything is sent.

## Identity: LID and PN

WhatsApp identifies every user in two ways: the phone number (**PN**, `573001234567@s.whatsapp.net`) and an opaque identifier (**LID**, `…@lid`). The same contact may arrive as a PN, as a LID with the PN next to it (`remoteJidAlt`/`participantAlt`) or as a bare LID, and the form can change from one message to the next. If the bot used the raw `remoteJid`, the same person would be split into two keys and flows would break (the `ask` never receives the answer).

The provider resolves it with an `IdentityStore` **before** emitting every event:

- It learns the LID↔PN pair when it sees it: in the message key, in `lid-mapping.update` events and by querying Baileys' mapping store (stored in the session folder, so it survives restarts).
- It canonicalizes: when it knows a LID's PN, `chatId` and `senderId` use the **PN**. Otherwise they use the **LID**. Always normalized, without the device suffix (`:12`).
- In groups, `chatId` is the group (`…@g.us`) and `senderId` is the canonicalized participant.
- `ctx.senderInfo.platformData` carries `{ phoneNumber?, lid? }`: the PN when known and the raw LID as it arrived.
- The other events go through the **same** canonicalization, so a person has the same id everywhere: the author of a reaction or a vote, the participants and the author (`actor`) of a group change, the caller (`call.from`) and the chat and keys of `presences`. The provider takes advantage of the PN Baileys includes in each event (`participantAlt`, `authorPn`, the participant's `phoneNumber`) and, when it does not, queries the mapping store. The `callerPn` of a call is not used: the caller's client can forge it. A caller whose number WhatsApp has not confirmed is identified by their LID.
- In a reaction, `senderId` is **whoever reacts** and `ref.id` is the reacted message.
- Mentions (`mentions`) and the author of the quoted message (`quoted.senderId`) are canonical too: in a group addressed by LID, WhatsApp mentions and quotes with LIDs, and the provider swaps them for the PN when it knows it (querying the mapping store if needed). That way `ctx.quoted?.senderId === provider.selfId` detects a reply to a message sent by the bot. The quote and the mentions are also read from captions of photos, videos and documents, and `quoted.ref` points at the quoted message (usable as `quoted` to reply in the thread).
- Wrapped messages (disappearing mode, *view once*, document with caption) are unwrapped before being classified, so they arrive with their real `type`, `body` and `media`.
- Baileys upserts every stanza before processing it. Those that are not something a person wrote (reactions, which arrive as the `reaction` event instead; deletes, which arrive as `message-deleted`; chat settings; sender-key distributions; placeholders for messages that failed to decrypt; group notice stubs) are not emitted as messages, so they never reach a catch-all handler or an `ask`. A text edit is the exception: it arrives as a message with the original `ref.id` (see `editedMessages`). Encrypted edits work the same way. Group statuses are not messages of the group and are dropped. Reactions in statuses, broadcast lists and channels are dropped like their messages (`ignoreBroadcasts`/`ignoreNewsletters`).
- `provider.selfId` is the bot's normalized PN (`573000000000@s.whatsapp.net`, without the device suffix `:12` that `creds.me.id` stores), the same id its own reactions and votes carry. With `groupMode: 'mentions'`, the core compares mentions against `selfId`, so the bot answers whether it is mentioned by its number or by its LID.
- In `group`, the provider translates Baileys' `modify` action (number change) into `action: 'update'`.
- When sending to a LID, the provider uses the PN if it knows it and, otherwise, sends directly to the LID.

`toJid(number)` builds a user JID (the chat id to pass to `bot.send()`) and `toJid({ groupId })` a group JID; it throws a `TypeError` for input without digits and for `{ groupId, userId }` (a group participant has no JID of its own). For advanced cases, `provider.getPNForLID(lid)` resolves a LID, and `IdentityStore` and the other JID helpers (`isPn`, `isLid`, `normalizeJid`, `sameUser`…) are in `@botmesh/baileys/internal` (see [Entries](#entries)).

### Contacts with a username (2026)

With WhatsApp usernames, some contacts **never** expose their number: they always arrive as `@lid`, with no PN next to it and no known mapping. For them the identity is **stable on the LID**: all their messages produce the same `chatId`/`senderId`, `platformData.phoneNumber` stays `undefined` and sends go to the LID. Do not assume `senderId` is a phone: check it with `isPn()` before using it as one.

**Residual behaviour:** if the LID→PN mapping is learned **later** (a message arrives with the PN next to it or a `lid-mapping.update` comes in), from that moment the person is identified by their PN. A conversation that started under the LID keeps waiting on the LID key and will not see the following messages, which arrive with the PN. In practice:

- Set `.timeout()` on flows (or `timeout` on `c.ask`/`c.waitText`) so an orphaned conversation closes itself. The user restarts it with the trigger or with a command such as `/reset`.
- If you store per-person data (CRM, preferences), store `platformData.phoneNumber` and `platformData.lid` too, so you can reconcile the two records.

## Buttons and lists

By default `ctx.buttons()` and the `list` and `card` contents arrive as numbered text. With `interactive: 'native'` they are real WhatsApp buttons and lists:

```ts
const provider = new BaileysProvider({ session: 'my-bot', interactive: 'native' })

bot.when('order', (ctx) => ctx.buttons('Confirm the order?', [
  { id: 'order:yes', title: 'Yes' },
  { id: 'order:no', title: 'No' },
]))
bot.when('order:yes', (ctx) => ctx.reply('Done!')) // a tap arrives with the id of the button
```

- **Limits:** up to 10 reply buttons, or up to 3 link buttons (`url`). WhatsApp Web refuses a mix, so links next to reply buttons are written in the text. What does not fit goes out as numbered text.
- **Taps** are interactions, as on the Cloud API: `ctx.interaction.data` and `ctx.body` are the id. Link, call and copy buttons send nothing back. In a group, a tap on another bot's buttons is an ordinary message with the visible text.
- **Any client can send any id.** Check what the person may do; do not take an id as proof that you offered it.

For what only WhatsApp has (carousels, call and copy buttons, offers) use `sendNative`, which works in both modes and rejects what WhatsApp would not show:

```ts
import type { BaileysNativePayload } from '@botmesh/baileys'

await ctx.sendNative('baileys', {
  interactive: {
    body: 'Today',
    cards: [
      { image: 'https://example.com/pie.jpg', body: 'Pie', buttons: [{ type: 'reply', id: 'buy:pie', title: 'Buy' }] },
      { image: 'https://example.com/cake.jpg', body: 'Cake', buttons: [{ type: 'url', title: 'See', url: 'https://example.com/cake' }] },
    ],
  },
} satisfies BaileysNativePayload)
```

According to [Baileys' compatibility table](https://baileys.wiki/messaging/interactive-messages), reply buttons, links and lists show on Android, iPhone, Web, Windows and Mac; carousels and 1:1 copy buttons do not show on Mac. It says nothing about lists in groups. WhatsApp has broken these messages before (they did not show with Baileys 7.2.4), so try them on your own phones, and keep typed answers working.

## Polls and votes

`ctx.poll(question, options, multiSelect?)` sends a native poll: a non-empty question and 2 to 12 unique, non-empty options (votes select an option by the hash of its name, so duplicates would be indistinguishable); anything else rejects with `UnsupportedContentError`. Votes reach the bot as a `poll` event, already decrypted and with the full tally:

```ts
await ctx.poll('Pizza or sushi?', ['Pizza', 'Sushi'])

bot.on('poll', (vote) => {
  // vote.ref.id      → poll id (vote.ref.native is the poll message)
  // vote.ref.chatId  → chat where the vote was cast, the same chatId its messages use
  // vote.senderId    → whoever just voted, with the canonical identity of their messages
  // vote.options     → current tally: [{ name, votes, voters }]
  const chosen = vote.options.filter((o) => o.voters?.includes(vote.senderId)).map((o) => o.name)
  console.log(chosen.length ? `Chose: ${chosen.join(', ')}` : 'Withdrew their vote')
})
```

WhatsApp encrypts every vote end to end with a key derived from the poll secret (`messageSecret`), its id and the creator's and voter's JIDs. Baileys 7 ships that decryption commented out, so the provider does it on its own:

- **It remembers the polls it sees:** those the bot sends (the `send()` result and the `append` echo Baileys emits) and those others create in the chats the provider listens to. Polls from ignored chats (statuses, broadcast lists, channels; see `ignoreBroadcasts`/`ignoreNewsletters`) take no room, except the bot's own. It keeps the **500** most recent in memory; a poll that receives votes stays among the recent ones.
- **It ties every vote to its poll:** a vote only names the poll by its id, and any member of a chat knows the id and secret of its polls. That is why the provider requires the vote to arrive through the **same chat** as the poll (counting the LID and PN forms of one chat) and to name the **same creator**. Another poll reusing the id (ids are chosen by the client that sends) cannot add votes to the one already in memory. Votes that do not comply are dropped with a `debug`-level log.
- **It decrypts by trying the LID and PN forms** of the creator and the voter. In a group addressed by LID the vote is signed with the LIDs; in a chat by PN, with the numbers. A wrong pair does not pass the AES-GCM authentication, so trying them produces no false positives.
- **It keeps each person's last vote:** a new vote replaces the previous one, an empty selection withdraws it and a vote older than the stored one is dropped. A person counts once even if they vote first as a LID and later show up with their PN.
- **Every vote counts once:** Baileys redelivers offline messages as `append`, so the provider remembers the ids of the last 5000 counted votes and does not emit a repeated one. A different vote from the same person with the same timestamp does update the tally.
- The encrypted vote no longer arrives as a `poll`-type message. `bot.onType('poll')` only fires for polls created by someone else, with the question in `body`.

Limitations:

- Without a `pollStore`, only votes for polls **this process** saw are decrypted. After a restart memory starts empty, so votes for earlier polls (or ones evicted from the cache) are dropped with a `debug`-level log. To keep them, configure a [`pollStore`](#persisting-polls-pollstore). A vote that cannot be decrypted leaves a `warn` with the poll id, no JID and no content.
- **The bot cannot vote.** Baileys 7 has no API to build an encrypted vote (no vote content in `sendMessage`, no `decryptPollVote` counterpart for encrypting); you would have to reimplement the encryption and send it with `relayMessage`. That is why there is no `ctx.vote()`.

### Persisting polls (`pollStore`)

To decrypt votes that arrive **after a restart**, pass a `pollStore`: a minimal async interface, keyed by the poll message id, that you can back with Redis, SQL or a file.

```ts
import type { PollStore, StoredPoll } from '@botmesh/baileys'

const pollStore: PollStore = {
  get: async (id) => {
    const raw = await redis.get(`poll:${id}`)
    return raw ? (JSON.parse(raw) as StoredPoll) : undefined
  },
  set: async (id, poll) => { await redis.set(`poll:${id}`, JSON.stringify(poll), 'EX', 30 * 24 * 3600) },
  delete: async (id) => { await redis.del(`poll:${id}`) },
}

new BaileysProvider({ session: 'my-bot', pollStore })
```

- `StoredPoll` is plain JSON: the poll key (chat and creator, with their LID/PN forms), the question, the `messageSecret` in base64, the options with their hash and each person's last vote. It stores no other messages.
- The provider calls `set` when it sees a new poll and after every counted vote; `get` when a vote arrives for a poll that is not in memory (or a new poll reuses an id); and `delete` when an entry is malformed. The in-memory cache of 500 polls still sits in front of the store.
- After a restart, the tally continues where it left off and the same rules hold: the vote must arrive through the same chat and name the same creator, and a later poll with the same id does not overwrite the stored one.
- Retention (TTL, cleanup) is up to you. If the store fails, the provider logs it as a `warn` and continues with the in-memory cache: it never breaks a send or the reception.
- **The entry holds the poll secret**, with which its votes are decrypted: treat the store as carefully as the session folder.

`vote.ref.native` of a poll loaded from the store is a reconstructed poll message (key, question, options and secret), enough to quote it.

## Session security

The session folder (`creds.json` and the Signal keys) **is** the account: whoever copies it can read and send messages as your number. The same goes for a session kept [in a database](#session-in-a-database): restrict who can read it, and its backups.

- **Path containment.** `session` is an opaque id: 1 to 128 characters among letters, digits, `.`, `_` and `-`, starting with a letter or digit. It admits no separators and no `..`. It is validated in the constructor, before touching the disk. `sessionsDir` cannot be the filesystem root. Before reading, writing or deleting, the provider rejects a session folder that is a symbolic link and checks with the real path that it stays inside `sessionsDir`.
- **`stop()` vs `logoutAndDeleteSession()`.** `stop()` closes the socket and **keeps** the session: the next `start()` reconnects without a QR. `logoutAndDeleteSession()` unlinks the device in WhatsApp and deletes **only** that session (its folder, or its records in `sessionStore`), so the next start asks for a new QR. Use it only when you really want to unlink.
- **Automatic deletion.** On 401/411 (invalid session) the provider deletes the session on its own so it can pair again. A 500 never deletes it: if it repeats until `reconnect exhausted` and the files really are corrupt, call `logoutAndDeleteSession()` and pair again.
- Add `sessions/` to `.gitignore`, restrict the folder permissions (e.g. `chmod 700`) and do not run two instances with the same session: WhatsApp would close one with `440 conflict`.
- The provider logs no QR, codes or message bodies. With a `debug`-level logger Baileys' log is very verbose; do not leave it on in production.

## Groups

`provider.groups` manages groups with the same user ids your handlers see (`ctx.sender`). Most changes need the bot to be a **group admin**.

```ts
const { groups } = provider

const info = await groups.info(chatId)          // subject, members with role, settings
const admins = await groups.getAdmins(chatId)

const [result] = await groups.addParticipants(chatId, [userId])
if (result?.code === 403) {                     // their privacy settings refuse direct adds
  await bot.sendText(userId, await groups.inviteLink(chatId))
}

await groups.setSettings(chatId, { onlyAdminsSend: true, approveJoins: true, disappearing: '7d' })

bot.on('group', async (event) => {              // someone asks to enter
  if (event.action === 'join-request') await groups.approveJoin(event.chatId, event.participants)
})
```

| Task | Methods |
| --- | --- |
| Read | `info`, `list`, `getAdmins` |
| Members | `addParticipants`, `removeParticipants`, `promote`, `demote` |
| Group | `create`, `leave`, `setSubject`, `setDescription`, `setSettings` |
| Invite links | `inviteLink`, `revokeInviteLink`, `inviteInfo`, `join` |
| Join requests | `joinRequests`, `approveJoin`, `rejectJoin` |

- **Check the results.** Member operations resolve with `{ userId, ok, code? }` for each person: WhatsApp can accept some and refuse others. `404` means not in the group, or no pending request.
- An operation refused as a whole rejects with `GroupRequestError`, whose `code` is WhatsApp's answer (`401` or `403` usually mean the bot is not an admin).
- Changes count against the rate limiter (`rateLimit`), like messages; reads do not. Adding many people who do not know the bot is a common reason for bans.
- `setSettings` sends one request per setting, so an error can leave the first ones applied.
- [`@botmesh/moderation`](https://www.npmjs.com/package/@botmesh/moderation) uses `provider.groups` to remove people and to recognize admins.

These methods have not been tried against a real WhatsApp group yet: test them with a group of your own first.

## Capabilities

| Capability | Value | Notes |
| --- | --- | --- |
| `buttons` | with `interactive: 'native'` | otherwise numbered text (see [Buttons and lists](#buttons-and-lists)) |
| `lists` | with `interactive: 'native'` | otherwise numbered text |
| `polls` | ✅ | native poll sending and vote reading with the `poll` event (see [Polls and votes](#polls-and-votes)) |
| `reactions` | ✅ | send and receive; `senderId` is whoever reacts |
| `edit` | ✅ | text messages of the bot, within WhatsApp's limit of about 15 minutes |
| `typing` | ✅ | `composing` / `recording` / `paused` |
| `presence` | ✅ | `presence` events |
| `readReceipts` | ✅ | `markRead` |
| `groups` | ✅ | group messages, participant events, join requests and [administration](#groups) |
| `templates` | ❌ | they require the Cloud API (`@botmesh/meta`) |
| `interactionsRequireAck` | ❌ | |
| `pushIngress` | ❌ | the provider keeps its own socket |

## Error mapping

`send()`, `editMessage()`, `deleteMessage()` and `provider.groups` only reject with `ProviderError` subclasses (or a `TypeError` for an invalid argument in `provider.groups`). Failures from `sock.sendMessage`, the rate limiter and content preparation are converted like this:

| Cause | Becomes |
| --- | --- |
| Baileys 429 | `RateLimitedError` (`retryAfterMs` comes from `retry-after`, 1 s by default) |
| 413 or *too large* | `PayloadTooLargeError` |
| 401 / 403, *forbidden*, *not-authorized*, *blocked* | `RecipientUnreachableError` |
| `kind: 'template'`, a `'native'` payload WhatsApp would not show, an edit of something that is not the bot's own text | `UnsupportedContentError` |
| an invalid poll, a missing local media file, an unsupported media source, a voice note or sticker that cannot be converted (or whose `ffmpeg`/`sharp` cannot load) | `UnsupportedContentError` |
| a media URL on a private host, or one that redirects there | `UnsupportedContentError` (over `remoteMedia.maxBytes`: `PayloadTooLargeError`) |
| WhatsApp refuses a `provider.groups` operation | `GroupRequestError` (`code`) |
| wait in the rate limiter queue longer than `maxWait` | `RateLimiterTimeout`, a subclass of `RateLimitedError` |
| `stop()` with sends still queued | `ProviderError('RateLimiter reset')` |
| no connected socket | `ProviderError('Provider not connected')` |
| anything else | `ProviderError`, with the original error in `cause` |

`RateLimiterTimeout` keeps its `name` and its `chatId` and `waitedMs` fields, so code that already caught it keeps working. Because it is a `RateLimitedError`, it is also caught by a transport-portable `catch (e instanceof RateLimitedError)`; its `retryAfterMs` is the time left until the bucket blocking it recovers a token.

## Entries

| Import from | What it holds | Semver |
| --- | --- | --- |
| `@botmesh/baileys` | `BaileysProvider` and its option types, `toJid` (phone number → chat id), `isEditedMessage`, `RateLimiter` / `RateLimiterTimeout`, `GroupRequestError` and the group types, the `PollStore` types and the opaque native types `BaileysNativeMessage`, `BaileysSocket`, `BaileysAuthState`. | Yes |
| `@botmesh/baileys/internal` | The JID helpers, `IdentityStore`, the mappers (`toInbound`, `toOutbound`, `toCallEvent`), media processing, reconnect classification, session-path checks, the Baileys logger adapter and the typed handles `socketOf(provider)` / `authStateOf(provider)`. | No |

**Native values are opaque.** The `raw` of an inbound message, the `native` of a `MessageRef`, the `raw` of a `SendResult`, `provider.socket` and `provider.auth` are typed `unknown`: their shape belongs to the pinned Baileys release, and no Baileys type is part of the main entry's declarations (`pnpm api-check` enforces it). Cast them with your own `@whiskeysockets/baileys` import, or use the `/internal` helpers:

```ts
import { socketOf } from '@botmesh/baileys/internal'

const sock = socketOf(provider) // typed Baileys socket, or null when not connected
await sock?.updateProfileName('My bot')
```

The names that moved to `/internal` are still exported by the main entry as `@deprecated` aliases until v3, except `toInbound` and `toOutbound`, whose signatures use Baileys' types.

## Upstream upgrade policy

- **Pinned exactly.** `@whiskeysockets/baileys` is pinned to one exact version (today `7.3.1`), never a range: Baileys publishes several releases a month, and some have broken the handshake, the LID addressing or message delivery.
- **Each upgrade is deliberate.** It lands in a `@botmesh/baileys` release only after the whole suite passes against it, including the LID/PN identity tests (`lid-identity`, `lid-only-identity`, `identity-contract`, `quoted-identity`, `event-identity`), and a login with a real phone. Baileys fixes security problems only in its newest minor, and `pnpm audit` does not list most of its advisories: check [its advisories page](https://github.com/WhiskeySockets/Baileys/security/advisories) too.
- **The `6.7.x` `legacy` line is not supported:** it lacks the LID addressing.
- **What does not change on an upgrade:** the main entry's API. Native values are opaque, so a Baileys upgrade can only change what `/internal` and your own casts see.
- **Overriding it** (e.g. `pnpm.overrides`) is at your own risk: an untested release can split identities or fail the handshake.

## Limitations

- **Native buttons and lists are opt-in** and not an official WhatsApp Web feature (see [Buttons and lists](#buttons-and-lists)). `choose()` menus and `ctx.poll(question, options)` work on every client.
- **Poll votes:** without a `pollStore`, only those for polls the process has seen since it started are read, and the bot cannot vote (see [Polls and votes](#polls-and-votes)). If the answer must survive a restart, configure a `pollStore` or use `choose()`.
- No templates and no 24-hour window: that belongs to the Cloud API.
- Only text can be edited. WhatsApp ignores a late edit without telling the bot, and a message with buttons keeps them after it is answered.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `428 Connection Terminated` before any QR | An old Baileys release or a custom `browser`. Make sure the lockfile resolves `@whiskeysockets/baileys` `7.3.1` and leave `browser` undefined. |
| `ERR_PNPM_IGNORED_BUILDS` on install (pnpm 11) | Deny the build scripts of `@whiskeysockets/baileys` and `protobufjs` in `pnpm-workspace.yaml` (see [Installation](#installation)). |
| `the session file … is damaged` | A session file is unreadable (full disk, a copy made while the bot was running). Restore the session folder from a backup, or delete it and pair again. |
| `closed` with reason `sessionTakenOver` (440) | Another process, or WhatsApp Web elsewhere, uses the same session. The provider does not fight it: stop the other instance, then start again. |
| A new QR on every start | The session folder is not kept between runs (a container without a volume, a different `sessionsDir` or working directory), or the device was unlinked (401: the provider deleted the session). Mount `sessionsDir` on persistent storage, or use a `sessionStore`. |
| `reconnect exhausted` | Ten transient drops in a row (no network, WhatsApp down). Restart the process or raise `reconnect.maxAttempts`. |
| A voice note or sticker rejects with `UnsupportedContentError` | `ffmpeg` (voice notes) or `sharp` (stickers) is not installed; the error message says how to install it. |
| An `ask()` never receives the answer | The contact moved from LID to phone number mid-conversation (see [Contacts with a username](#contacts-with-a-username-2026)). Set a `.timeout()` on flows that wait. |
| Votes are not reported after a restart | Configure a [`pollStore`](#persisting-polls-pollstore). |
| A send waits, then rejects with `RateLimiterTimeout` | The anti-ban limiter queued it longer than `maxWait`; slow down bulk sends or tune `rateLimit`. |

## Notes

- ESM only (`"type": "module"`); relative imports carry the `.js` extension.
- To answer WhatsApp's resend requests (`getMessage`), the provider keeps the last 2000 messages of the chats it listens to and of the bot itself in memory. Messages from ignored chats (statuses, broadcast lists, channels) take no room.
- Errors are logged under pino's `err` key, so the log shows message and stack. If you inject your own `logger`, keep pino's error serializer.
- `provider.socket` exposes the Baileys socket for operations the `IProvider` does not cover (profile, privacy…). It is typed `unknown` (`BaileysSocket`); `socketOf(provider)` from `@botmesh/baileys/internal` returns it typed. Use it carefully: whatever you do there bypasses the rate limiter and the error mapping.
