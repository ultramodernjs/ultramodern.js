---
'@modern-js/runtime-extensions': patch
---

perf(runtime-extensions): load route chunks of streamed pages with `async`, so the browser shows the HTML without waiting for their JavaScript

perf(runtime-extensions): 流式页面的路由脚本改用 `async` 加载，浏览器无需等待其 JavaScript 即可显示 HTML
