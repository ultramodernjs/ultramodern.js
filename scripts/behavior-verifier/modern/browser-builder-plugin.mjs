import { fileURLToPath } from 'node:url';
import { realPath } from '../core/mutation-runtime.mjs';

export default {
  name: 'layer3-browser-mutator',
  /**
   * @param {{modifyRspackConfig(hook: {order: 'post', handler(config: import('@rspack/core').RspackOptions, utils?: {target?: string}): void}): void}} api
   */
  setup(api) {
    const { LAYER3_MUTATION_SPEC } = process.env;
    /** @type {{filePath?: string, targetRuntime?: string}} */
    const spec = JSON.parse(String(LAYER3_MUTATION_SPEC));
    const target = spec.filePath && realPath(spec.filePath);
    api.modifyRspackConfig({
      order: 'post',
      handler(config, utils) {
        if (
          spec.targetRuntime === 'node' &&
          utils?.target !== 'node' &&
          ![config.target]
            .flat()
            .some(t => typeof t === 'string' && /^(?:async-)?node\b/.test(t))
        )
          return;
        config.cache = false;
        config.module ??= {};
        config.module.rules ??= [];
        config.output ??= {};
        if (typeof target === 'string' && target !== '') {
          config.module.rules.unshift({
            enforce: 'pre',
            test: resource =>
              Boolean(resource) && realPath(resource) === target,
            loader: fileURLToPath(
              new URL('./browser-mutator-loader.cjs', import.meta.url),
            ),
          });
        } else {
          // Full column mappings to the physical module compiled by the loader.
          config.devtool = 'source-map';
          config.output.devtoolModuleFilenameTemplate = info =>
            info.absoluteResourcePath;
        }
      },
    });
  },
};
