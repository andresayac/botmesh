---
'@botmesh/core': patch
'@botmesh/baileys': patch
'@botmesh/discord': patch
'@botmesh/telegram': patch
---

- `ConnectionUpdate.terminal`: `true` on a `'closed'` the provider will not recover from by itself (Baileys out of reconnection attempts, session taken over or unreadable; a token Discord or Telegram rejects; another Telegram poller). The deployment guides use it to end the process when a restart helps. Before, a bot out of attempts looked like one that was still retrying, and its health check kept passing.
