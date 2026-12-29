import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import initializePlugin from '../../src/plugins/initialize';

// Keep the real `isLazyCompilationSafeByDefault`, but stub `createDefaultConfig`
// so the test focuses on the lazyCompilation injection rather than the full
// default config (which needs a heavy appContext).
rstest.mock('../../src/config', () => {
  const actual =
    rstest.requireActual<typeof import('../../src/config')>('../../src/config');
  return {
    ...actual,
    createDefaultConfig: () => ({ dev: {} }),
  };
});

type Hookable = {
  configCb?: () => any;
  modifyCb?: (resolved: any) => Promise<any> | any;
  updatedContext?: Record<string, unknown>;
};

function setupPlugin(
  userConfig: any,
  appContext: Record<string, unknown> = { appDirectory: '/tmp/app' },
): Hookable {
  const captured: Hookable = {};
  const api: any = {
    getAppContext: () => appContext,
    getConfig: () => userConfig,
    updateAppContext: (context: Record<string, unknown>) => {
      captured.updatedContext = context;
    },
    config: (cb: any) => {
      captured.configCb = cb;
    },
    modifyResolvedConfig: (cb: any) => {
      captured.modifyCb = cb;
    },
  };
  const plugin = initializePlugin();
  if (plugin.setup === undefined) throw new Error('Missing initialize setup');
  plugin.setup(api);
  return captured;
}

describe('initialize plugin: default lazyCompilation', () => {
  it('injects { imports: true, entries: false } for CSR when user has not set it', () => {
    const { configCb } = setupPlugin({});
    expect(configCb!().dev.lazyCompilation).toEqual({
      imports: true,
      entries: false,
      test: expect.any(Function),
    });
  });

  it('keeps the generated async-entry module eager', () => {
    const internalDirectory = path.resolve('/tmp/app/node_modules/.modern-js');
    const { configCb } = setupPlugin(
      {},
      { appDirectory: path.resolve('/tmp/app'), internalDirectory },
    );
    const { test } = configCb!().dev.lazyCompilation;
    expect(
      test({ resource: path.join(internalDirectory, 'main', 'index.jsx') }),
    ).toBe(false);
    expect(
      test({ resource: path.resolve('/tmp/app/src/components/Heavy.tsx') }),
    ).toBe(true);
  });

  it('does not override an explicit user `false`', () => {
    const { configCb } = setupPlugin({ dev: { lazyCompilation: false } });
    // api.config() is low priority; we simply must not inject our default.
    expect(configCb!().dev.lazyCompilation).toBeUndefined();
  });

  it('does not override an explicit user object', () => {
    const { configCb } = setupPlugin({
      dev: { lazyCompilation: { imports: false } },
    });
    expect(configCb!().dev.lazyCompilation).toBeUndefined();
  });

  it('injects for stream SSR (ssr: true)', () => {
    const { configCb } = setupPlugin({ server: { ssr: true } });
    expect(configCb!().dev.lazyCompilation).toEqual({
      imports: true,
      entries: false,
      test: expect.any(Function),
    });
  });

  it('does not inject for string SSR', () => {
    const { configCb } = setupPlugin({
      server: { ssr: { mode: 'string' } },
    });
    expect(configCb!().dev.lazyCompilation).toBeUndefined();
  });

  it('does not inject for RSC', () => {
    const { configCb } = setupPlugin({ server: { rsc: true } });
    expect(configCb!().dev.lazyCompilation).toBeUndefined();
  });
});

describe('initialize plugin: programmatic dev port', () => {
  it('does not select another port from appContext.command alone', async () => {
    const occupiedServer = createServer();
    const listening = once(occupiedServer, 'listening');
    occupiedServer.listen(0, '0.0.0.0');
    await listening;
    try {
      const address = occupiedServer.address();
      assert(address !== null && typeof address !== 'string');
      const occupiedPort = address.port;
      using _env = rstest
        .stubEnv('MODERN_ARGV', 'node rstest test')
        .stubEnv('NODE_ENV', 'development');
      const captured = setupPlugin(
        {},
        { appDirectory: '/tmp/app', command: 'dev' },
      );
      await captured.modifyCb?.({
        dev: {},
        output: {},
        server: { port: occupiedPort },
        source: {},
      });

      expect(captured.updatedContext?.['port']).toBe(occupiedPort);
    } finally {
      await occupiedServer[Symbol.asyncDispose]();
    }
  });
});
