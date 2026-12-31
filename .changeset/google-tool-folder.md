---
"setup": patch
---

zsh now sets `AGENT_TOOL_GOOGLE_CONFIG_HOME`, so agent-tool-google can keep its settings under the `nathanvale.com` folder. It uses the `XDG_CONFIG_HOME` the caller passed in, and `~/.config` otherwise. The tool does not read this setting yet.
