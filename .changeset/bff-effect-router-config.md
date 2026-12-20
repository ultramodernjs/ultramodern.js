---
'@modern-js/bff-effect': patch
---

`defineEffectBff` accepts `routerConfig` and passes it to the Effect HTTP router, so an API can raise `maxParamLength` and report over-long path parameters as schema errors instead of 404s.
