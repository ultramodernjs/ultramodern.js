---
'@modern-js/app-tools-extensions': patch
---

Keep hidden production source maps and their compressed copies out of Cloudflare Worker Static Assets. They stay in the build's `dist` directory for debugging. Maps that served files reference through `sourceMappingURL`, for example with `output.sourceMap: true`, are still published.
