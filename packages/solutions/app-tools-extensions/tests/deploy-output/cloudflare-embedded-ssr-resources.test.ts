import { pathToFileURL } from 'node:url';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import { verifyCloudflareOutput } from '@modern-js/app-tools-extensions/cloudflare-output-verifier';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;
const ServerManifest = Schema.fromJsonString(
  Schema.StructWithRest(
    Schema.Struct({
      resources: Schema.StructWithRest(
        Schema.Struct({ html: Schema.Record(Schema.String, Schema.String) }),
        Rest,
      ),
    }),
    Rest,
  ),
);
const decodeManifest = Schema.decodeEffect(ServerManifest);

// Replacement patterns and the template's own placeholders must stay literal.
const mainHtml =
  "<!doctype html><html><head><script>s.replace(/x/g, '$&$1$$$`');</script></head><body>main p_workerModuleLoaders p_workerManifest \u2028</body></html>";
const adminHtml = '<!doctype html><html><head></head><body>admin</body></html>';
const plainHtml = '<!doctype html><html><head></head><body>plain</body></html>';
// The framework marks where it later links route stylesheets.
const asTemplate = (html: string) =>
  html.replace(
    '</head>',
    () => '<meta data-modern-cloudflare-stylesheet-links></head>',
  );
const routesManifest = {
  routeAssets: { main: { assets: ['static/main.css'] }, admin: {} },
};
const prettyRoutesManifest = JSON.stringify(routesManifest, null, 2);
const remotes = [
  {
    alias: 'catalog',
    federationContainerName: 'catalog_container',
    entry: 'https://remote.example/catalog/mf-manifest.json',
  },
];

// Echoes what the framework handed over, then mutates it like a careless
// handler would.
const workerSource = `exports.requestHandler = async (request, { resource }) => {
  const body = JSON.stringify({
    htmlTemplate: resource.htmlTemplate,
    routeManifest: resource.routeManifest,
    loadableStats: resource.loadableStats,
  });
  resource.routeManifest.routeAssets = { polluted: {} };
  resource.loadableStats.polluted = true;
  return new Response(body, { headers: { 'content-type': 'application/json' } });
};
`;

const createOutput = (extraDistFiles: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'modern-cloudflare-embedded-resources-',
    });
    const distDirectory = path.join(appDirectory, 'dist');
    const ssrRoute = (urlPath: string, entryName: string) => ({
      urlPath,
      entryName,
      entryPath: `html/${entryName}/index.html`,
      isSSR: true,
      worker: `worker/${entryName}.js`,
    });
    const distFiles: Record<string, string> = {
      'html/main/index.html': mainHtml,
      'html/admin/index.html': adminHtml,
      'html/plain/index.html': plainHtml,
      'worker/main.js': workerSource,
      'worker/admin.js': workerSource,
      'routes-manifest.json': prettyRoutesManifest,
      'mf-manifest.json': yield* encodeJson({
        name: 'shell',
        exposes: [],
        remotes,
      }),
      'route.json': yield* encodeJson({
        routes: [
          ssrRoute('/', 'main'),
          ssrRoute('/admin', 'admin'),
          {
            urlPath: '/plain',
            entryName: 'plain',
            entryPath: 'html/plain/index.html',
            isSSR: false,
          },
        ],
      }),
      ...extraDistFiles,
    };
    for (const [filename, content] of Object.entries(distFiles)) {
      const filePath = path.join(distDirectory, filename);
      yield* fileSystem.makeDirectory(path.dirname(filePath), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(filePath, content);
    }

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
        appDirectory,
        distDirectory,
        serverPlugins: [],
      } as any,
      modernConfig: {
        deploy: { worker: { name: 'embedded-resources' } },
      } as any,
      api: { isPluginExists: () => false } as any,
    });
    for (const step of [preset.prepare, preset.writeOutput, preset.genEntry]) {
      if (step !== undefined) yield* Effect.promise(() => step());
    }
    return outputDirectory;
  });

const manifestPathOf = (outputDirectory: string) =>
  Effect.map(Path.Path, path =>
    path.join(outputDirectory, 'server/modern-worker-manifest.json'),
  );

const readManifest = (outputDirectory: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* decodeManifest(
      yield* fileSystem.readFileString(yield* manifestPathOf(outputDirectory)),
    );
  });

const loadWorker = (outputDirectory: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const context = yield* Effect.context();
    const { default: worker } = yield* Effect.promise(
      () =>
        import(
          pathToFileURL(path.join(outputDirectory, 'server/index.mjs')).href
        ),
    );
    const assetReads: string[] = [];
    const env = {
      // Like Worker Static Assets, answers conditional requests with a 304.
      ASSETS: {
        fetch: (request: Request) => {
          const { pathname } = new URL(request.url);
          assetReads.push(pathname);
          return (
            request.headers.has('if-none-match')
              ? Effect.succeed(new Response(null, { status: 304 }))
              : fileSystem
                  .readFileString(
                    path.join(outputDirectory, 'public', pathname),
                  )
                  .pipe(
                    Effect.map(body => new Response(body)),
                    Effect.orElseSucceed(
                      () => new Response('missing', { status: 404 }),
                    ),
                  )
          ).pipe(Effect.runPromiseWith(context));
        },
      },
    };
    return {
      assetReads,
      get: (pathname: string, headers: Record<string, string> = {}) =>
        Effect.promise(
          () =>
            worker.fetch(
              new Request(`https://example.com${pathname}`, { headers }),
              env,
            ) as Promise<Response>,
        ),
    };
  });

const responseJson = (response: Response): Effect.Effect<unknown> =>
  Effect.promise(() => response.json());

const embeddedRouteManifest = JSON.stringify(routesManifest);
const embeddedRemotes = JSON.stringify(remotes);

it('embeds Worker inputs privately while keeping the plain document public', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const outputDirectory = yield* createOutput({
      'loadable-stats.json': '{\n  "name": "stats"\n}',
    });
    const { resources } = yield* readManifest(outputDirectory);

    expect(resources).toEqual({
      html: {
        'html/main/index.html': mainHtml,
        'html/admin/index.html': adminHtml,
      },
      routeManifest: embeddedRouteManifest,
      loadableStats: '{"name":"stats"}',
      federationRemotes: embeddedRemotes,
    });
    const { get } = yield* loadWorker(outputDirectory);
    for (const file of [
      'html/main/index.html',
      'html/admin/index.html',
      'routes-manifest.json',
      'loadable-stats.json',
      'mf-manifest.json',
      'route.json',
    ]) {
      expect(
        yield* fileSystem.exists(path.join(outputDirectory, 'server', file)),
      ).toBe(true);
      expect((yield* get(`/${file}`)).status).toBe(404);
      expect((yield* get(`/server/${file}`)).status).toBe(404);
    }
    expect((yield* get('/mf-route-css.json')).status).toBe(404);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('serves a producer’s route CSS with asset CORS, never the private route graph', () =>
  Effect.gen(function* () {
    const { get } = yield* loadWorker(
      yield* createOutput({
        'mf-manifest.json': yield* encodeJson({
          name: 'catalog',
          exposes: [{ path: './Route' }, { path: './Widget' }],
          remotes: [],
          metaData: { remoteEntry: { name: 'remoteEntry.js' } },
        }),
        'remoteEntry.js': 'globalThis.catalog = {};',
        'static/main.css': 'body {}',
        'routes-manifest.json': yield* encodeJson({
          routeAssets: {
            main: {
              referenceCssAssets: ['static/main.css'],
              assets: ['static/main.css', 'static/private.js'],
              chunkIds: [81],
            },
          },
        }),
      }),
    );
    const [projection, graph, manifest, container, css] = yield* Effect.all(
      [
        get('/mf-route-css.json', { origin: 'https://shell.example' }),
        get('/routes-manifest.json'),
        get('/mf-manifest.json'),
        get('/remoteEntry.js'),
        get('/static/main.css'),
      ],
      { concurrency: 'unbounded' },
    );
    expect(projection.status).toBe(200);
    expect(projection.headers.get('access-control-allow-origin')).toBe('*');
    expect(graph.status).toBe(404);
    expect(manifest.status).toBe(200);
    expect(container.status).toBe(200);
    expect(yield* responseJson(projection)).toEqual({
      css: ['static/main.css'],
    });
    expect(yield* Effect.promise(() => css.text())).toBe('body {}');
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('renders every entry without reading assets, keeping requests apart', () =>
  Effect.gen(function* () {
    const worker = yield* loadWorker(
      yield* createOutput({ 'loadable-stats.json': '{"name":"stats"}' }),
    );

    for (const [pathname, html] of [
      ['/', mainHtml],
      ['/admin', adminHtml],
      ['/', mainHtml],
    ] as const) {
      expect(yield* responseJson(yield* worker.get(pathname))).toEqual({
        htmlTemplate: asTemplate(html),
        routeManifest: routesManifest,
        loadableStats: { name: 'stats' },
      });
    }
    expect(worker.assetReads).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('omits loadable stats no build emitted', () =>
  Effect.gen(function* () {
    const outputDirectory = yield* createOutput();
    const worker = yield* loadWorker(outputDirectory);

    expect((yield* readManifest(outputDirectory)).resources).not.toHaveProperty(
      'loadableStats',
    );
    expect(yield* responseJson(yield* worker.get('/'))).toMatchObject({
      loadableStats: {},
    });
    expect(worker.assetReads).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('serves the same page to a conditional request and to the next visitor', () =>
  Effect.gen(function* () {
    const worker = yield* loadWorker(yield* createOutput());
    const conditional = yield* worker.get('/', { 'if-none-match': '*' });
    const next = yield* worker.get('/');

    expect(conditional.status).toBe(200);
    const page = yield* responseJson(next);
    expect(page).toMatchObject({
      htmlTemplate: asTemplate(mainHtml),
      routeManifest: routesManifest,
    });
    expect(yield* responseJson(conditional)).toEqual(page);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('keeps serving static HTML routes from Worker Static Assets', () =>
  Effect.gen(function* () {
    const worker = yield* loadWorker(yield* createOutput());

    const plain = yield* worker.get('/plain');
    expect(yield* Effect.promise(() => plain.text())).toBe(plainHtml);
    expect(worker.assetReads).toEqual(['/html/plain/index.html']);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('verifies the embedded copies against the worker manifest file', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const outputDirectory = yield* createOutput();
    yield* Effect.promise(() =>
      expect(verifyCloudflareOutput({ outputDirectory })).resolves.toEqual({
        ok: true,
        issues: [],
      }),
    );

    const manifest = yield* readManifest(outputDirectory);
    const entry = 'html/main/index.html';
    expect(manifest.resources.html[entry]).toBe(mainHtml);
    yield* fileSystem.writeFileString(
      yield* manifestPathOf(outputDirectory),
      yield* encodeJson({
        ...manifest,
        resources: {
          ...manifest.resources,
          html: {
            ...manifest.resources.html,
            [entry]: `${mainHtml}<!-- drifted -->`,
          },
        },
      }),
    );

    const result = yield* Effect.promise(() =>
      verifyCloudflareOutput({ outputDirectory }),
    );
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'worker-import-failed',
        message:
          'Cloudflare server entry runtime manifest must exactly match modern-worker-manifest.json.',
      }),
    ]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
