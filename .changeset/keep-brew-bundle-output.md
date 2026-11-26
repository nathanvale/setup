---
"setup": patch
---

Save failed or timed-out `brew bundle` output to `<stateRoot>/logs/brew-bundle-<timestamp>.log` (mode 0600 in a 0700 folder) and name the log path and failing Brewfile entries in the `setup install` failure message.
