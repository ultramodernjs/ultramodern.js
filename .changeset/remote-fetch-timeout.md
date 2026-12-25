---
'@modern-js/federation-runtime': patch
---

perf(federation-runtime): time out server requests to a Module Federation remote that hangs, so its content is back seconds after the remote recovers instead of minutes

perf(federation-runtime): 服务端请求无响应的 Module Federation 远程应用时会超时，远程应用恢复后内容在数秒内而非数分钟后恢复
