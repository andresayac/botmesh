---
'@botmesh/baileys': minor
---

`bot.on('status')` now reports the delivery and read receipts of the bot's messages, and the sends that WhatsApp refuses after accepting them. `receipts` chooses which: `'direct'` (default) for 1:1 chats, `'all'` to add one event per group member, `'off'` for failures only. Messages deleted for everyone arrive as `message-deleted` (a deletion by a group admin is checked against the group), and shared contacts are on `ctx.sharedContacts`.
