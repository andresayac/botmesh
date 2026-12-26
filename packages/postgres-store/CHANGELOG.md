# @botmesh/postgres-store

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

- 3208a7c: Hardening from the beta release test against a real PostgreSQL:
  
  - `tablePrefix` longer than 42 characters now throws a `RangeError` in `PostgresStore`, `PostgresScheduleStore` and `PostgresDurability`. PostgreSQL truncates names to 63 bytes, and a long prefix made `chats`/`checkpoints` and `contacts`/`conversations` land in the same table without any error.
  - A `stop()` called while `start()` is still connecting waits for it and ends the new pool (it used to leave the store started with an open pool). Same in `PostgresDurability`.
  - With an injected `pool`, using the store (or `PostgresDurability`) before the first `start()` fails with the "not started — call start()" error, as documented, instead of a missing-table error. After `stop()` it keeps working on the injected pool, so bots that share one store or one durability backend (its `scope()` views) do not break when one of them stops. `PostgresDurability.start()` is a no-op while started.
  - `PostgresDurability.stop()` reports a failure to end its own pool to `logger.error` instead of rejecting, like `PostgresStore`.
  - `getMessage` finds a message whose id or chat id holds a lone UTF-16 surrogate (stored as U+FFFD); it used to report it missing.
- Updated dependencies [8d86135]
- Updated dependencies [618502b]
- Updated dependencies [7e9c369]
- Updated dependencies [c361ba3]
  - @botmesh/core@2.0.0-beta.4
