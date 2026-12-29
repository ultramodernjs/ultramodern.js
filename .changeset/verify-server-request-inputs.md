---
"@modern-js/bff-core": patch
"@modern-js/bff-runtime": patch
"@modern-js/create-request": patch
"@modern-js/plugin-data-loader": patch
"@modern-js/plugin-polyfill": patch
"@modern-js/prod-server": patch
"@modern-js/runtime-utils": patch
"@modern-js/server": patch
"@modern-js/server-core": patch
"@modern-js/types": patch
---

fix: Omit unset cache lifetimes from custom storage writes, read files from the active compiler filesystem, and check optional route, request and render inputs across development and production servers.

fix: 写入自定义缓存时省略未设置的有效期，从当前编译器的文件系统读取文件，并在开发和生产服务器中检查可选的路由、请求和渲染参数。
