import { pathToFileURL } from 'node:url';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Presets implement only the steps they need. */
const runStep = (step: (() => Promise<void>) | undefined) =>
  step === undefined ? Effect.void : Effect.promise(() => step());

const identityHeader = 'x-ultramodern-renderer-identity';
const buildMarker = 'a'.repeat(64);

type FixtureRoute = {
  entryName?: unknown;
  urlPath: string;
  entryPath: string;
  isApi?: unknown;
  isSSR?: unknown;
  worker?: unknown;
  bundle?: unknown;
  isRSC?: unknown;
  isStream?: unknown;
  isSPA?: boolean;
};

/** The identity a Worker attached to its response. */
const identityOf = (response: Response) =>
  decodeJson(response.headers.get(identityHeader) ?? '');

function buildMetadata() {
  const identity = (entryName: string) => ({
    renderer: 'fixture-renderer',
    appId: '@fixture/worker',
    entryName,
    protocolVersion: 1,
    buildId: buildMarker,
  });
  return {
    schema: 'ultramodern-renderer-build',
    version: 2,
    renderer: 'fixture-renderer',
    worker: { nativeDocuments: false, rsc: true },
    buildId: buildMarker,
    // This fixture qualifies transfer of compiler metadata, not compilation.
    profile: {
      renderer: 'fixture-renderer',
      protocolVersion: 1,
      compiler: { name: '@fixture/compiler', version: '1.0.0' },
      hydration: { name: '@fixture/runtime', version: '1.0.0' },
      router: {
        name: '@fixture/router',
        version: '1.0.0',
        coreName: '@fixture/router-core',
        coreVersion: '1.0.0',
      },
      sourceExtensions: ['.tsx'],
    },
    entries: { main: identity('main'), other: identity('other') },
  };
}

const streamWorker = `
exports.controls = {};
function streamResponse(contentType) {
  const state = { pulls: 0 };
  const body = new ReadableStream({
    start(controller) { state.controller = controller; },
    pull() { state.pulls += 1; },
    cancel(reason) { state.cancelled = reason; },
  }, { highWaterMark: 0 });
  const headers = new Headers({
    'content-type': contentType,
    'x-worker-policy': 'preserved',
    'x-ultramodern-renderer-identity': '{"buildId":"stale"}',
  });
  headers.append('set-cookie', 'first=one; Path=/');
  headers.append('set-cookie', 'second=two; Path=/');
  state.response = new Response(body, {
    status: 202,
    statusText: 'Accepted by worker',
    headers,
  });
  exports.controls.latest = state;
  return state.response;
}
`;

const fixture = (
  options: {
    includeBuild?: boolean;
    rawBuild?: string;
    mutate?: (build: ReturnType<typeof buildMetadata>) => void;
    includePublicAsset?: boolean;
    mutateRoutes?: (routes: FixtureRoute[]) => void;
    mutatePublicRoute?: (route: FixtureRoute) => void;
    nativeResources?: unknown;
  } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'cloudflare-renderer-identity-',
    });
    const distDirectory = path.join(appDirectory, 'dist');
    const write = (filename: string, bytes: string) =>
      Effect.gen(function* () {
        const target = path.join(distDirectory, filename);
        yield* fileSystem.makeDirectory(path.dirname(target), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(target, bytes);
      });
    const build = buildMetadata();
    options.mutate?.(build);
    if (options.includeBuild !== false)
      yield* write(
        'renderer-build.json',
        options.rawBuild ?? (yield* encodeJson(build)),
      );
    const routes: FixtureRoute[] = ['main', 'other'].map(entryName => ({
      entryName,
      urlPath: entryName === 'main' ? '/' : '/other',
      entryPath: `html/${entryName}/index.html`,
      isSSR: true,
      worker: `worker/${entryName}.js`,
    }));
    yield* write(
      'routes-manifest.json',
      yield* encodeJson({ routeAssets: {} }),
    );
    yield* write('loadable-stats.json', '{}');
    for (const route of routes)
      yield* write(route.entryPath, '<html><head></head><body></body></html>');
    if (options.includePublicAsset === true) {
      yield* write('public/favicon.ico', 'native public asset bytes');
      const publicRoute: FixtureRoute = {
        urlPath: '/favicon.ico',
        isSPA: true,
        isSSR: false,
        entryPath: 'public/favicon.ico',
      };
      options.mutatePublicRoute?.(publicRoute);
      routes.push(publicRoute);
    }
    options.mutateRoutes?.(routes);
    yield* write('route.json', yield* encodeJson({ routes }));
    if (options.nativeResources !== undefined)
      yield* write(
        'worker/native-renderer.json',
        yield* encodeJson(options.nativeResources),
      );
    yield* write(
      'worker/main.js',
      `${streamWorker}
exports.requestHandler = (_request, options) => new Response(
  '<html><head></head><body>document:' + options.resource.entryName + '</body></html>',
  { headers: { 'content-type': 'text/html', 'x-worker-policy': 'preserved' } },
);
exports.rscPayloadHandler = (request, options) => {
  exports.controls.method = request.method;
  exports.controls.resource = options.resource;
  return streamResponse('text/x-component');
};
exports.handleAction = async request => new Response(await request.text(), {
  status: 207,
  headers: { 'content-type': 'text/plain', 'x-worker-policy': 'action' },
});
`,
    );
    yield* write(
      'worker/other.js',
      `${streamWorker}\nexports.fetch = () => streamResponse('text/html');\n`,
    );
    const outputDirectory = path.join(
      appDirectory,
      '.output',
      '.cloudflare-test',
    );
    const preset = createCloudflarePreset({
      appContext: {
        deployOutput: {
          target: 'cloudflare',
          stagingDirectory: outputDirectory,
        },
        apiOnly: false,
        appDirectory,
        distDirectory,
        serverPlugins: [],
      },
      modernConfig: {},
      api: { isPluginExists: () => false },
    });
    yield* runStep(preset.prepare);
    return {
      build,
      preset,
      outputDirectory,
    };
  });

const emittedWorker = (input: Effect.Success<ReturnType<typeof fixture>>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const context = yield* Effect.context();
    yield* runStep(input.preset.writeOutput);
    yield* runStep(input.preset.genEntry);
    const module = yield* Effect.promise(
      () =>
        import(
          pathToFileURL(path.join(input.outputDirectory, 'server/index.mjs'))
            .href
        ),
    );
    const assets = {
      fetch: (request: Request) =>
        fileSystem
          .readFile(
            path.join(
              input.outputDirectory,
              'public',
              new URL(request.url).pathname,
            ),
          )
          .pipe(
            Effect.map(bytes => new Response(new Uint8Array(bytes))),
            Effect.catchReason('PlatformError', 'NotFound', () =>
              Effect.succeed(new Response('missing', { status: 404 })),
            ),
            Effect.runPromiseWith(context),
          ),
    };
    const worker: {
      fetch: (
        request: Request,
        env: { ASSETS: typeof assets },
      ) => Promise<Response>;
    } = module.default;
    return {
      worker,
      manifest: module.modernWorkerManifest,
      assets,
    };
  });

it('binds generated entries to their exact built identities for document and action responses', () =>
  Effect.gen(function* () {
    const input = yield* fixture();
    const { worker, manifest, assets } = yield* emittedWorker(input);
    expect(manifest.rendererIdentities).toEqual(input.build.entries);
    const document = yield* Effect.promise(() =>
      worker.fetch(new Request('https://example.com/'), {
        ASSETS: assets,
      }),
    );
    expect(document.status).toBe(200);
    expect(yield* identityOf(document)).toEqual(input.build.entries.main);
    expect(document.headers.get('x-worker-policy')).toBe('preserved');
    expect(yield* Effect.promise(() => document.text())).toContain(
      'document:main',
    );
    const action = yield* Effect.promise(() =>
      worker.fetch(
        new Request('https://example.com/', {
          method: 'POST',
          headers: { 'x-rsc-action': 'fixture-action' },
          body: 'unchanged action input',
        }),
        { ASSETS: assets },
      ),
    );
    expect(action.status).toBe(207);
    expect(yield* identityOf(action)).toEqual(input.build.entries.main);
    expect(action.headers.get('x-worker-policy')).toBe('action');
    expect(yield* Effect.promise(() => action.text())).toBe(
      'unchanged action input',
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('serves native public routes without assigning an application renderer identity', () =>
  Effect.gen(function* () {
    const input = yield* fixture({ includePublicAsset: true });
    const { worker, manifest, assets } = yield* emittedWorker(input);
    expect(manifest.rendererIdentities).toEqual(input.build.entries);
    const asset = yield* Effect.promise(() =>
      worker.fetch(new Request('https://example.com/favicon.ico'), {
        ASSETS: assets,
      }),
    );
    expect(asset.status).toBe(200);
    expect(asset.headers.get(identityHeader)).toBeNull();
    expect(yield* Effect.promise(() => asset.text())).toBe(
      'native public asset bytes',
    );
    const document = yield* Effect.promise(() =>
      worker.fetch(new Request('https://example.com/'), {
        ASSETS: assets,
      }),
    );
    expect(yield* identityOf(document)).toEqual(input.build.entries.main);
    expect(yield* Effect.promise(() => document.text())).toContain(
      'document:main',
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('accepts a native public route whose URL was remapped by publicRoutes', () =>
  Effect.gen(function* () {
    const input = yield* fixture({
      includePublicAsset: true,
      mutatePublicRoute(route) {
        route.urlPath = '/custom-public-path';
      },
    });
    yield* runStep(input.preset.writeOutput);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

const apiRoute = (): FixtureRoute => ({
  urlPath: '/main-api',
  isApi: true,
  entryPath: '',
  isSPA: false,
  isSSR: false,
});

it('accepts the BFF API route without assigning a renderer identity', () =>
  Effect.gen(function* () {
    const input = yield* fixture({
      mutateRoutes(routes) {
        routes.push(apiRoute());
      },
    });
    yield* runStep(input.preset.writeOutput);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it.each([
  { name: 'renderer entry', patch: { entryName: 'unbuilt' } },
  { name: 'SSR marker', patch: { isSSR: true } },
  { name: 'malformed API marker', patch: { isApi: 'true' } },
  { name: 'document path', patch: { entryPath: 'html/main/index.html' } },
  { name: 'worker dispatch', patch: { worker: 'worker/main.js' } },
  { name: 'server bundle', patch: { bundle: 'bundles/main.js' } },
  { name: 'stream marker', patch: { isStream: true } },
])('rejects an API-looking route with $name', row =>
  Effect.gen(function* () {
    const input = yield* fixture({
      mutateRoutes(routes) {
        routes.push({ ...apiRoute(), ...row.patch });
      },
    });
    yield* Effect.promise(() =>
      expect(input.preset.writeOutput?.()).rejects.toThrow(),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

it.each([
  { name: 'missing SSR entry', isSSR: true, entryName: undefined },
  { name: 'missing CSR entry', isSSR: false, entryName: undefined },
  { name: 'null entry', isSSR: false, entryName: null },
  { name: 'nonstring entry', isSSR: false, entryName: 1 },
  { name: 'unknown entry', isSSR: false, entryName: 'unbuilt' },
])('rejects an application route with $name', row =>
  Effect.gen(function* () {
    const input = yield* fixture({
      includePublicAsset: true,
      mutateRoutes(routes) {
        const main = routes[0];
        if (main === undefined) throw new Error('Missing main fixture route');
        Object.assign(main, {
          entryName: row.entryName,
          isSSR: row.isSSR,
        });
        delete main.worker;
      },
    });
    yield* Effect.promise(() =>
      expect(input.preset.writeOutput?.()).rejects.toThrow(
        'Cloudflare generated route has no built renderer identity',
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

it.each([
  { name: 'SSR marker', patch: { isSSR: true } },
  { name: 'missing SSR marker', patch: { isSSR: undefined } },
  { name: 'malformed SSR marker', patch: { isSSR: 'false' } },
  { name: 'null entry name', patch: { entryName: null } },
  { name: 'unknown entry name', patch: { entryName: 'unbuilt' } },
  { name: 'worker dispatch', patch: { worker: 'worker/main.js' } },
  { name: 'malformed worker', patch: { worker: false } },
  { name: 'server bundle', patch: { bundle: 'bundles/main.js' } },
  { name: 'RSC marker', patch: { isRSC: true } },
  { name: 'stream marker', patch: { isStream: true } },
  { name: 'malformed RSC marker', patch: { isRSC: 'false' } },
  {
    name: 'application HTML path',
    patch: { entryPath: 'html/main/index.html' },
  },
  {
    name: 'traversal path',
    patch: { entryPath: 'public/../html/main/index.html' },
  },
  { name: 'noncanonical path', patch: { entryPath: 'public//favicon.ico' } },
  { name: 'backslash path', patch: { entryPath: 'public/dir\\favicon.ico' } },
  {
    name: 'public prefix lookalike',
    patch: { entryPath: 'public-other/favicon.ico' },
  },
  { name: 'missing file', patch: { entryPath: 'public/missing.ico' } },
  { name: 'directory path', patch: { entryPath: 'public/' } },
])('rejects a public-looking route with $name', row =>
  Effect.gen(function* () {
    const input = yield* fixture({
      includePublicAsset: true,
      mutatePublicRoute(route) {
        Object.assign(route, row.patch);
      },
    });
    yield* Effect.promise(() =>
      expect(input.preset.writeOutput?.()).rejects.toThrow(),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

it('decorates a pending native fetch stream without reading it and preserves cancellation and cookies', () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const input = yield* fixture();
    const { worker, assets } = yield* emittedWorker(input);
    const runtime = (yield* Effect.promise(
      () =>
        import(
          pathToFileURL(path.join(input.outputDirectory, 'worker/other.js'))
            .href
        ),
    )).default;
    const response = yield* Effect.promise(() =>
      worker.fetch(new Request('https://example.com/other'), {
        ASSETS: assets,
      }),
    );
    const state = runtime.controls.latest;
    expect(yield* identityOf(response)).toEqual(input.build.entries.other);
    expect(response.body).toBe(state.response.body);
    expect(response.body?.locked).toBe(false);
    expect(state.pulls).toBe(0);
    expect(response.status).toBe(202);
    expect(response.statusText).toBe('Accepted by worker');
    expect(response.headers.get('x-worker-policy')).toBe('preserved');
    expect(response.headers.getSetCookie()).toEqual([
      'first=one; Path=/',
      'second=two; Path=/',
    ]);
    const reason = new Error('native consumer cancellation');
    if (response.body === null) throw new Error('Missing response stream');
    const { body } = response;
    yield* Effect.promise(() => body.cancel(reason));
    expect(state.cancelled).toBe(reason);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('decorates native Flight dispatch without buffering or swallowing a late stream error', () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const input = yield* fixture();
    const { worker, assets } = yield* emittedWorker(input);
    const runtime = (yield* Effect.promise(
      () =>
        import(
          pathToFileURL(path.join(input.outputDirectory, 'worker/main.js')).href
        ),
    )).default;
    const response = yield* Effect.promise(() =>
      worker.fetch(
        new Request('https://example.com/', { headers: { 'x-rsc-tree': '1' } }),
        { ASSETS: assets },
      ),
    );
    const state = runtime.controls.latest;
    expect(runtime.controls.method).toBe('GET');
    expect(runtime.controls.resource.entryName).toBe('main');
    expect(runtime.controls.resource).not.toHaveProperty('htmlTemplate');
    expect(yield* identityOf(response)).toEqual(input.build.entries.main);
    expect(response.headers.get('content-type')).toBe('text/x-component');
    expect(response.body).toBe(state.response.body);
    expect(state.pulls).toBe(0);
    if (response.body === null) throw new Error('Missing Flight stream');
    const reader = response.body.getReader();
    state.controller.enqueue(new TextEncoder().encode('Flight shell'));
    expect(
      new TextDecoder().decode(
        (yield* Effect.promise(() => reader.read())).value,
      ),
    ).toBe('Flight shell');
    const failure = new Error('native late Flight failure');
    state.controller.error(failure);
    yield* Effect.promise(() => expect(reader.read()).rejects.toBe(failure));
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it.each(['missing-entry', 'entry-name', 'build-marker', 'protocol'])(
  'rejects a %s conflict instead of guessing a route identity',
  conflict =>
    Effect.gen(function* () {
      const input = yield* fixture({
        mutate(build) {
          if (conflict === 'missing-entry')
            Reflect.deleteProperty(build.entries, 'other');
          if (conflict === 'entry-name') build.entries.other.entryName = 'main';
          if (conflict === 'build-marker')
            build.entries.other.buildId = 'b'.repeat(64);
          if (conflict === 'protocol') build.entries.other.protocolVersion = 2;
        },
      });
      yield* Effect.promise(() =>
        expect(input.preset.writeOutput?.()).rejects.toThrow(),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

it('rejects malformed existing metadata and preserves output without a renderer manifest', () =>
  Effect.gen(function* () {
    const invalid = yield* fixture({
      rawBuild: '{malformed renderer metadata',
    });
    yield* Effect.promise(() =>
      expect(invalid.preset.writeOutput?.()).rejects.toThrow(SyntaxError),
    );
    const legacy = yield* fixture({ includeBuild: false });
    const { worker, manifest, assets } = yield* emittedWorker(legacy);
    expect(manifest).not.toHaveProperty('rendererIdentities');
    const response = yield* Effect.promise(() =>
      worker.fetch(new Request('https://example.com/'), {
        ASSETS: assets,
      }),
    );
    expect(response.headers.get(identityHeader)).toBeNull();
    expect(yield* Effect.promise(() => response.text())).toContain(
      'document:main',
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

describe('native worker resources', () => {
  const asSolid = (build: ReturnType<typeof buildMetadata>) => {
    build.renderer = build.profile.renderer = 'solid';
    build.worker = { nativeDocuments: true, rsc: false };
    for (const identity of Object.values(build.entries))
      identity.renderer = 'solid';
  };
  const entry = {
    assets: [{ kind: 'script', href: '/static/js/main.js' }],
    nativeManifest: { modules: {} },
    serverConfig: { ssr: 'stream' },
  };
  const resources = (entries: Record<string, unknown>) => ({
    schema: 'ultramodern-native-worker-resources',
    version: 1,
    renderer: 'solid',
    entries,
  });

  it('fails deploy before emitting a Solid worker without its native build', () =>
    Effect.gen(function* () {
      const input = yield* fixture({ mutate: asSolid });
      yield* Effect.promise(() =>
        expect(input.preset.writeOutput?.()).rejects.toThrow(
          'Cloudflare worker deploy of the solid renderer requires its native worker build for entry main. Set deploy.worker.ssr: true',
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('inlines validated native document inputs for every Solid entry', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const nativeResources = resources({ main: entry, other: entry });
      const input = yield* fixture({ mutate: asSolid, nativeResources });
      yield* runStep(input.preset.writeOutput);
      yield* runStep(input.preset.genEntry);
      const manifest = yield* decodeJson(
        yield* fileSystem.readFileString(
          path.join(
            input.outputDirectory,
            'server/modern-worker-manifest.json',
          ),
        ),
      );
      expect(manifest).toHaveProperty('nativeRenderer', nativeResources);
      for (const [file, inputValue] of [
        ['renderer-build.json', input.build],
        ['worker/native-renderer.json', nativeResources],
      ] as const) {
        expect(
          yield* decodeJson(
            yield* fileSystem.readFileString(
              path.join(input.outputDirectory, 'server', file),
            ),
          ),
        ).toEqual(inputValue);
        expect(
          yield* fileSystem.exists(
            path.join(input.outputDirectory, 'public', file),
          ),
        ).toBe(false);
      }
      expect(
        yield* fileSystem.exists(
          path.join(input.outputDirectory, 'worker/native-renderer.json'),
        ),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each([
    ['a missing entry', resources({ main: entry })],
    ['an unknown entry', resources({ main: entry, other: entry, x: entry })],
    [
      'no document assets',
      resources({ main: entry, other: { ...entry, assets: [] } }),
    ],
    [
      'another renderer',
      { ...resources({ main: entry, other: entry }), renderer: 'react' },
    ],
  ])('rejects resources with %s', (_name, nativeResources) =>
    Effect.gen(function* () {
      const input = yield* fixture({ mutate: asSolid, nativeResources });
      yield* Effect.promise(() =>
        expect(input.preset.writeOutput?.()).rejects.toThrow(
          'native renderer worker resources',
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );
});
