---
'@modern-js/runtime-utils': patch
---

fix(runtime-utils): keep revalidated `cache` entries invalid when a store evicts their tag value, and give callers that waited for the same entry their own copy

fix(runtime-utils): 存储淘汰标签值后，已失效的 `cache` 条目不再恢复；等待同一条目的多个调用各自获得独立副本
