---
'@modern-js/app-tools': patch
'@modern-js/runtime': patch
'@modern-js/plugin-tanstack': patch
'@modern-js/renderer-solid': patch
'@modern-js/runtime-extensions': patch
'@modern-js/federation-runtime': patch
---

fix: Use one set of asset declarations across React and renderer-neutral apps. Preserve memory history state during SSR, keep route preload results available for hydration, and handle absent locale, head, streaming and refresh options explicitly.

fix: 让 React 应用与渲染器无关的应用共享同一套资源类型声明。在服务端渲染期间保留内存路由状态，为客户端水合保留路由预加载结果，并明确处理缺失的语言、页面头部、流式渲染和刷新选项。
