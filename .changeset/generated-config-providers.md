---
'@modern-js/ultramodern-create': patch
'@modern-js/app-tools-extensions': patch
---

fix(federation): Verify generated app configurations and SSR chunk filters with each package's declared dependencies instead of hoisted packages.

fix(federation): 使用各包声明的依赖验证生成的应用配置和 SSR 分块过滤器，不再依赖提升的包。
