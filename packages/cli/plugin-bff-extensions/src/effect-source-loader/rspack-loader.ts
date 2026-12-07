import { realpathSync } from 'node:fs';
import type { Rspack } from '@rsbuild/core';
import {
  bundleEffectWorkerRuntimeSource,
  generateEffectWorkerRuntimeWrapper,
  resolveEffectEntryFile,
} from './index';

export interface EffectBffLoaderOptions {
  prefix: string;
  appDir: string;
  apiDir: string;
  effectEntry: string;
  requestId?: string;
}

export default async function loader(
  this: Rspack.LoaderContext<EffectBffLoaderOptions>,
  source: string,
) {
  this.cacheable();
  delete require.cache[this.resourcePath];
  const callback = this.async();
  try {
    const options = this.getOptions();
    const entry = resolveEffectEntryFile(options);
    if (!entry || realpathSync(entry) !== realpathSync(this.resourcePath))
      throw new Error(
        `Unexpected Effect BFF loader resource: ${this.resourcePath}`,
      );
    const query = new URLSearchParams(this.resourceQuery);
    if (query.has('modern-bff-runtime-source')) {
      const { transformSync } = await import(
        /* webpackIgnore: true */ '@swc-next/core'
      );
      const { code, diagnostics } = transformSync(source, {
        filename: this.resourcePath,
        sourceMap: false,
        parser: {
          lang: /\.[jt]sx$/.test(this.resourcePath) ? 'tsx' : 'ts',
          sourceType: 'module',
        },
        transformer: {
          target: 'es2024',
          module: 'preserve',
          jsx: { runtime: 'classic' },
        },
      });
      const errors = diagnostics.filter(({ severity }) => severity === 'error');
      if (errors.length > 0) {
        throw new Error(
          `${this.resourcePath}: ${errors.map(({ message }) => message).join('\n')}`,
        );
      }
      callback(
        undefined,
        await bundleEffectWorkerRuntimeSource(code, this.resourcePath, this),
      );
    } else if (query.has('modern-bff-runtime')) {
      callback(
        undefined,
        await generateEffectWorkerRuntimeWrapper(
          this,
          options,
          this.resourcePath,
        ),
      );
    } else {
      throw new Error(
        'Effect BFF entries are server-only. Import the shared HttpApi contract and use HttpApiClient.make (or makeEffectHttpApiClient) for a fully inferred client.',
      );
    }
  } catch (error) {
    callback(error instanceof Error ? error : new Error(String(error)));
  }
}
