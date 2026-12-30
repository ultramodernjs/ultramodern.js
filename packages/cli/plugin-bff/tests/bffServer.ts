import path from 'node:path';
import {
  compatPlugin,
  createServerBase,
  type ServerBase,
} from '@modern-js/server-core';
import bffPlugin from '../src/server';

export const functionFixture = path.join(__dirname, 'fixtures/function');

export async function createBffServer(
  prefix = '/api',
  framework: 'hono' = 'hono',
): Promise<ServerBase> {
  const server = createServerBase({
    pwd: functionFixture,
    config: {
      html: {},
      output: {},
      source: {},
      tools: {},
      server: {},
      bff: { prefix },
      dev: {},
      security: {},
    },
    appContext: { bffRuntimeFramework: framework },
  });
  server.addPlugins([
    compatPlugin(),
    {
      name: 'test-render',
      setup(api) {
        api.onPrepare(() => {
          api.getServerContext().middlewares.push({
            name: 'render',
            path: '*',
            method: 'all',
            order: 'post',
            handler: async () => new Response('render'),
          });
        });
      },
    },
    bffPlugin(),
  ]);
  return server.init();
}
