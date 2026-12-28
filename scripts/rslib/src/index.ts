import { pluginReact } from '@rsbuild/plugin-react';
import type { Dts, LibConfig, RslibConfig } from '@rslib/core';

const compilerModule = process.env['ULTRAMODERN_DTS_COMPILER_MODULE'];

/** Rslib owns checked TypeScript 7 declaration emit, rewriting, and watch. */
export const ts7DtsConfig: Exclude<Dts, boolean> = {
  abortOnError: true,
  bundle: false,
  distPath: './dist/types',
  tsgo: true,
  typescriptPath:
    compilerModule !== undefined && compilerModule !== ''
      ? compilerModule
      : require.resolve('@scripts/effect-tsrs-dts/version.cjs'),
};

export const RSLIB_CODE_ENTRY_GLOB =
  './src/**/*.{js,jsx,ts,tsx,mjs,mts,cjs,cts}';

interface WorkspaceLibrary extends LibConfig {
  id: string;
  dts: Dts;
  output: Omit<NonNullable<LibConfig['output']>, 'distPath'> & {
    distPath: { root: string };
  };
}

interface WorkspaceConfig extends RslibConfig {
  lib: WorkspaceLibrary[];
}

export const rslibConfig: WorkspaceConfig = {
  plugins: [pluginReact()],
  lib: [
    {
      id: 'esm-node',
      format: 'esm' as const,
      syntax: 'es2021' as const,
      bundle: false,
      outBase: './src',
      autoExtension: true,
      output: {
        distPath: {
          root: './dist/esm-node',
        },
        target: 'node' as const,
      },
      dts: false,
      source: {
        entry: {
          index: [RSLIB_CODE_ENTRY_GLOB],
        },
        define: {
          'process.env.MODERN_LIB_FORMAT': '"esm"',
        },
      },
      shims: {
        esm: {
          require: true,
          __dirname: true,
          __filename: true,
        },
      },
    },
    {
      id: 'esm-web',
      format: 'esm' as const,
      syntax: 'es2021' as const,
      bundle: false,
      outBase: './src',
      source: {
        entry: {
          index: [RSLIB_CODE_ENTRY_GLOB],
        },
        define: {
          'process.env.MODERN_LIB_FORMAT': '"esm"',
        },
      },
      autoExtension: true,
      output: {
        distPath: {
          root: './dist/esm',
        },
        target: 'web' as const,
      },
      dts: false,
    },
    {
      id: 'cjs-node',
      format: 'cjs' as const,
      syntax: 'es2021' as const,
      bundle: false,
      dts: ts7DtsConfig,
      outBase: './src',
      output: {
        distPath: {
          root: './dist/cjs',
        },
        target: 'node' as const,
      },
      source: {
        entry: {
          index: [RSLIB_CODE_ENTRY_GLOB],
        },
        define: {
          'process.env.MODERN_LIB_FORMAT': '"cjs"',
        },
      },
    },
  ],
};
