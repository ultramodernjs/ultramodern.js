import type { ModifyRspackConfigFn, Rspack } from '@rsbuild/core';
import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  builderPlugins: [
    {
      name: 'test:chunk-loading-global',
      setup(api) {
        const setChunkGlobal: ModifyRspackConfigFn = (config, { target }) => {
          if (target !== 'web') {
            return;
          }

          config.plugins ??= [];
          config.plugins.push({
            apply(compiler: Rspack.Compiler) {
              compiler.options.output.chunkLoadingGlobal =
                'modernJsLoadableChunks';
            },
          });
        };
        api.modifyRspackConfig(setChunkGlobal);
      },
    },
  ],
  server: {
    ssr: {
      mode: 'string',
    },
  },
});
