---
'@modern-js/runtime-extensions': patch
---

perf(i18n): look localised URLs up in an index built once per map, instead of sorting the whole map for every link

perf(i18n): 每个映射只构建一次索引来查找本地化 URL，不再为每个链接重新排序整个映射
