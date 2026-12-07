# 手动启用和配置 SSG

参阅 [SSG 指南](https://modernjs.dev/zh/guides/basic-features/render/ssg)，其中包含启用步骤、动态路由和数据获取示例。按路由或入口细化时，参阅 [`output.ssg`](https://modernjs.dev/zh/configure/app/output/ssg) 和 [`output.ssgByEntries`](https://modernjs.dev/zh/configure/app/output/ssgByEntries)。

离线手动接入：添加与 `@modern-js/app-tools` 同版本的 `@modern-js/plugin-ssg` 依赖，从该包导入 `ssgPlugin`，将 `ssgPlugin()` 加入现有 `plugins`，然后将 `ssg: true` 合并到 `output`，保留其余字段。
