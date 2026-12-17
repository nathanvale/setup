---
"setup": minor
---

Move personal global agent instructions (`pointer/global.md` and its six owned `docs/agents/` pages) from dotfiles into setup, point all four harness instruction pointers at setup's `pointer/global.md`, add `setup migration plan|apply|revert harness-cutover` for linked instruction pointers, and detect pointers resolving into `~/code/dotfiles` in `setup check`.
