---
'@modern-js/boundary-debugger': patch
'@modern-js/federation-runtime': patch
'@modern-js/i18n-integration': patch
'@modern-js/image': patch
'@modern-js/plugin': patch
'@modern-js/plugin-i18n': patch
'@modern-js/plugin-tanstack': patch
'@modern-js/render': patch
'@modern-js/renderer-core': patch
'@modern-js/renderer-octane': patch
'@modern-js/renderer-solid': patch
'@modern-js/runtime': patch
'@modern-js/runtime-extensions': patch
'@modern-js/runtime-renderer-extensions': patch
---

fix(runtime): Preserve deferred route values and errors through hydration, carry plugin hook types through registration, and keep renderer and locale state scoped to each request.

fix(runtime): 在水合过程中保留路由延迟数据和错误，在注册插件时传递钩子类型，并隔离每个请求的渲染器和语言状态。
