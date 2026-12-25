---
'@botmesh/core': patch
---

- `slashCommandsPlugin`: when the reply to an unknown `/command` cannot be sent, the error goes to the `'error'` event (or the log) instead of ending the process with an unhandled rejection.
- Forms: the email, number and multiselect validators no longer block the event loop for seconds on a very long answer. Emails over 320 characters and multiselect answers over 4096 are refused.
