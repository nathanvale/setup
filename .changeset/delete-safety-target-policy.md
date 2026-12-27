---
"setup": patch
---

Widened `bin/delete-safety` to refuse local and ssh deletes targeting `/`, direct children of `/`, the home folder and its direct children, local git repository tops and `.git` folders, and unresolvable targets (unset or empty variables, command substitutions, or `.`/`..` after an unresolvable `cd`), while continuing to allow git-ignored folders checked via `git check-ignore`, session-recorded temp folders, `git worktree remove`, and ordinary deletes.
