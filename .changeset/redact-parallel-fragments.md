---
'@modern-js/ultramodern-app-tools': patch
---

Install the reviewed Redact sidecar `@bleedingdev/tanstack-redact@0.3.4`. The server renderer now starts suspended siblings together, so a page that composes several distributed SSR fragments requests them in parallel instead of one after another.
