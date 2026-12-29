---
"@modern-js/app-tools": patch
"@modern-js/app-tools-extensions": patch
"@modern-js/builder": patch
"@modern-js/plugin": patch
"@modern-js/plugin-bff": patch
"@modern-js/plugin-ssg": patch
"@modern-js/types": patch
"@modern-js/ultramodern-app-tools": patch
---

fix: Keep inherited and hidden favicon properties out of HTML configuration, omit an unset base URL from static generation callbacks, and preserve command, build and server plugin options across the CLI and builder.

fix: 生成 HTML 配置时忽略继承和不可枚举的站点图标属性，静态生成回调中省略未设置的基础网址，并在命令行工具和构建器之间保留命令、构建和服务器插件选项。
