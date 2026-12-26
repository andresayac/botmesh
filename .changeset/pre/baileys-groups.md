---
'@botmesh/baileys': minor
'@botmesh/core': minor
'@botmesh/moderation': minor
---

Group administration on Baileys.

- `provider.groups` manages members, admins, settings, invite links and join requests, with the same user ids as `ctx.sender`. Member operations resolve with a result per person; an operation refused as a whole rejects with `GroupRequestError`.
- The `'group'` event has a new action, `'join-request'`: someone asks to enter a group that approves its members.
- `@botmesh/moderation`: with `BaileysProvider`, `kick` now removes the person when the bot is a group admin (it only muted them before), and the group's admins skip the rules (`adminBypass`). A kick that fails falls back to `mute`, like an unsupported one; `kickFallback: 'none'` turns that off.
