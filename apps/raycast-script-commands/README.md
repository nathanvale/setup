# Raycast Script Commands

Raycast runs these scripts from keyboard shortcuts. They took over the
app-launch, monitor-input and clipboard shortcuts that Karabiner used to own.
Karabiner now keeps only what Raycast can't do: Caps Lock as Control,
Control + H/J/K/L as arrows (not in Ghostty) and blocking ⌘M. It also carries
three rules that ship disabled until you switch them on in Karabiner: the two
SuperWhisper shortcuts (Right Shift + Option + Space and Right Shift + Option +
A) and the Stream Deck pedal (F13 as Right Option).

## Setup

1. Raycast Settings → Extensions → **+** → Add Script Directory, and choose
   `~/code/setup/apps/raycast-script-commands`.
2. Give each command the shortcut below. Raycast's shortcut settings can do
   this one command at a time.

## Shortcuts

There is no Hyper Key. Shortcuts use ⌃⌥⌘, pressed with the three keys at the
bottom left of the keyboard. Raycast's Hyper Key setting stays on None.

| Shortcut | Script | Runs |
| --- | --- | --- |
| ⌃1 | `hyperflow-1.sh` | `hyperflow slot focus 1` |
| ⌃2 | `hyperflow-2.sh` | `hyperflow slot focus 2` |
| ⌃3 | `hyperflow-3.sh` | `hyperflow slot focus 3` |
| ⌃4 | `hyperflow-4.sh` | `hyperflow slot focus 4` |
| ⌃5 | `hyperflow-5.sh` | `hyperflow slot focus 5` |
| ⌃6 | `hyperflow-6.sh` | `hyperflow slot focus 6` |
| ⌃7 | `hyperflow-7.sh` | `hyperflow slot focus 7` |
| ⌃⌥⌘ 7 | `hyperflow-h3.sh` | `hyperflow slot focus H3` (Music) |
| ⌃⌥⌘ 8 | `hyperflow-h4.sh` | `hyperflow slot focus H4` (Podcasts) |
| ⌃⌥⌘ 9 | `hyperflow-h5.sh` | `hyperflow slot focus H5` (Calendar) |
| ⌃⌥⌘ S | `hyperflow-s.sh` | `hyperflow slot focus S` |
| ⌃⌥⌘ F | `hyperflow-f.sh` | `hyperflow slot focus F` |
| ⌃⌥⌘ 1 | `monitor-input-macbook.sh` | `bin/ddc-switch 27` |
| ⌃⌥⌘ 2 | `monitor-input-mac-mini.sh` | `bin/ddc-switch 15` |
| ⌃⌥⌘ T | `clean-paste.sh` | trims leading whitespace on the clipboard |
| ⌃⌥⌘ O | `mail-to-obsidian.sh` | `bin/mail-to-obsidian` |

Caps Lock is Control, so ⌃1 is Caps + 1. HyperFlow's app slots live in
`~/.config/hyperflow/workspaces.json`.

The `hyperflow-*.sh` scripts are thin wrappers. Each runs
`~/code/hyperflow/bin/hyperflow slot focus <slot>`, from the `hyperflow`
repository. Pressing a slot opens its app, and pressing it again steps through
that app's windows. Run `hyperflow slot plan <slot>` to see what a press would
do without doing it. Raycast needs one file per command, so each slot keeps its
own file; the slot-to-app map is not repeated here.
