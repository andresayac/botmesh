---
'@botmesh/core': patch
'@botmesh/discord': patch
---

- Discord: the first message sent after deferring a slash command or a modal takes the place of the "thinking…" reply. It used to stay on screen until Discord showed it as failed. The core sets `SendOptions.interactionId` on that message; buttons and menus do not change.
