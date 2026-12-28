---
"setup": patch
---

Read the multi-line arrays that Mise 2026.12.4 writes in `mise.lock` (such as atuin's `unsupported_platforms`) in `bin/dotfiles/toolchain`, so `toolchain update --apply` can publish again. An array still open at end of file, a missing separator, a nested array or inline table, or content after the closing bracket is still refused, naming the line where the array opens.
