import type { AppTools, AppUserConfig, CliPlugin } from '@modern-js/app-tools';
import { applyBaseConfig } from '../../utils/applyBaseConfig';

type SetupMiddlewares = NonNullable<AppUserConfig['dev']>['setupMiddlewares'];

const plugin = (): CliPlugin<AppTools> => ({
  name: 'test',

  setup(api) {
    api.config(() => ({
      dev: {
        setupMiddlewares: [
          middlewares => {
            middlewares.push((_req, res, next) => {
              res.setHeader('x-plugin', 'test-plugin');
              next();
            });
          },
        ] satisfies SetupMiddlewares,
      },
    }));
  },
});

const allowedOrigin = process.env['MODERN_TEST_ALLOWED_ORIGIN'];
const mockDir = process.env['MODERN_TEST_MOCK_DIR'];
const corsOptions = {
  origin: [
    'http://example.com',
    allowedOrigin === undefined || allowedOrigin === ''
      ? 'http://localhost:3000'
      : allowedOrigin,
  ],
};
const testDeepLinks = process.env['MODERN_TEST_DEEP_LINKS'] === '1';

export default applyBaseConfig({
  plugins: [plugin()],
  html: { title: 'Dev server test application' },
  // A root entry would also serve /a and /b without historyApiFallback.
  server: testDeepLinks ? { routes: { index: '/entry' } } : {},
  dev: {
    ...(mockDir !== undefined && mockDir !== '' && { mockDir }),
    server: {
      cors: corsOptions,
      headers:
        process.env['MODERN_TEST_NO_HEADERS'] === '1'
          ? undefined
          : { 'X-Server-Header': 'test-server-header' },
      historyApiFallback: testDeepLinks
        ? { index: '/html/index/index.html' }
        : true,
    },
    setupMiddlewares: [
      middlewares => {
        middlewares.push((req, res, next) => {
          res.setHeader('x-config', 'test-config');
          if (req.method === 'POST' && req.url === '/api/cors') {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ result: 'ok' }));
            return;
          }
          next();
        });

        middlewares.push((_req, res, next) => {
          res.setHeader('x-push-middleware', 'test-middleware');
          return next();
        });

        middlewares.unshift((req, res, next) => {
          res.setHeader('x-unshift-middleware', 'test-middleware');
          if (req.url === '/middleware-stop') {
            res.end('handled before app');
            return;
          }
          return next();
        });
      },
    ],
  },
});
