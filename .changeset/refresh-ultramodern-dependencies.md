---
'@modern-js/utils': major
'@modern-js/adapter-rstest': minor
'@modern-js/app-tools': minor
'@modern-js/app-tools-extensions': minor
'@modern-js/bff-core': patch
'@modern-js/bff-effect': patch
'@modern-js/bff-runtime': patch
'@modern-js/boundary-debugger': patch
'@modern-js/builder': patch
'@modern-js/code-tools': patch
'@modern-js/create': patch
'@modern-js/federation-runtime': patch
'@modern-js/i18n-integration': patch
'@modern-js/i18n-runtime-extensions': patch
'@modern-js/plugin-bff': patch
'@modern-js/plugin-bff-build-extensions': patch
'@modern-js/plugin-bff-extensions': patch
'@modern-js/plugin-i18n': patch
'@modern-js/plugin-polyfill': patch
'@modern-js/renderer-core': minor
'@modern-js/renderer-octane': patch
'@modern-js/renderer-solid': patch
'@modern-js/runtime': patch
'@modern-js/runtime-extensions': patch
'@modern-js/runtime-renderer-extensions': patch
'@modern-js/runtime-utils': patch
'@modern-js/sandpack-react': patch
'@modern-js/server': patch
'@modern-js/server-core': patch
'@modern-js/server-runtime-extensions': patch
'@modern-js/ultramodern-app-tools': patch
'@modern-js/ultramodern-create': minor
'@modern-js/ultramodern-sandpack-profile': patch
---

Remove `ora`, `signale`, `Signale`, `SignaleOptions` and `stripAnsi` from `@modern-js/utils`, including the `ora` and `strip-ansi` subpaths. Use `node:util`'s `stripVTControlCharacters` or import a terminal UI library directly. Refresh generated workspaces to Node 26.15.1, pnpm 12.31.0, Effect 4.2.2, tsrs 7.1.0 and native fetch. Use Rstest 1.0.0 with the test adapter and Storybook builder 4.1 or later in the 4.x line. Deploy client and server renderers together for the `seroval-json@1.9.11` wire format.
