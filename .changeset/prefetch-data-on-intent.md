---
'@modern-js/runtime': patch
'@modern-js/runtime-extensions': patch
---

perf(router): prefetch the loader data of a link when it is hovered, focused or touched instead of when it renders; `prefetch="render"` keeps the old timing

perf(router): 链接的 loader 数据改为在悬停、聚焦或触摸时预取，而不是在渲染时；`prefetch="render"` 可保留原有时机
