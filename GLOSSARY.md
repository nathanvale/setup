# Glossary

## Fingerprint

A test snapshot of every entry under a root directory used to prove that read-only commands, refusals, and reverts leave the expected state behind. For each entry it records path, type, mode, owner, inode, size, and link target, plus a SHA-256 content hash for regular files. Secret-shaped paths (matched on both the original path and the resolved path) are never opened; they compare nanosecond modification and change times instead, or path, type, mode, and size only after a revert. All other allowances (scan-log appends, writes inside a named ledger folder, and inode changes after revert) are opt-in options rather than defaults.
