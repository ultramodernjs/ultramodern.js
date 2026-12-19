<p align="center">
  <a href="https://modernjs.dev" target="blank"><img src="https://lf3-static.bytednsdoc.com/obj/eden-cn/ylaelkeh7nuhfnuhf/modernjs-cover.png" width="300" alt="Modern.js Logo" /></a>
</p>

<h1 align="center">Modern.js</h1>

<p align="center">
  A Progressive React Framework for modern web development.
</p>

## @modern-js/tsconfig

Shared TypeScript presets for Modern.js projects.

| Preset   | Import path                  | Purpose                                                                                                                                                                                                                                                                        |
| -------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `base`   | `@modern-js/tsconfig/base`   | Main project config: `module: ESNext`, `moduleResolution: bundler`, `jsx: react-jsx`, `target: ES2022`, `strict`. Used by the editor, Rspack and type-checking.                                                                                                                |
| `server` | `@modern-js/tsconfig/server` | Reference preset with the four server-side emit overrides: `module: NodeNext`, `moduleResolution: NodeNext`, `noEmit: false`, `declaration: false`. For tools that support `extends` arrays (tsc >= 5.0); the recommended `tsconfig.server.json` inlines the same four fields. |

Keep `@modern-js/tsconfig` and `@modern-js/app-tools` on the same version: the framework needs to know how to compile `api/`, `server/` and `shared/` from a bundler-mode `tsconfig.json`.

## Two-file layout

A project keeps one main `tsconfig.json` and, when it has server-side code, a `tsconfig.server.json` that only changes module options.

`tsconfig.json` (editor, Rspack aliases, type-check):

```json
{
  "extends": "@modern-js/tsconfig/base",
  "compilerOptions": {
    "noEmit": true,
    "isolatedModules": true,
    "moduleDetection": "force",
    "noEmitOnError": true,
    "types": ["node"],
    "paths": {
      "@/*": ["./src/*"],
      "@shared/*": ["./shared/*"]
    }
  },
  "include": ["src", "shared", "config", "modern.config.ts"]
}
```

When the project has a BFF (`api/`) or a custom server (`server/`), add `"@api/*": ["./api/lambda/*"]` to `paths` and `api` / `server` to `include`.

`tsconfig.server.json` (used by Modern.js to compile and type-check `api/`, `server/` and `shared/`, and to run them at dev time):

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "noEmit": false,
    "declaration": false
  },
  "include": ["api", "server", "shared"]
}
```

The four `compilerOptions` are exactly what `@modern-js/tsconfig/server` carries. Generated MCP applications use this layout.

Rules:

- `paths` stays in `tsconfig.json`. TypeScript replaces `paths` wholesale across `extends`, so never declare `paths` in `tsconfig.server.json`.
- Modern.js picks the server config in this order: `server.tsconfigPath` → `<appDir>/tsconfig.server.json` (when it extends `tsconfig.json` with `module: NodeNext` or `Node16`) → `<appDir>/tsconfig.json`.
- UltraModern.js uses the official Rust `tsrs` compiler for server builds. The presets configure TypeScript; they do not select a compiler or install runtime hooks.

## Getting Started

Please follow [Quick Start](https://modernjs.dev/en/guides/get-started/quick-start) to get started with Modern.js.

## Documentation

- [English Documentation](https://modernjs.dev/en/)
- [中文文档](https://modernjs.dev)

## Contributing

Please read the [Contributing Guide](https://github.com/web-infra-dev/modern.js/blob/main/CONTRIBUTING.md).

## License

Modern.js is [MIT licensed](https://github.com/web-infra-dev/modern.js/blob/main/LICENSE).
