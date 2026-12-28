---
'@modern-js/app-tools': patch
'@modern-js/server-core': patch
'@modern-js/runtime': patch
'@modern-js/renderer-core': patch
'@modern-js/plugin-i18n': patch
'@modern-js/i18n-runtime-extensions': patch
'@modern-js/create': patch
---

fix: Preserve Node response types and let HTTP/1 and HTTP/2 handlers clone, read or cancel request bodies without hanging. Omit disabled crossorigin on preloads. Validate renderer entries and resource stages, ignore invalid language weights, and handle missing route and template options explicitly.

fix: 保留 Node 响应类型，让 HTTP/1 和 HTTP/2 处理函数在克隆、读取或取消请求体时不再挂起。在预加载标签中省略已禁用的 crossorigin 属性。校验渲染入口和资源阶段，忽略无效的语言权重，并明确处理缺失的路由和模板选项。
