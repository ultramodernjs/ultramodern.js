import { createServerBase, logPlugin } from '../../src';
import { initMonitorsPlugin } from '../../src/plugins/monitors';
import type { Context, Next, ServerEnv, ServerPlugin } from '../../src/types';
import { getDefaultAppContext, getDefaultConfig } from '../helpers';

const createLoggedServer = () => {
  const debug = rstest.fn();
  const monitorsPlugin: ServerPlugin = {
    name: 'test-monitors',
    setup(api) {
      api.onPrepare(() => {
        api.getServerContext().middlewares.push({
          name: 'test-monitors',
          handler: (c: Context<ServerEnv>, next: Next) => {
            c.get('monitors').push(event => {
              if (event.type === 'log' && event.payload.level === 'debug') {
                debug(event.payload.message);
              }
            });
            return next();
          },
        });
      });
    },
  };
  const server = createServerBase({
    config: getDefaultConfig(),
    pwd: '',
    appContext: getDefaultAppContext(),
  });
  server.addPlugins([initMonitorsPlugin(), monitorsPlugin, logPlugin()]);
  return { server, debug };
};

const outgoingLine = (debug: ReturnType<typeof rstest.fn>) =>
  debug.mock.calls
    .map(([line]) => String(line))
    .find(line => line.includes('-->'));

describe('request log plugin', () => {
  it('logs the handler status while the Node response is still unsent', async () => {
    const { server, debug } = createLoggedServer();
    await server.init();
    server.all('*', c => c.text('missing', 404));
    // A Node adapter writes the Response after the chain, so the raw
    // response still reports its default status here.
    const res = { statusCode: 200, headersSent: false };
    const response = await server.request(
      '/does-not-exist',
      {},
      { node: { req: {}, res } },
    );

    expect(response.status).toBe(404);
    expect(outgoingLine(debug)).toContain('GET /does-not-exist');
    expect(outgoingLine(debug)).toContain('404');
  });

  it('logs the Node status when a Node handler already sent the response', async () => {
    const { server, debug } = createLoggedServer();
    await server.init();
    server.all('*', c => c.text('ok'));
    const res = { statusCode: 302, headersSent: true };
    await server.request('/legacy', {}, { node: { req: {}, res } });

    expect(outgoingLine(debug)).toContain('302');
  });
});
