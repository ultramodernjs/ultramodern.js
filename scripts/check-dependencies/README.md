# 依赖检查

这是仓库内部使用的私有工具包。现有清单规则与新增源码检查独立运行，不会自动修改依赖声明。

## 命令

在仓库根目录运行：

```sh
pnpm check-dependencies
pnpm lint:package-json
pnpm check-source-dependencies
pnpm check-source-dependencies --staged
pnpm check-source-dependencies --json
```

- `check-dependencies` 校验渲染器 Router Core 的归档来源，再根据 `pnpm-workspace.yaml` 检查 `examples/` 下的工作区项目（含嵌套示例）。示例必须设置 `private: true`，包名匹配 `@examples/*`。本地 `@modern-js/` 包在 dependencies、devDependencies、optionalDependencies 中必须使用 `workspace:*`，不使用 npm `latest`。不要求 Changesets 忽略私有示例。
- `dependency-cruiser` 仅在这个私有工具包里使用 `typescript`（`npm:@typescript/typescript6`）的解析 API；类型检查和构建仍使用原生工具。源码检查不需要先构建框架。
- 应用拥有的插件通过应用目录的 `package.json` 或应用配置文件解析。`app-requires.mjs` 校验原生组合钩子中的 `createRequire` 绑定；同一请求也被框架直接导入时仍检查声明。
- 清单检查保留原有 exports、workspace 协议及清单依赖环规则。
- 源码检查覆盖 pnpm workspace 中 `packages/**/src` 下的 JS、TS 和声明文件。测试、fixtures、templates、compiled、dist 不纳入本轮门禁，其他目录中的测试和脚本也不在扫描范围内。
- dependencies、devDependencies、peerDependencies、optionalDependencies 和包自身引用均视为已声明。类型引用可以由已声明的 `@types` 包提供。
- 根目录声明不能代替消费包的声明。配置好的本包路径别名不需要 npm 声明，跨包别名和跨包相对引用检查目标包关系。
- 未安装的外部包仍然检查声明。无法确定目标的本地路径或别名单独警告，不建议自动安装。

## 提交与持续集成

使用 `pnpm check-source-dependencies --staged` 显式检查暂存区。`lint-staged` 中的清单检查不能替代源码检查。

暂存区模式创建一个隔离的 Git index 快照，检查受影响包的完整源码。未暂存源码、清单和配置不能使检查通过。配置或根清单变化会扩大范围，删除和重命名同样触发。已安装外部依赖只读复用，workspace 链接指向暂存区快照。结束后删除工具自己创建的临时快照，不修改用户工作区或 Git index。

源码检查退出码：0 表示没有声明错误，1 表示发现未声明依赖，2 表示配置、Git 或解析执行失败。JSON 输出包含范围、耗时和诊断，不包含自动修复或依赖归属建议。
