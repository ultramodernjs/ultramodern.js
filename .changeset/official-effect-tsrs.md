---
'@modern-js/app-tools-extensions': patch
'@modern-js/ultramodern-app-tools': patch
'@modern-js/ultramodern-create': patch
'@modern-js/ultramodern-sandpack-profile': patch
'@modern-js/renderer-solid': patch
'@modern-js/renderer-octane': patch
'@modern-js/builder': patch
'@modern-js/plugin-bff': patch
'@modern-js/bff-effect': patch
'@modern-js/plugin-bff-extensions': patch
'@modern-js/plugin-bff-build-extensions': patch
---

Use the official Rust compiler from @effect/tsgo 0.78.0 with tsrs 7.1.0-rc.3 for checks, declarations and API consumers. Remove bundled compiler binaries and postinstall preparation. Enable the fast preset by default without falling back to Go.

Update Effect and its native OpenTelemetry integration to 4.2.1, refresh build and renderer dependencies, and provide Octane's history state types for strict consumer checks.
