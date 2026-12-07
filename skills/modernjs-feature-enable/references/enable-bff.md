# 手动启用 BFF

普通 Modern.js v3 应用参阅[函数式 BFF 指南](https://modernjs.dev/zh/guides/advanced-features/bff/function)，其中包含插件配置、`@api` 别名和前端调用示例。需要更改接口前缀时，参阅 [`bff.prefix`](https://modernjs.dev/zh/configure/app/bff/prefix)。

离线手动接入：

1. 添加与 `@modern-js/app-tools` 同版本的 `@modern-js/plugin-bff` 依赖。
2. 从 `@modern-js/plugin-bff` 导入 `bffPlugin`，将 `bffPlugin()` 加入现有 `plugins`。
3. 将 `@api/*` → `./api/lambda/*` 合并到 `compilerOptions.paths`，将 `api` 加入 `include`。
4. 在 `api/lambda/hello.ts` 导出 `get` 处理器；页面通过 `import { get as hello } from '@api/hello'` 调用。
