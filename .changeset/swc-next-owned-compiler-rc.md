---
'@modern-js/app-tools-extensions': patch
'@modern-js/builder': patch
'@modern-js/plugin-bff-build-extensions': patch
'@modern-js/plugin-bff-extensions': patch
'@modern-js/renderer-octane': patch
'@modern-js/ultramodern-create': patch
'@modern-js/ultramodern-sandpack-profile': patch
---

Use SWC Next 0.10.0 to detect RSC server-entry directives and transform BFF source. Rspack still owns builder transforms. Rewrite BFF server global reads without replacing local bindings, and preserve source maps.

Upgrade the owned compiler to @effect/tsgo 0.74.2 and tsrs 7.1.0-rc.1 (embedded TypeScript 7.1.1-rc). Align Octane, generated workspaces, and Sandpack with the new compiler versions.

Require the validated owned payload for repository builds and tsrs API consumers. Remove discovery of RC artifacts unavailable in official Effect packages, without silently selecting a different compiler.
