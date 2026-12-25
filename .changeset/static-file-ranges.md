---
'@modern-js/server-core': patch
---

perf(server-core): answer `Range` requests for static files with only the requested bytes, and stop copying large files into memory for every request

perf(server-core): 静态文件支持 `Range` 请求，仅返回所需字节，且不再为每个请求在内存中复制大文件
