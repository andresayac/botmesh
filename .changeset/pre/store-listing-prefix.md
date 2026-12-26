---
'@botmesh/core': minor
'@botmesh/sqlite-store': minor
'@botmesh/postgres-store': minor
'@botmesh/mysql-store': minor
'@botmesh/mongo-store': minor
'@botmesh/redis-store': minor
---

`listChats`, `listContacts` and `listCheckpoints` accept `{ prefix }`, and the bot uses it: with several bots or tenants in one database, each one now reads only its own rows instead of everybody's. The stores also gain `getMessagesBySender()` (not Redis) and `listConversations()` (not Redis Cluster).
