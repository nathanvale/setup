---
"setup": patch
---

Add the `bin/merge-safety/merge-safety.ts` PreToolUse merge guard hook to refuse pull request merges outside `merge-pr.sh` with a verified typed human yes in the session transcript or an active standing permission.
