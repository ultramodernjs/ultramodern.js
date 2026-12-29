import {
  type AppTools,
  appTools,
  type CliPlugin,
  defineConfig,
} from '@modern-js/app-tools';

const MyPlugin = (): CliPlugin<AppTools> => ({
  name: 'test',
  setup(api) {
    api.config(() => ({
      tools: {
        rspack: () => {
          console.log('tools.rspack');
        },
        bundlerChain: () => {
          console.log('tools.bundlerChain');
        },
      },
    }));
    api.modifyBundlerChain(async (_chain, _utils) => {
      console.log('modifyBundlerChain');
    });
    api.modifyRsbuildConfig(async (_config, _utils) => {
      console.log('modifyRsbuildConfig');
    });
    api.modifyRspackConfig(async (_config, _utils) => {
      console.log('modifyRspackConfig');
    });
  },
});
export default defineConfig({
  plugins: [appTools(), MyPlugin()],
  performance: {
    buildCache: false,
  },
});
