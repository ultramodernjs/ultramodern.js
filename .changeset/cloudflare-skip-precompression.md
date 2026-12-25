---
'@modern-js/ultramodern-app-tools': patch
'@modern-js/main-doc': patch
---

Stop emitting `.br` and `.gz` copies by default when the deploy target is `cloudflare`. Cloudflare Static Assets compresses the original file at the edge and never serves the copies. Other targets keep them, and an explicit `output.precompress` still wins.
