---
"setup": patch
---

zsh now sets `AGENT_TOOL_GOOGLE_CONFIG_HOME`, so agent-tool-google can keep its settings under the `nathanvale.com` folder. It follows `XDG_CONFIG_HOME` when that is set, and `~/.config` otherwise.
