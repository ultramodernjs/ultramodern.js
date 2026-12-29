import { build } from 'esbuild';
import { getTemplatePath } from '../read-template';
import { createWorkerModuleLoaders } from './worker-manifest';

// Only the framework runtime belongs in this bundle. The deployment's worker
// modules stay lazy, with imports relative to the generated server/index.mjs.
export const bundleWorkerRuntime = () =>
  build({
    absWorkingDir: getTemplatePath('.'),
    entryPoints: ['cloudflare-entry.006-fetch-handler.mjs'],
    bundle: true,
    format: 'iife',
    globalName: 'modernWorkerRuntime',
    platform: 'neutral',
    target: 'es2022',
    write: false,
  }).then(({ outputFiles }) => {
    const [runtime] = outputFiles;
    if (runtime === undefined || outputFiles.length !== 1) {
      throw new Error('Expected one Cloudflare worker runtime bundle');
    }
    return runtime.text;
  });

export const renderWorkerEntry = (
  runtime: string,
  manifest: Parameters<typeof createWorkerModuleLoaders>[0],
) => {
  // Page HTML may contain replacement tokens or lone UTF-16 surrogates. Append
  // the serialized manifest literally, after bundling, without rewriting it.
  const loaders = createWorkerModuleLoaders(manifest);
  return `${runtime}\nexport const modernWorkerManifest = ${JSON.stringify(manifest, null, 2)};\nexport default modernWorkerRuntime.createWorkerRuntime(modernWorkerManifest, ${loaders}).worker;\n`;
};
