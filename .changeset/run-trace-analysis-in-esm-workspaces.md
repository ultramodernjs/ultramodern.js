---
'@modern-js/ultramodern-create': patch
---

Run the bundled Rspack trace analysis script in generated workspaces. They are ES module projects, so the CommonJS script failed on start with `require is not defined`.
