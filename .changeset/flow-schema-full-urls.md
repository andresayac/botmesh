---
'@botmesh/flow-schema': patch
---

Media and `http` step URLs must start with `http://` or `https://`. Forms such as `http:/../file` passed the validator and several channels read them as a local path, which on Windows sent files of the server. URLs are now handed to the channel normalized.
