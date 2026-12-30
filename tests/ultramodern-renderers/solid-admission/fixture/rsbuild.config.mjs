import { defineConfig } from '@rsbuild/core';
import { pluginSolid } from '@rsbuild/plugin-solid';

export default defineConfig({
  plugins: [pluginSolid({ ssr: true })],
  server: { port: 4193, strictPort: true },
  source: { entry: { index: './src/client.tsx', lazy: './src/Lazy.tsx' } },
  html: {
    scriptLoading: 'module',
    templateContent:
      '<!doctype html><html><body><div id="root"></div></body></html>',
  },
  environments: {
    client: {
      output: { target: 'web', distPath: { root: 'dist/client' } },
      tools: {
        rspack: {
          output: {
            module: true,
            chunkFormat: 'module',
            chunkLoading: 'import',
            iife: false,
            scriptType: 'module',
            library: { type: 'module' },
          },
          optimization: { runtimeChunk: { name: 'runtime' } },
        },
      },
    },
    server: {
      source: { entry: { index: './src/server.tsx' } },
      output: {
        target: 'node',
        distPath: { root: 'dist/server' },
        module: true,
      },
      tools: { rspack: { externals: [] } },
    },
  },
});
