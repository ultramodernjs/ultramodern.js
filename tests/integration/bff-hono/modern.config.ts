import { bffPlugin } from '@modern-js/plugin-bff';
import { applyBaseConfig } from '../../utils/applyBaseConfig';

export default applyBaseConfig({
  dev: {
    mockDir: './mocks',
  },
  server: {
    ssr: {
      mode: 'stream',
    },
    // tsconfig.server.json is picked up by convention.
  },
  bff: {
    prefix: '/bff-api',
    runtimeFramework: 'hono',
  },
  plugins: [bffPlugin()],
  security: {
    sri: {
      enabled: process.env.NODE_ENV === 'production',
      hashFuncNames: ['sha256'],
    },
  },
});
