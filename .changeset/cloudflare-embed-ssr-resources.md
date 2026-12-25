---
"@modern-js/app-tools-extensions": patch
---

Embed page HTML, the routes manifest, loadable stats and federation remotes in the generated Cloudflare Worker, so rendering no longer reads them through Static Assets on every request and a conditional request header can no longer blank them. Editing those files under `.output/public` after `modern deploy` no longer changes server-rendered pages.
