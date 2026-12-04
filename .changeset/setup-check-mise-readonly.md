---
"setup": patch
---

Keep `setup check` read-only when running `mise` by directing `MISE_DATA_DIR`, `MISE_STATE_DIR`, `MISE_CACHE_DIR`, and `MISE_SHIMS_DIR` to a throwaway scratch folder while pointing `MISE_INSTALLS_DIR` at the real installs directory.
