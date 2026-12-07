---
'@modern-js/builder': patch
'@modern-js/adapter-rstest': patch
'@modern-js/code-tools': patch
'@modern-js/ultramodern-create': patch
'@modern-js/utils': patch
'@modern-js/app-tools': patch
---

Update Rsbuild and its Less, Sass, SVG, Tailwind, and typed CSS Modules plugins.
Use Oxlint 1.97 and Oxfmt 0.82 in generated workspaces.

Track explicit Modern config files in Rstest's changed-file selection and build cache.
Let Oxlint scan custom-rule targets once, exclude generated files, and preserve plugin errors.
Resolve generator formatting ignores from the workspace root so linked repositories remain untouched.
Render repository templates with stable LF line endings on every platform without changing substituted values.

Refresh Babel, SWC, webpack, runtime dependencies, and developer tooling after checking upstream release notes.
Migrate injected CSS minification to cssnano 10 while preserving configured browser targets, relative URLs, and safe-area longhands.
Update Inquirer to its bundled types and remove the deprecated declaration stub.
