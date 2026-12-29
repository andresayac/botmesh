# @botmesh/mysql-store

## 1.0.0-beta.2

### Minor Changes

- 3d47c4a: - **Breaking, `@botmesh/mongo-store`:** the `mongodb` driver must be 7.9 or later, or 8. Version 6 has no fix for a critical advisory with `mongodb+srv://` URLs. `mongodb` 8 is now supported and needs Node.js 22.24 or later.
  - **Breaking, `@botmesh/mysql-store`:** `mysql2` must be 3.25 or later. The README explains the `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` error that recent `mysql2` versions give on MySQL 8 without TLS.

## 1.0.0-beta.1

### Minor Changes

- 4d0f4a3: Keep the WhatsApp session of Baileys in a database.
  
  - `@botmesh/baileys`: `sessionStore` replaces the session folder. Only one process can use a session: the last one to start takes it over, and the previous one closes with the reason `sessionTakenOver`. `importSession()` copies an existing folder without a new QR, and `encryptSessionStore()` encrypts the values.
  - `@botmesh/postgres-store`, `mysql-store`, `sqlite-store` and `redis-store`: `store.sessions()`. Redis needs `appendonly yes` and `maxmemory-policy noeviction`.
  - `@botmesh/sqlite-store`: the file moves to schema version 3 (two new tables). Earlier releases refuse a file this one has opened, so back it up before upgrading.
  - `@botmesh/core`: the `SessionStore` contract in `/spi` and `MemorySessionStore` in `/testing`.
- 8c8be37: The same option now has the same name everywhere. `PostgresStore`, `PostgresDurability` and `MysqlStore` accept `url`, like the Redis and Mongo stores; `DiscordProvider`, `TwilioProvider` and `DialogflowClient` accept `baseUrl`, like the other channels. The previous names (`connectionString`, `uri`, `apiUrl`, `apiBaseUrl`) keep working; giving both with different values throws. The Redis classes take any partial `LoggerLike` as `logger`.
- 121984d: `listChats`, `listContacts` and `listCheckpoints` accept `{ prefix }`, and the bot uses it: with several bots or tenants in one database, each one now reads only its own rows instead of everybody's. The stores also gain `getMessagesBySender()` (not Redis) and `listConversations()` (not Redis Cluster).

### Patch Changes

- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.
- Updated dependencies [8828664]
- Updated dependencies [4d0f4a3]
- Updated dependencies [7905edc]
- Updated dependencies [cba7d87]
- Updated dependencies [72e0671]
- Updated dependencies [8dadc1c]
- Updated dependencies [d551bed]
- Updated dependencies [72e0671]
- Updated dependencies [121984d]
- Updated dependencies [f843bd9]
- Updated dependencies [837f937]
- Updated dependencies [4342dd5]
  - @botmesh/core@2.0.0-beta.5

## 1.0.0-beta.0

### Major Changes

- 0af51cd: First public release of the PostgreSQL, MySQL/MariaDB and MongoDB stores. API frozen like the other public stores:
  
  - The database drivers (`pg`, `mysql2`, `mongodb`) are now **peer dependencies**, loaded only when a store (or `PostgresDurability`) creates its own pool or client; a missing driver fails with an install hint. Injected pools and clients need nothing else.
  - No published declaration names a driver type: `NativePostgresPool`, `NativeMysqlPool` and `NativeMongoClient` are structural interfaces that a real `pg.Pool`, mysql2 pool or `MongoClient` satisfies, so `@types/pg` is no longer a dependency of `@botmesh/postgres-store`.
  - `logger` takes `Partial<LoggerLike>` in every store and in `PostgresDurability`.
  - `@botmesh/mysql-store`: `PoolLike` and `ConnectionLike` are now `MysqlPoolLike` and `MysqlConnectionLike`. A single statement picked as a deadlock victim is retried (up to 5 times): concurrent saves and `maxMessagesPerChat` trims of one chat deadlocked on MariaDB.
  - `@botmesh/mongo-store`: accepts the `mongodb` 6.x and 7.x drivers. With 7.x on a standalone server, `deleteChat` failed (the driver reports the missing transaction support differently); it now falls back to two deletes as with 6.x. `ScheduleDoc` is now `MongoScheduleDoc`, and `MongoLikeSession` is exported. A store that builds its own client creates it on `start()`: calls before `start()` reject with a "not started" error.

### Patch Changes

- 71cf52c: Harden the connection setup and the input limits. A malformed `uri` (or one that is not `mysql://`/`mariadb://`, or holds an unencoded `#`, or an `@` after the host, the sign of an unencoded `/` or `?` in the password) now throws a `TypeError` from the constructor that never repeats the URI, instead of Node's `Invalid URL` error carrying the password in its `input`. `uri` and the discrete options combine (the discrete ones override the matching parts) instead of the URI being silently dropped. When `start()` cannot reach the server it names `host:port` and the database (mysql2 reported a refused `localhost` with an empty message), keeping `err.code` and the original error as `cause`. `tablePrefix` is limited to 43 characters (55 for `MysqlScheduleStore`), so a long prefix no longer leaves half the tables created. Ids over 1024 bytes and `ctx.user` values of 16 MiB or more fail with a `RangeError` before anything is written. A statement of 1 MiB or more runs on its own connection, closed when it fails (a statement over `max_allowed_packet` used to leave a dead connection in the pool that failed the next statement); a statement that could not be written to an already-closed connection is sent once more; and `stop()` during `start()` closes the pool being created.
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/core@2.0.0-beta.4
