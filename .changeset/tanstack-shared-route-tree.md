---
'@modern-js/plugin-tanstack': patch
'@modern-js/plugin': patch
---

perf(plugin-tanstack): build the server route tree once per bundle instead of for every request, and in linear instead of quadratic time

perf(plugin-tanstack): 服务端路由树每个产物只构建一次，不再为每个请求重复构建，构建耗时也从平方级降为线性
