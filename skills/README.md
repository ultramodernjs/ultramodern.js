# Modern.js 用户技能

[`modernjs-feature-enable`](modernjs-feature-enable/SKILL.md) 为已有 Modern.js v3 应用启用 BFF、SSG、styled-components、Tailwind CSS 或自定义 Web Server。

[`modernjs-resource-stages`](modernjs-resource-stages/SKILL.md) 分析按阶段加载的命中率和提前量，调整 `stagedImport` 声明。

```bash
npx skills add web-infra-dev/modern.js --list
npx skills add web-infra-dev/modern.js --skill modernjs-feature-enable
```

可在仓库名后加 `#<tag>` 固定版本，用 `--agent` 指定 Claude Code、Codex 或 Cursor。安装此分支的版本时，使用 `ultramodernjs/ultramodern.js#main-ultramodern`。

框架贡献者参阅[维护者依赖审计](../scripts/skills/dependency-audit/SKILL.md)。
