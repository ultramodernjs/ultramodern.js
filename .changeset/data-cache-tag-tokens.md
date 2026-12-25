---
'@modern-js/runtime-utils': patch
---

perf(runtime-utils): store one small value per cache tag instead of the list of all its keys, so writes and `revalidateTag` no longer slow down as the cache grows and never miss an entry

perf(runtime-utils): 每个缓存标签只存储一个小值而非全部键的列表，写入和 `revalidateTag` 不再随缓存增长而变慢，也不会遗漏条目
