---
'@botmesh/baileys': minor
---

Messages people sent while the bot was disconnected are processed on reconnect when they are less than 24 hours old (they were dropped). `offlineMessages: 'drop' | { maxAge }` changes it.
