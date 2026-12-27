---
'@botmesh/evolution': patch
'@botmesh/wppconnect': patch
'@botmesh/twilio': patch
'@botmesh/gohighlevel': patch
'@botmesh/instagram': patch
'@botmesh/messenger': patch
---

- Buttons with a `url` keep their link where the channel shows them as text (Evolution, WPPConnect, Twilio, HighLevel and Instagram): `1. Pay: https://…`. The customer used to get only the title. Lists shown as text keep the description of each row.
- Instagram: a button with `url` is part of the text and no longer a quick reply, which could not open it.
- Messenger: the `caption` of an image, video or document is sent as a text message right after it. It was dropped.
