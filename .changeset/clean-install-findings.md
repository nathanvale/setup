---
"setup": minor
---

Fix five clean-install findings: include the exact copyable `--backup` repair command in plain conflict refusal output, pass `--no-upgrade` to `brew bundle check`, run the `git-safety` owned hook via mise's Bun shim with `MISE_GLOBAL_CONFIG_FILE` so it works without `PATH` (with the prior bare-`bun` command added to `replaces`), remove `yarn` from `config/brew/Brewfile`, and report missing instruction-pointer targets as `missing-target` drift with exit code 3 in `setup check`.
