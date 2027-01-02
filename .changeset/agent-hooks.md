---
"setup": minor
---

Carry the last two agent hooks that lived only in dotfiles. The worker history gate is wired for Codex and refuses a worker that would inherit the parent session's history. The worktree hook puts Claude Code worktrees in `.worktrees/` and refuses to remove unfinished work; it is not wired yet.
