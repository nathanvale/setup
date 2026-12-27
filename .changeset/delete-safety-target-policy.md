---
"setup": patch
---

Widened `bin/delete-safety` to refuse local and ssh deletes targeting `/`, direct children of `/`, the home folder and its direct children, local git repository tops and `.git` folders, and unresolvable targets (unset or empty variables including `$TMPDIR`, non-bare tilde forms, dynamic paths with `..`, leading brace expansions, command substitutions, or `.`/`..` after an unresolvable `cd`), with physical symlink `..` resolution, `find` leading-option and wrapper unwrapping (`exec`, `timeout`, `xargs`, `env -C`/`-S`, `command`/`builtin` `cd`, `sudo -D`), and shell syntax handling (`&`, redirections, `#` comments, backslash-newline, subshell and `||` `cd` scoping). Continues to allow non-directory deletes directly under home or `/`, git-ignored folders checked via `git check-ignore`, session-recorded temp folders (including those holding a git repository), `git worktree remove`, and ordinary deletes.
