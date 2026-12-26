---
'@botmesh/email': minor
---

Security and reliability fixes:

- A small email made of millions of empty MIME parts can no longer exhaust the memory: over 1000 parts or 10,000 header lines it is skipped as `invalid`.
- `requireAuthentication` cannot be fooled by text the sender places inside a quoted address. `dmarc=fail` always wins, `dmarc=pass` needs `header.from`, and an email with several `From` addresses is rejected.
- A login refused for now (`UNAVAILABLE`, `LIMIT`, too many connections) is retried instead of stopping the channel, and `start()` works again after `sessionInvalid`.
- `accessToken` accepts a function, called at every login, so OAuth2 keeps working after the first token expires.
- If the thread store fails, the inbound email is retried (then left unread) instead of lost, and an email SMTP already accepted is not sent twice.
