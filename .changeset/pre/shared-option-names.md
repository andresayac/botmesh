---
'@botmesh/postgres-store': minor
'@botmesh/mysql-store': minor
'@botmesh/redis-store': patch
'@botmesh/discord': minor
'@botmesh/twilio': minor
'@botmesh/dialogflow': minor
---

The same option now has the same name everywhere. `PostgresStore`, `PostgresDurability` and `MysqlStore` accept `url`, like the Redis and Mongo stores; `DiscordProvider`, `TwilioProvider` and `DialogflowClient` accept `baseUrl`, like the other channels. The previous names (`connectionString`, `uri`, `apiUrl`, `apiBaseUrl`) keep working; giving both with different values throws. The Redis classes take any partial `LoggerLike` as `logger`.
