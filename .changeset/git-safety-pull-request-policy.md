---
"setup": minor
---

Added a `gh pr` policy to `bin/git-safety` that refuses draft pull requests (`gh pr create --draft` / `-d`) and rebase merges (`gh pr merge --rebase` / `-r`) across direct `gh`, `ghh exec --account <login> -- ...`, and shell-function wrappers, naming the rule and repair in each refusal.
