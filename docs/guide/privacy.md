# Personal data and erasure

What a bot stores about the people who write to it, for how long, and how to answer
a request to see or erase that data. This page describes the software; what the law
requires of you depends on your country and your use.

## Answer a request

```ts
// Access: everything the bot holds about one person, ready to serialize
const data = await bot.exportSubject(userId)

// Erasure
const result = await bot.deleteSubject(userId)
if (result.failures.length > 0) {
  // Something could NOT be erased (a plugin or a journal failed). Fix it and call again.
  console.error('not erased yet:', result.failures.map((f) => f.source))
}
```

`userId` is the id your handlers see as `ctx.sender`. Both calls are safe to repeat, and
both cover only this bot: call them on each bot that talked to the person.

::: warning Check `failures` before you confirm
`deleteSubject()` resolves even when a part failed, so that one broken plugin does not
stop the rest. Only an empty `failures` means the bot erased everything it could reach.
:::

### Which data belongs to the person

- **Direct chats that are only theirs** go whole, including what the bot answered.
- **Groups, and threads shared with other people:** what the person wrote goes, and also the
  bot's replies that quote it. Other replies stay: if the bot repeated personal data in a
  group without quoting, erase those messages yourself with `bot.getStore().deleteMessage(ref)`.
- **Other ids of the same person.** The bot also covers the ids the channel knows: the LID and
  the phone number on WhatsApp, the phone and the BSUID on Cloud API and Gupshup. If you know
  more (an old number, for example), pass them:

```ts
await bot.deleteSubject('573001112233@s.whatsapp.net', { aliases: ['573009998877@s.whatsapp.net'] })
```

An alias learned before the last restart may no longer be known. Pass it, or give the channel a
persistent identity map (`identityPersistence` in Evolution and WPPConnect, `identityMap` in
Cloud API and Gupshup).

## What is stored, and for how long

| Data | Where | Kept | `deleteSubject()` |
| --- | --- | --- | --- |
| Messages, chats, contacts | Store | Until erased, or `maxMessagesPerChat` | Yes |
| `ctx.user` profile and AI memory | Store | Until erased, or its TTL | Yes |
| AI history of each conversation | Store | A window of recent messages | Yes |
| Open flows and what they collected (`c.state`) | Store | Until the flow ends | Yes |
| Handoff and `WELCOME` marker | Store | Until resumed or erased | Yes |
| Incoming and outgoing journals ([durability](./durability)) | Durability backend | `retention` (7 days); failed messages, `deadRetention` (30 days) | Yes |
| [Tickets](./integrations#tickets) of their direct chats | Store or your `storage` | Until erased | Yes, closed ones too |
| Link between chat and [Chatwoot](./integrations#chatwoot) | Store or your `storage` | Until erased | Yes; the Chatwoot server, **no** |
| Email threads (address, subject) | `threadStore` | Until erased | Yes |
| Access lists (`blacklist`, `whitelist`) | Memory and your code | Until removed | **No** |
| LID and phone pairs | Memory, or your identity map | Until evicted or erased by you | **No** |
| WhatsApp session on Baileys (keys whose names hold contacts' numbers and ids) | `sessionsDir`, or your [`sessionStore`](./baileys#session-in-a-database) | Until the device is unlinked | **No** |

A message that its author deletes for everyone loses its content on its own: see
[Deleted messages](./messages#deleted-messages).

## What you have to erase yourself

- **The messaging platform.** WhatsApp, Telegram and the rest keep their own copy.
- **Your AI provider**, under its retention policy. The bot sends it the conversation.
- **Chatwoot.** Delete the contact in Chatwoot; that removes its conversations.
- **RAG documents** in which you included personal data: remove them and index again.
- **Tickets opened from a group.** They belong to the group's chat, not to one person.
- **Events your application writes** with `@botmesh/events`: only the bot's own records are erased.
- **Backups and logs.** The bot does not log message bodies, and hashes ids by default
  (`logIds`), but your own logs may hold more. Erase a restored backup again.

## Erase the data of your plugin

A plugin that keeps personal data takes part in both calls with `ctx.onSubjectData()`:

```ts
import { definePlugin } from '@botmesh/core'

const notes = new Map<string, string[]>()

export const notesPlugin = definePlugin({
  name: 'notes',
  version: '1.0.0',
  install(ctx) {
    ctx.onSubjectData({
      export: ({ ids }) => ids.flatMap((id) => notes.get(id) ?? []),
      erase: ({ ids }) => ids.filter((id) => notes.delete(id)).length, // how many records went
    })
  },
})
```

`ids` are all the ids of the person and `chatIds` the direct chats that are only theirs. If
`erase` throws, the error is reported in `failures` under the plugin's name. Unplugging the
plugin removes the handler.

A host application without a plugin of its own can register one just for this.

## Next steps

- [Persistent user data](./user-data)
- [Security](./security)
- [Durable processing](./durability)
