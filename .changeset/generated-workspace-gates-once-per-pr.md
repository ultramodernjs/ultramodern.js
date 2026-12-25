---
'@modern-js/ultramodern-create': patch
---

Generated workspaces run the workspace gates once per pull request push instead of twice. The generated workflow now limits its `push` trigger to `main`, the branch the generator initializes. Branches without a pull request no longer start the gates.
