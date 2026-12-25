---
'@modern-js/bff-effect': patch
---

perf(bff-effect): send full data batches while another batch is in flight, instead of queueing calls into an oversized batch that the server rejects

perf(bff-effect): 数据批处理在已有批次进行中时仍会发送已满的批次，不再累积成被服务端拒绝的超大批次
