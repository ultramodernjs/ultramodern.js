import type { RsbuildPlugin } from '@rsbuild/core';

/**
 * Modern.js defaults for `output.sourceMap.js`. Rsbuild builds the `devtool`
 * value from `output.sourceMap`, separately for JS and built-in CSS.
 */
export const pluginDevtool = (): RsbuildPlugin => ({
  name: 'builder:devtool',

  setup(api) {
    api.modifyEnvironmentConfig(config => {
      const { sourceMap, target } = config.output;
      // A boolean applies to both JS and CSS.
      if (typeof sourceMap === 'boolean' || sourceMap.js !== undefined) {
        return config;
      }

      // Hide the source map URL in production to avoid a Chrome warning. The
      // server bundle keeps it for readable stack traces.
      const prodDevtool =
        target === 'node' ? 'source-map' : 'hidden-source-map';
      return {
        ...config,
        output: {
          ...config.output,
          sourceMap: {
            ...sourceMap,
            js:
              config.mode === 'production'
                ? prodDevtool
                : 'cheap-module-source-map',
          },
        },
      };
    });
  },
});
