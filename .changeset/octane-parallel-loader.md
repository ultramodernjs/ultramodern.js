---
'@modern-js/renderer-octane': patch
'@modern-js/renderer-solid': patch
'@modern-js/plugin-tanstack': patch
'@modern-js/ultramodern-app-tools': patch
'@modern-js/ultramodern-create': patch
---

Compile Octane modules in Rspack's shared worker pool again. The native renderer packages now ship an Octane compiler whose loader works in Rspack 2.4 worker threads and no longer sets the deprecated per-rule worker limit.
