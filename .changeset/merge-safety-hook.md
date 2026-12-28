---
"setup": patch
---

Add the `bin/merge-safety/merge-safety.ts` PreToolUse merge guard hook to refuse pull request merges outside `merge-pr.sh` with a verified typed human yes in the session transcript or an active standing permission. The hook guards against mistakes, not against an agent that sets out to cheat: an agent can still edit the transcript or the permission file, merge from a script file, or use a tool the matcher does not name. Merge words in a command refuse only when the same command holds something that could send them to GitHub.
