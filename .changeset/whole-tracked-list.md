---
"setup": patch
---

`setup migration plan|apply config-split` now reads Git's whole list of tracked config paths. Before, it kept only the first 64 KB, so on a large checkout it moved tracked settings out of the old checkout instead of linking them. It now refuses if the list is ever cut short.
