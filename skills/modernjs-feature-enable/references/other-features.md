# 其它功能的手动接入

- `styled-components`：参阅[插件指南](https://modernjs.dev/zh/plugin/official/cli-plugins/plugin-styled-components)。
- `server`：参阅[自定义 Web Server](https://modernjs.dev/zh/guides/advanced-features/web-server)，补全业务中间件和 Hono 处理逻辑。
- `tailwindcss`：按现有项目选择 Tailwind v3 或 v4。参阅 [Tailwind CSS 指南](https://modernjs.dev/zh/guides/basic-features/css/tailwindcss)中对应的 Rsbuild 指南，完成 PostCSS 和入口 CSS 接入。不要安装旧的 `@modern-js/plugin-tailwindcss`。

## microFrontend

按 `enable.mjs microFrontend` 的报告确定主应用、子应用和路由分发，再选择运行时方案。报告引用的仓库文档片段：[微前端](https://github.com/web-infra-dev/modern.js/blob/v3.8.2/packages/document/docs/zh/components/micro-frontend.mdx)、[主应用配置](https://github.com/web-infra-dev/modern.js/blob/v3.8.2/packages/document/docs/zh/components/micro-master-manifest-config.mdx)、[子应用配置](https://github.com/web-infra-dev/modern.js/blob/v3.8.2/packages/document/docs/zh/components/micro-runtime-config.mdx)。
