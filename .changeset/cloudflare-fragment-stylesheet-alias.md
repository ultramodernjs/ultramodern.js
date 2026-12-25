---
'@modern-js/app-tools-extensions': patch
---

Link a distributed SSR fragment's verified stylesheets when its components render the remote alias as their boundary id, and report the stylesheets of nested remotes with the fragment that composed them. The Cloudflare worker no longer fetches the remotes' public manifests to rediscover them.
