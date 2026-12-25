---
'@modern-js/plugin-data-loader': patch
'@modern-js/runtime': patch
---

perf(router): use the loader data that a link has prefetched for the navigation, instead of requesting it again after the click

perf(router): 导航时使用链接已预取的 loader 数据，点击后不再重复请求
