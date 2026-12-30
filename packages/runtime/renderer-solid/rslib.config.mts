import { pluginSolid } from '@rsbuild/plugin-solid';
import { defineConfig } from '@rslib/core';
import { getDtsCompilerOptions } from '../../../scripts/tsrs-dts/rslib-options.mjs';

const solid = (generate: 'dom' | 'ssr') =>
  pluginSolid({ dev: false, solid: { generate, hydratable: true } });

const source = {
  entry: { index: ['./src/**/*.{ts,tsx}'] },
};

const attribution = [
  { from: './src/router-binding/LICENSE', to: './router-binding/' },
  {
    from: './src/router-binding/PROVENANCE.json',
    to: './router-binding/PROVENANCE.json',
  },
];

// Runtime imports stay external so client and server resolve the same native
// Solid instance as the application's renderer-specific compilation.
export default defineConfig({
  performance: { buildCache: false },
  lib: [
    {
      id: 'esm-node',
      format: 'esm',
      syntax: 'es2022',
      bundle: false,
      outBase: './src',
      autoExtension: true,
      source,
      plugins: [solid('ssr')],
      output: {
        target: 'node',
        distPath: { root: './dist/esm-node' },
        copy: attribution,
      },
      dts: {
        abortOnError: true,
        bundle: false,
        distPath: './dist/types',
        ...getDtsCompilerOptions(),
      },
    },
    {
      id: 'esm-web',
      format: 'esm',
      syntax: 'es2022',
      bundle: false,
      outBase: './src',
      autoExtension: true,
      source: {
        entry: {
          index: [
            './src/**/*.{ts,tsx}',
            '!./src/server.ts',
            '!./src/entry-server.tsx',
            '!./src/native-promise-serialization.ts',
            '!./src/plugin/**',
          ],
        },
      },
      plugins: [solid('dom')],
      output: {
        target: 'web',
        distPath: { root: './dist/esm' },
        copy: attribution,
      },
      dts: false,
    },
  ],
});
