---
'@botmesh/core': patch
'@botmesh/ai': patch
'@botmesh/baileys': patch
'@botmesh/chatwoot': patch
'@botmesh/discord': patch
'@botmesh/events': patch
'@botmesh/meta': patch
'@botmesh/redis-store': patch
'create-botmesh': patch
---

Work started in the background (socket close, sweeps, timers, queued sends) can no longer end the process with an unhandled rejection: every such promise now has an error handler.
