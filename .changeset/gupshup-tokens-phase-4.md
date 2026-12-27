---
'@botmesh/gupshup': minor
---

- Authentication without an API key, which Gupshup stops accepting on 31 March 2027: `appId` + `customerSecret` (the provider generates the 24-hour app token and renews it) or `token` (a string or a function, for a Universal Token). `apiKey` is now optional and deprecated: it works until that date and logs a warning.
