---
'@botmesh/redis-store': patch
---

`migrateToClusterLayout`:

- New `copy: false`, to delete the source keys later without copying them again. `deleteSource: true` on a prefix that already uses the cluster layout now throws unless `copy` is set: the second copy brought back chats, checkpoints and user data deleted since the migration.
- The mirror rollback throws when the source has no layout marker (wrong prefix, second rollback, or a retry after an interrupted deletion). It used to delete the legacy data.
- A complete rollback removes the layout marker of the source before deleting its keys, also on another server.
