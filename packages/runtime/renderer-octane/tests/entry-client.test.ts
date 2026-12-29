import type { RendererIdentity } from '@modern-js/renderer-core/identity';
import { expect, test } from '@rstest/core';
import { startNativeClient } from '../src/entry-client';

const identity: RendererIdentity = {
  renderer: 'octane',
  appId: 'entry-disposal',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'entry-disposal-build',
};

test('HMR disposal during the initial load cancels its pending route matches', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  const { promise: started, resolve: loading } = Promise.withResolvers<void>();
  let loaderSignal: AbortSignal | undefined;
  let dispose: (() => void) | undefined;
  try {
    startNativeClient({
      identity,
      nativeHydrationBuildId: 'entry-disposal-client',
      hot: { dispose: (callback: () => void) => (dispose = callback) },
      load: () =>
        Promise.resolve({
          basePath: '/',
          routeIR: [
            {
              id: 'home',
              index: true,
              modules: { data: '/home.data.ts' },
              children: [],
            },
          ],
          routeModules: { home: { component: { default: () => null } } },
          dataModules: {
            home: {
              // A loader that never settles on its own.
              loader: ({ request }: { request: Request }) => {
                loaderSignal = request.signal;
                loading();
                return new Promise(() => {});
              },
            },
          },
        }),
    });
    await started;
    expect(loaderSignal?.aborted).toBe(false);
    dispose!();
    expect(loaderSignal?.aborted).toBe(true);
  } finally {
    root.remove();
  }
});
