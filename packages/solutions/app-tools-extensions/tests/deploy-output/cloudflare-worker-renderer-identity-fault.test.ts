import { Effect } from 'effect';
import { bundleWorkerRuntime } from '../../src/cloudflare/worker-entry';

type Renderer = 'react' | 'solid' | 'octane';
type WorkerModule = Record<string, unknown>;
type ExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
};
type Worker = {
  fetch(
    request: Request,
    env?: Record<string, unknown>,
    ctx?: ExecutionContext,
  ): Promise<Response>;
};

const route = {
  urlPath: '/',
  entryName: 'main',
  entryPath: 'html/main/index.html',
  isSSR: true,
  worker: 'worker/main.js',
  workerExists: true,
};
const identity = (renderer: Renderer) => ({
  renderer,
  appId: 'native-worker-fixture',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'fixture-build',
});
let templateSource: string;
beforeAll(() =>
  Effect.gen(function* () {
    templateSource = yield* Effect.promise(() => bundleWorkerRuntime());
  }).pipe(Effect.runPromise),
);

function emittedWorker(
  manifest: Record<string, unknown>,
  loaders: Record<string, () => Promise<WorkerModule>>,
): Worker {
  return new Function(
    'manifest',
    'loaders',
    `${templateSource}\nreturn modernWorkerRuntime.createWorkerRuntime(manifest, loaders).worker;`,
  )(
    {
      routeSpec: { routes: [route] },
      resources: { html: {} },
      ...manifest,
    },
    loaders,
  ) as Worker;
}

function assetBinding(served: string[] = []) {
  return {
    async fetch(request: Request) {
      const pathname = new URL(request.url).pathname;
      served.push(pathname);
      return new Response(
        pathname.endsWith('.json') ? '{}' : `asset:${pathname}`,
        { headers: { 'content-type': 'text/plain' } },
      );
    },
  };
}

it('returns a controlled 500 when a worker route has no renderer identity', () =>
  Effect.gen(function* () {
    let cancelled = false;
    const worker = emittedWorker(
      {
        rendererIdentities: {
          other: { ...identity('react'), entryName: 'other' },
        },
      },
      {
        [route.worker]: async () => ({
          fetch: () =>
            new Response(
              new ReadableStream({
                cancel() {
                  cancelled = true;
                },
              }),
            ),
        }),
      },
    );
    const response = yield* Effect.promise(() =>
      worker.fetch(new Request('https://example.com/'), {
        ASSETS: assetBinding(),
      }),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    yield* Effect.promise(() =>
      expect(response.json()).resolves.toEqual({
        code: 'missing-renderer-identity',
        entryName: 'main',
      }),
    );
    expect(cancelled).toBe(true);
  }).pipe(Effect.runPromise));
