---
'@botmesh/baileys': minor
---

Native buttons and lists, message edits and mentions.

- `interactive: 'native'` sends `buttons`, `list` and `card` content as real WhatsApp buttons and lists (default: numbered text, as before). A tap arrives as an interaction with the id of the button.
- `ctx.sendNative('baileys', { interactive })` sends carousels, link, call and copy buttons, and offers.
- `ctx.edit()` edits the bot's own text messages (it sent a new message before), and `SendOptions.mentions` works.
- Numbered text keeps the links of the buttons and the section titles and descriptions of a list. A `card` now sends its image, and rejects when the image cannot be downloaded.
- With the default mode too, a tap on native buttons that the bot's number sent is an interaction whose body is the id, not the visible text.
