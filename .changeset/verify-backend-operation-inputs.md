---
'@modern-js/plugin-bff-build-extensions': patch
'@modern-js/plugin-bff-extensions': patch
'@modern-js/backend-federation-contracts': patch
'@modern-js/surface-resolution': patch
---

Check backend federation manifests, operation metadata and target environments before loading a remote. Preserve both response-returning handlers and Hono’s standard void continuation when enforcing cross-project policy.

在加载远程服务前校验后端联邦清单、操作元数据和目标环境。执行跨项目策略时，支持返回响应的处理器和 Hono 标准的无返回值回调。
