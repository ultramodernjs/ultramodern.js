---
'@modern-js/ultramodern-app-tools': patch
'@modern-js/server-runtime-extensions': patch
'@modern-js/bff-effect': patch
---

Validate native renderer output paths and federation settings before publishing build artifacts. Preserve optional request data and cancellation in batched BFF handlers, and expire mutable asset inventories by elapsed time rather than the system clock.

在发布构建产物前校验原生渲染器输出路径与模块联邦配置。批量 BFF 处理保留可选请求数据及取消行为，并按实际经过的时间而非系统时钟刷新可变资源清单。
