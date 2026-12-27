---
'@botmesh/ai': patch
---

- A `confirm` or `dedupe` tool that exceeds its timeout is not started again with the same arguments while it is still running, nor repeated by the model in the same turn. The model is told that the outcome is unknown, and a result that arrives late is remembered as a normal run. Before, a slow payment could be charged twice.
