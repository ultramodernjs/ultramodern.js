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
          process.stdout.write('tools.rspack\n');
        },
        bundlerChain: () => {
          process.stdout.write('tools.bundlerChain\n');
        },
      },
    }));
    api.modifyBundlerChain((_chain, _utils) => {
      process.stdout.write('modifyBundlerChain\n');
    });
    api.modifyRsbuildConfig((_config, _utils) => {
      process.stdout.write('modifyRsbuildConfig\n');
    });
    api.modifyRspackConfig((_config, _utils) => {
      process.stdout.write('modifyRspackConfig\n');
    });
  },
});
export default defineConfig({
  plugins: [appTools(), MyPlugin()],
  performance: {
    buildCache: false,
  },
});
