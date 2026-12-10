---
"setup": minor
---

Add group-scoped `layer-cutover`: every link-map row names a link group, `setup migration plan|apply|revert layer-cutover --group <name>` moves one group off the old dotfiles checkout, and the read-only `setup migration check layer-cutover --group <name>` fails while any path in the group still resolves into it. `setup install` now refuses while the old checkout exists until every group the active profile uses has a done ledger, and names the missing groups.
