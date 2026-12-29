---
"@modern-js/adapter-rstest": patch
"@modern-js/builder": patch
"@modern-js/code-tools": patch
"@modern-js/create": patch
"@modern-js/plugin-polyfill": patch
"@modern-js/plugin-ssg": patch
"@modern-js/plugin-styled-components": patch
"@modern-js/server-core": patch
"@modern-js/ultramodern-create": patch
---

fix: Print complete generator and source-check diagnostics before exit. Keep synchronous setup in the framework hook dispatcher without delaying request handling.

fix: 在退出前完整输出项目生成和源码检查的诊断信息。由框架钩子执行同步配置，保持请求处理时序不变。
