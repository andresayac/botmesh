---
'@botmesh/core': minor
'@botmesh/tickets': minor
'@botmesh/chatwoot': minor
'@botmesh/email': minor
'@botmesh/events': patch
'@botmesh/baileys': minor
'@botmesh/evolution': minor
'@botmesh/wppconnect': minor
'@botmesh/meta': minor
'@botmesh/gupshup': minor
'@botmesh/wa-gateway-kit': minor
---

`bot.deleteSubject()` and `bot.exportSubject()` now reach all of a person's data. Before this, erasure missed the direct chats of channels where the chat id is not the user id (Discord, email), the AI history and the open flows kept in them, the durable journals, tickets and Chatwoot links.

- A direct chat that is only theirs goes whole, with the bot's replies. In groups, what they wrote goes, and the bot's replies that quote it.
- The journals of `BotConfig.durability` are cleaned too (`result.journal`). Inbound records that failed for good are now dropped after 30 days: `durability.deadRetention`, `0` keeps them.
- Other ids of the same person are covered: the LID and phone number of WhatsApp, a BSUID, and any you pass in `{ aliases }`.
- Plugins take part with `ctx.onSubjectData({ export, erase })`; `tickets` and `chatwoot` do, and `email` forgets its threads.
- **Check `result.failures`** before confirming an erasure: a plugin or journal that could not be cleaned is listed there.

Store, journal and provider authors: optional `IStore.getMessagesBySender`, `IStore.listConversations`, `InboxJournal.discard`, `IProvider.userAliases` and `IProvider.eraseSubject`.
