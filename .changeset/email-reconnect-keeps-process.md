---
'@botmesh/email': patch
---

An email-only bot no longer exits with code 0 when the IMAP connection drops: the reconnect timer keeps the process alive.
