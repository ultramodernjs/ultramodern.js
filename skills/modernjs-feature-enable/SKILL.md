---
name: modernjs-feature-enable
description: 在已有的 Modern.js v3 应用里启用 BFF、SSG、styled-components、Tailwind CSS 或自定义 Web Server。用于查询当前启用状态，或代替已移除的 modern new 启用可选功能。
---

# 启用 Modern.js 功能

UltraModern 工作区不使用以下脚本，改用[原生工作流](https://github.com/ultramodernjs/ultramodern.js/blob/main-ultramodern/docs/ultramodern-native-workflows.md)。不要引导用户运行[已移除的 `modern new`](https://modernjs.dev/zh/guides/upgrade/other)。

从技能目录运行脚本，`<projectDir>` 使用应用的绝对路径。

1. 运行 `node scripts/scan.mjs <projectDir>`。以 `.agents/runs/modernjs-feature-enable/context.json` 为准，查看功能参数、自动化级别和当前状态。若扫描未确认是 v3，不运行启用脚本。
2. 用户只问原因、可用功能或当前状态时，到扫描为止。扫描只写报告，不改应用。只有用户明确要求启用某项功能且项目目录明确时，才直接运行 `node scripts/enable.mjs <feature> <projectDir> --install`，无需再次确认。如果 lockfile 有未提交改动、离线或包管理器不明确，省略 `--install`，根据项目实际使用的包管理器给出手动安装命令。工作区以其包管理器管理该依赖的目录为准。
3. 查看应用下 `.agents/runs/modernjs-feature-enable/report.json` 的 `changed`、`manual` 和 `install`。如有安装失败，报告失败并给出手动命令，不自动重试或回滚。安装完成后，用项目的 `modern dev` 或 `modern build` 验证。对 scaffold 项，区分已生成的骨架与待完成的接入；不要报告为完整启用。

明确要求 Tailwind v4 时，按 [手动接入指南](references/other-features.md)操作，不运行默认生成 v3 的脚本。

手动处理时，以报告和 `context.json` 中的 `doc` 为起点。保留用户文件、其他配置和插件的顺序。不能可靠定位配置或解析文件时，给出人工步骤，不猜测改写。需手动添加的 `@modern-js/*` 官方包与 `@modern-js/app-tools` 保持同版本。

微前端需要先确定架构，不按插件启用。`node scripts/enable.mjs microFrontend <projectDir>` 只生成 [架构清单](references/other-features.md#microfrontend)，不改应用。
