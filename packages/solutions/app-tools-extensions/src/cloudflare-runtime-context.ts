import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Rspack } from '@rsbuild/core';

const runtime = '@modern-js/runtime';
const contextRequest = `${runtime}/context`;

function resolveOwner(directory: string) {
  const require = createRequire(path.join(directory, 'package.json'));
  const manifestPath = require.resolve(`${runtime}/package.json`);
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('name' in manifest) ||
    typeof manifest.name !== 'string' ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string' ||
    (manifest.name !== runtime &&
      !(
        'ultramodern' in manifest &&
        typeof manifest.ultramodern === 'object' &&
        manifest.ultramodern !== null &&
        'sourceName' in manifest.ultramodern &&
        manifest.ultramodern.sourceName === runtime
      ))
  ) {
    throw new Error(`Not an installed ${runtime} publication: ${manifestPath}`);
  }
  return {
    name: manifest.name,
    version: manifest.version,
    context: require.resolve(contextRequest),
  };
}

export function createWorkerRuntimeContextResolver(appDirectory: string) {
  let application: ReturnType<typeof resolveOwner> | undefined;
  const issuers = new Set<string>();
  return (data: { request: string; context: string }) => {
    if (data.request !== contextRequest) return;
    application ??= resolveOwner(appDirectory);
    if (!issuers.has(data.context)) {
      const issuer = resolveOwner(data.context);
      if (
        issuer.name !== application.name ||
        issuer.version !== application.version
      ) {
        throw new Error(
          `Cloudflare Worker ${contextRequest} resolves to ${issuer.name}@${issuer.version} from ${data.context}; expected ${application.name}@${application.version}`,
        );
      }
      issuers.add(data.context);
    }
    data.request = application.context;
  };
}

// Worker removes the federation plugin that normally shares the runtime
// contexts. Pin the context entry before bundling, not the runtime's other
// exports: pnpm can resolve the same publication to distinct peer variants.
export class CloudflareRuntimeContextPlugin {
  constructor(private readonly appDirectory: string) {}

  apply(compiler: Rspack.Compiler) {
    const name = 'CloudflareRuntimeContextPlugin';
    compiler.hooks.normalModuleFactory.tap(name, factory => {
      factory.hooks.beforeResolve.tap(
        name,
        createWorkerRuntimeContextResolver(this.appDirectory),
      );
    });
  }
}
