---
'@botmesh/mongo-store': minor
'@botmesh/mysql-store': minor
---

- **Breaking, `@botmesh/mongo-store`:** the `mongodb` driver must be 7.9 or later, or 8. Version 6 has no fix for a critical advisory with `mongodb+srv://` URLs. `mongodb` 8 is now supported and needs Node.js 22.24 or later.
- **Breaking, `@botmesh/mysql-store`:** `mysql2` must be 3.25 or later. The README explains the `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` error that recent `mysql2` versions give on MySQL 8 without TLS.
