---
'@botmesh/baileys': minor
'@botmesh/core': minor
'@botmesh/mysql-store': minor
'@botmesh/postgres-store': minor
'@botmesh/redis-store': minor
'@botmesh/sqlite-store': minor
---

Keep the WhatsApp session of Baileys in a database.

- `@botmesh/baileys`: `sessionStore` replaces the session folder. Only one process can use a session: the last one to start takes it over, and the previous one closes with the reason `sessionTakenOver`. `importSession()` copies an existing folder without a new QR, and `encryptSessionStore()` encrypts the values.
- `@botmesh/postgres-store`, `mysql-store`, `sqlite-store` and `redis-store`: `store.sessions()`. Redis needs `appendonly yes` and `maxmemory-policy noeviction`.
- `@botmesh/sqlite-store`: the file moves to schema version 3 (two new tables). Earlier releases refuse a file this one has opened, so back it up before upgrading.
- `@botmesh/core`: the `SessionStore` contract in `/spi` and `MemorySessionStore` in `/testing`.
