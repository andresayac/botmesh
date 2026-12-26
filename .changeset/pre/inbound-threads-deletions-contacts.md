---
'@botmesh/core': minor
'@botmesh/telegram': minor
'@botmesh/evolution': minor
'@botmesh/wppconnect': minor
'@botmesh/instagram': minor
'@botmesh/discord': minor
'@botmesh/meta': minor
'@botmesh/gupshup': minor
---

Three things the channel contract was missing:

- **Threads.** `ctx.threadId` is the topic of a message in a Telegram forum. Replies, typing, previews and conversations stay in it, each topic has its own conversations, and `bot.send(chatId, content, { threadId })` and `bot.trigger(name, { threadId })` reach one from outside. Before this, replies in a forum went to the General topic.
- **Deleted messages.** `bot.on('message-deleted')` with Baileys, Evolution API, WPPConnect, Instagram and Discord. The content of the stored message is erased; `deletedMessages: 'keep'` keeps it and only sets `deletedAt`.
- **Contacts.** `ctx.sharedContacts` has the names, phones and user ids of shared contact cards.

Provider authors: `toInboundContacts()` in `@botmesh/core/spi`, `ChatInfo.threadId`, `SendOptions.threadId` and the `message-deleted` event.
