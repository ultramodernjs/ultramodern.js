---
'@modern-js/server-core': patch
---

perf(server-core): read the HTML of a prerendered page when it is requested, instead of reading every page before the first response

perf(server-core): 预渲染页面的 HTML 在被请求时读取，不再在首个响应之前读取所有页面
