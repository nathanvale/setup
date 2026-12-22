---
"setup": patch
---

git-safety narrow mode now refuses `git worktree remove --force` (or `-f`, including `-f -f`) and `git branch -D` (or `--delete --force`), and prints the safer command: check `git -C <path> status --short --ignored`, then `git worktree remove <path>`; or `git branch -d <branch>`.
