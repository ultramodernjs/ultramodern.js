---
'@modern-js/server-runtime-extensions': patch
---

perf(server): expand localised loader routes once per server bundle instead of for every data request

perf(server): 每个服务端产物只展开一次本地化 loader 路由，不再为每个数据请求重复展开
