---
'@modern-js/app-tools': patch
'@modern-js/app-tools-extensions': patch
'@modern-js/bff-core': patch
'@modern-js/bff-effect': patch
'@modern-js/builder': patch
'@modern-js/create-request': patch
'@modern-js/plugin-bff': patch
'@modern-js/plugin-bff-build-extensions': patch
'@modern-js/plugin-bff-extensions': patch
'@modern-js/plugin-data-loader': patch
'@modern-js/plugin-ssg': patch
'@modern-js/server': patch
'@modern-js/server-runtime-extensions': patch
'@modern-js/server-utils': patch
'@modern-js/types': patch
'@modern-js/ultramodern-app-tools': patch
'@modern-js/ultramodern-create': patch
'@modern-js/utils': patch
---

fix: Return typed promises from BFF handlers, reject exhausted port searches, preserve static route output and check generated workspace inputs against their actual dependencies.

fix: 为 BFF 处理函数返回准确的 Promise 类型，在端口重试耗尽时抛出错误，保留静态路由输出，并按实际依赖校验生成的工作区输入。
