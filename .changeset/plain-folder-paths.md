---
"setup": patch
---

The delete-safety hook now tells a session straight away when it did not record a temp folder the session asked `mktemp -d` for, and both that message and the refusal name the form that works: run `mktemp -d` as its own command, so the path is alone on its line. The hook accepts nothing new.
