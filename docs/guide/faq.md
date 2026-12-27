# FAQ

## Do I need to scan the QR every time?

**No.** The session is saved in `./sessions/`, or
[in a database](./baileys#session-in-a-database). You only scan the QR the first
time. If the session is invalidated (you deleted the folder or WhatsApp
unlinked the device), you'll need to scan again.

## Can I use the bot without scanning QR?

Yes, with a **pairing code** (Baileys transport):

```ts
const bot = new Bot({
  provider: new BaileysProvider({
    session: 'my-bot',
    pairingPhoneNumber: '+57300XXXXXXX', // full international format
  }),
})

// The pairing code arrives on the 'qr' event (the same event that carries the QR string)
bot.on('qr', (code) => console.log('Type this code in WhatsApp > Linked devices:', code))
```

## Does the bot work in groups?

Yes. `when()` handlers work in groups by default. To respond only in private:

```ts
bot.when('hi', async (ctx) => {
  if (ctx.isGroup) return
  await ctx.reply('👋')
})
```

In a group, each participant gets an **independent conversation** by
default when they trigger a flow — two people talking to the bot in the
same group don't share state. Set `conversationScope: 'chat'` if you want
one shared conversation per group instead.

## Why doesn't `bot.when('hi')` match "hi there"?

The default match strategy is **normalized equals**, not "contains" — the
message must equal the trigger exactly after lowercasing, stripping accents
and collapsing spaces. For substring matching, use a `TriggerObject`:

```ts
bot.when({ pattern: 'hi', match: 'contains' }, handler)
```

`match` also accepts `'startsWith'` and `'endsWith'`.

## Can I send buttons?

Yes, with `ctx.buttons(text, buttons)`. They are **native** on the Cloud API, Gupshup,
Messenger, Instagram, Telegram, Discord and TikTok DMs, and a numbered text menu on the
other channels (see the [capability matrix](./channels#capability-matrix)). Baileys sends
numbered text by default and real buttons with `interactive: 'native'`. In a conversation,
`.choose()` works with both. A real poll is another option on Baileys:

```ts
await ctx.poll('Confirm your order?', ['Yes', 'No'])
```

## Do flows/conversations survive a restart?

Only if you opt in. `flow(...).persistent()` checkpoints the conversation
after each step, but the default `MemoryStore` lives in memory — a restart
loses those checkpoints unless the store is file-backed:

```ts
const bot = new Bot({
  provider: new BaileysProvider({ session: 'my-bot' }),
  store: new MemoryStore({ file: './store.json' }), // or use @botmesh/sqlite-store
})
```

## Can I send messages without someone writing first?

Yes, with `bot.send`:

```ts
bot.schedule('0 9 * * *', async () => {
  await bot.send('57300XXXXXXX@s.whatsapp.net', '🌅 Good morning!')
})
```

To send one message to many chats use [`bot.broadcast()`](./messages#broadcasts)
(batches, retries on rate limits, cancellable); to start a whole flow for
someone use [`bot.trigger()`](./messages#starting-a-flow-programmatically).
On the WhatsApp Cloud API, free-form messages only go out inside the 24-hour
window: see [Session window](./session-window).

## How do I stop the bot properly?

```ts
import { stopOnSignals } from '@botmesh/core'

stopOnSignals(bot) // SIGINT and SIGTERM: finish the work in progress, then exit
await bot.start()
```

See [Graceful shutdown](./deploy#graceful-shutdown).

## Can I have multiple bots in the same process?

Yes, with different providers/sessions:

```ts
const bot1 = new Bot({ provider: new BaileysProvider({ session: 'bot-1' }) })
const bot2 = new Bot({ provider: new BaileysProvider({ session: 'bot-2' }) })
await bot1.start()
await bot2.start()
```

You can even mix transports — one `Bot` per provider
(e.g. a Baileys bot and a `CloudAPIProvider` bot in the same process).

## Does it work with WhatsApp Business?

Yes. The bot works with both personal and WhatsApp Business accounts.

## Can I build a ChatGPT-style AI assistant on WhatsApp?

Not on the WhatsApp Business Platform. Since **2026-01-15** Meta's terms
prohibit **general-purpose AI assistants** (open-ended chatbots whose main
purpose is the AI itself). AI that serves your business — customer support,
sales, bookings — is allowed. With `@botmesh/ai`, write a persona scoped to
your business; see the [AI plugin guide](./ai#whatsapp-ai-policy-since-2026-01-15).

## Can my account get banned?

WhatsApp can detect excessive automation. To minimize risk:

- Don't send spam or mass messages
- Use `markOnlineOnConnect: false` (a `BaileysProvider` option)
- Respect rate limits (the provider's [built-in limiter](./rate-limiting))
- Don't reply instantly to everything (turn on the [typing indicator](./messages#typing-indicator-and-reply-delays) with `BotConfig.typing`)
- Consider the official [Cloud API](https://github.com/andresayac/botmesh/tree/main/packages/meta-provider) (`@botmesh/meta`) for business-critical bots: it is official, so using it does not break WhatsApp's terms

## Do I need TypeScript?

**No.** All examples work in plain JavaScript — just note the package is
**ESM-only**, so your project needs `"type": "module"` in `package.json`
(or a `.mjs` file) regardless of whether you use TypeScript. TypeScript
gives you autocomplete and type-checking, but it's optional.

## Why do I get `ERR_REQUIRE_ESM` or "require is not defined"?

You're trying to `require('@botmesh/core')` (or a transport package) from a
CommonJS file. There is no CJS build: switch to `import` (add
`"type": "module"` to your `package.json`, or use a `.mjs` extension).
More install errors (pnpm build scripts, native modules) are in
[Troubleshooting](./troubleshooting#installing).

## Where is the full API reference?

At the [API Reference](/api/), generated with TypeDoc from the source code and
grouped by topic (Bot, Messages & context, Flows, Store, Errors…). It covers the
three semver-covered entries of **`@botmesh/core`**: the main entry, `/spi` (for
authors of stores, backends and transports) and `/testing`.
`@botmesh/core/internal` is not documented on purpose: it has no semver guarantee.
The channel, store and plugin packages are documented in their guide pages and in
each package's README on npm.

## Still having problems?

- [Troubleshooting](./troubleshooting): the common errors and their fixes
- [Open an issue on GitHub](https://github.com/andresayac/botmesh/issues)
- [Check the examples](/examples/)
