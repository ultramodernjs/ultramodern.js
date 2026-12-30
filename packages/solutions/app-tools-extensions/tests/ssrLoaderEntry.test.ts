import { Effect } from 'effect';
import { applySSRLoaderEntry } from '../../app-tools/src/builder/shared/builderPlugins/adapterSSR';

const collectLoaderEntries = (isServer: boolean, isServiceWorker: boolean) =>
  Effect.gen(function* () {
    const entries: Record<string, string[]> = {};
    const chain = {
      entry: (name: string) => ({
        add: (request: string) => {
          (entries[name] ??= []).push(request);
        },
      }),
    };
    yield* Effect.promise(() =>
      applySSRLoaderEntry(
        chain as any,
        {
          appContext: {
            internalDirectory: '/app/node_modules/.modern-js',
            entrypoints: [{ entryName: 'index' }],
          },
          normalizedConfig: { server: { rsc: true } },
        } as any,
        isServer,
        isServiceWorker,
      ),
    );
    return entries;
  });

describe('applySSRLoaderEntry', () => {
  it('mirrors the RSC server loader entry in the browser client', () =>
    Effect.gen(function* () {
      expect(yield* collectLoaderEntries(false, false)).toEqual({
        'index-server-loaders': ['data:text/javascript,export%20{};'],
      });
    }).pipe(Effect.runPromise));

  it('leaves the service worker loader entry to the worker route data handler', () =>
    Effect.gen(function* () {
      expect(yield* collectLoaderEntries(false, true)).toEqual({});
    }).pipe(Effect.runPromise));
});
