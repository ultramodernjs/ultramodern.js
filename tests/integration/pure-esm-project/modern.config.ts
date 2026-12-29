import { bffPlugin } from '@modern-js/plugin-bff';
import { applyBaseConfig } from '../../utils/applyBaseConfig';

// https://modernjs.dev/docs/apis/app/config
export default applyBaseConfig({
  bff: {
    enableHandleWeb: true,
    runtimeFramework: 'hono',
  },
  server: {
    ssr: {
      mode: 'stream',
    },
  },
  output: {
    disableTsChecker: true,
    distPath: {
      root: process.env['TEST_DIST'] || 'dist',
    },
  },
  performance: {
    parallelBuild: process.env['TEST_PARALLEL_BUILD'] === 'true',
  },
  plugins: [bffPlugin()],
});
