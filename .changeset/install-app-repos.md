---
"setup": patch
---

Add the app repository install step: on desktop and server, `setup install` clones `nathanvale/hyperflow` into a staging folder, runs `bun install --frozen-lockfile` there, and moves it to `~/code/hyperflow` only when both succeed. It is skipped with a repair line when `gh` is signed out or `bun` is missing, and `setup check` reports a missing `~/code/hyperflow/bin/hyperflow` as drift.
