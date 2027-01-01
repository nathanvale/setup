---
"setup": patch
---

`setup migration plan|apply config-split` now works on a large old checkout:

- It reads Git's whole list of tracked config paths. Before, it kept only the first 64 KB, so it moved later tracked settings out of the old checkout instead of linking them. It now refuses if the list is ever cut short.
- It makes a real folder wherever `config/links.json` links single files inside a fully tracked folder, such as `~/.config/karabiner`. Before, the `app-config` layer cutover refused those folders.
