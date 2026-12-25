---
'@modern-js/server-core': patch
---

perf(server-core): register render routes for pages only, so thousands of `config/public` files no longer stall the first request

perf(server-core): 仅为页面注册渲染路由，避免大量 `config/public` 文件拖慢首个请求
