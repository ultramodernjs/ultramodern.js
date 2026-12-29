---
"@modern-js/app-tools-extensions": patch
---

Embed page HTML, the routes manifest, loadable stats and federation remotes in the generated Cloudflare Worker, so rendering no longer reads them through Static Assets on every request and a conditional request header can no longer blank them. Private rendering inputs stay outside `.output/cloudflare/public`.
