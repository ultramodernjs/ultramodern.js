---
'@modern-js/runtime-utils': patch
---

perf(runtime-utils): run a function wrapped with `cache` once when many callers need the same missing or expired entry

perf(runtime-utils): 多个调用同时需要同一个缺失或过期的缓存条目时，`cache` 包装的函数只执行一次
