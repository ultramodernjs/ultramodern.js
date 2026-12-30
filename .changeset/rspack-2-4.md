---
'@modern-js/builder': minor
'@modern-js/app-tools': minor
'@modern-js/plugin-bff': patch
'@modern-js/runtime': patch
'@modern-js/plugin-tanstack': patch
'@modern-js/image': patch
'@modern-js/plugin-styled-components': patch
'@modern-js/renderer-solid': patch
'@modern-js/renderer-octane': patch
'@modern-js/ultramodern-app-tools': patch
'@modern-js/ultramodern-create': patch
---

Move to Rspack 2.4 and Rsbuild 2.4.

- Development uses Rspack's native file watcher. Set `tools.rspack.experiments.nativeWatcher` to `false` to go back to Watchpack.
- The new `css` option turns on Rspack's built-in CSS support. It is off by default.
- Solid compiles through the official `@rsbuild/plugin-solid`.
- Parallel loaders use at most four worker threads.
- Unused TanStack Router, Image and styled-components code is dropped from bundles.
- A BFF client now follows handlers that an API file re-exports from another file.
- Pages whose entry chunk has the id `0` keep their route manifest.
