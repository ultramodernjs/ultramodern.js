---
'@modern-js/create': patch
---

fix: Use strict environment and string checks in both MCP Apps templates. Keep the 8080 default when `PORT` is absent and reject blank todo titles without trimming the submitted text.

fix: 两种 MCP Apps 模板均使用严格的环境变量和字符串检查。未设置 `PORT` 时仍默认使用 8080 端口；拒绝空白待办标题，提交时保留原始文本。
