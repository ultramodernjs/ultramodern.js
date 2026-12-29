import { createBackendFederationRuntime } from '../src/backend-federation/runtime';

function runtimeFor(container: object, observed: unknown[]) {
  return createBackendFederationRuntime({
    hostName: 'containerIdentityHost',
    remote: {
      entry: 'data:text/javascript,container',
      name: 'identityBackend',
      type: 'commonjs-module',
    },
    entryPolicy: { evaluateCommonJs: () => container },
    plugins: [
      {
        name: 'observe-backend-expose',
        afterGetExpose({ remoteEntryExports, moduleFactory, error }) {
          observed.push(remoteEntryExports, moduleFactory, error);
        },
      },
    ],
  });
}

test('expose hooks receive the original remote and its resolved factory before execution', () => {
  const observed: unknown[] = [];
  const factory = rstest.fn(() => 'loaded');
  const container = { init() {}, get: () => Promise.resolve(factory) };
  const runtime = runtimeFor(container, observed);
  return runtime
    .loadRemote<() => string>('identityBackend/feature', {
      from: 'runtime',
      loadFactory: false,
    })
    .then(execute => {
      expect(observed[0]).toBe(container);
      expect(observed[1]).toBe(factory);
      expect(observed[2]).toBeUndefined();
      expect(factory).not.toHaveBeenCalled();
      expect(execute?.()).toBe('loaded');
      expect(factory).toHaveBeenCalledTimes(1);
    });
});

test('a rejected asynchronous get fails at lookup even when execution is deferred', () => {
  const observed: unknown[] = [];
  const failure = new Error('backend lookup failed');
  const container = { init() {}, get: () => Promise.reject(failure) };
  const runtime = runtimeFor(container, observed);
  return expect(
    runtime.loadRemote('identityBackend/feature', {
      from: 'runtime',
      loadFactory: false,
    }),
  )
    .rejects.toThrow('backend lookup failed')
    .then(() => {
      expect(observed[0]).toBe(container);
      expect(observed[1]).toBeUndefined();
      expect(observed[2]).toBe(failure);
    });
});
