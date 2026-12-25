---
'@modern-js/server-core': patch
---

perf(server-core): render a missing or stale page of the SSR cache once for all visitors who arrive meanwhile

perf(server-core): SSR 缓存页面缺失或过期时，同时到达的访客共享一次渲染
