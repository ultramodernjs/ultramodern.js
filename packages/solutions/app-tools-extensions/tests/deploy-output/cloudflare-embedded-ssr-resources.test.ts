import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import { verifyCloudflareOutput } from '@modern-js/app-tools-extensions/cloudflare-output-verifier';
import { Effect } from 'effect';

const tempDirectories: string[] = [];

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

const createOutput = async (extraDistFiles: Record<string, string> = {}) => {
  const appDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'modern-cloudflare-embedded-resources-'),
  );
  tempDirectories.push(appDirectory);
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
    'routes-manifest.json': JSON.stringify(routesManifest, null, 2),
    'mf-manifest.json': JSON.stringify({ name: 'shell', exposes: [], remotes }),
    'route.json': JSON.stringify({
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
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
  }

  const outputDirectory = path.join(
    appDirectory,
    '.output',
    '.cloudflare-test',
  );
  const preset = createCloudflarePreset({
    appContext: {
      deployOutput: { target: 'cloudflare', stagingDirectory: outputDirectory },
      appDirectory,
      distDirectory,
      serverPlugins: [],
    } as any,
    modernConfig: { deploy: { worker: { name: 'embedded-resources' } } } as any,
    api: { isPluginExists: () => false } as any,
  });
  await preset.prepare?.();
  await preset.writeOutput?.();
  await preset.genEntry?.();
  return outputDirectory;
};

const readPublic = (outputDirectory: string, filename: string) =>
  fs.readFile(path.join(outputDirectory, 'public', filename), 'utf8');

const manifestPathOf = (outputDirectory: string) =>
  path.join(outputDirectory, 'server/modern-worker-manifest.json');

const readResources = async (outputDirectory: string) =>
  JSON.parse(await fs.readFile(manifestPathOf(outputDirectory), 'utf8'))
    .resources;

const loadWorker = async (outputDirectory: string) => {
  const { default: worker } = await import(
    pathToFileURL(path.join(outputDirectory, 'server/index.mjs')).href
  );
  const assetReads: string[] = [];
  const env = {
    // Like Worker Static Assets, answers conditional requests with a 304.
    ASSETS: {
      fetch: async (request: Request) => {
        const { pathname } = new URL(request.url);
        assetReads.push(pathname);
        if (request.headers.has('if-none-match')) {
          return new Response(null, { status: 304 });
        }
        try {
          return new Response(await readPublic(outputDirectory, pathname));
        } catch {
          return new Response('missing', { status: 404 });
        }
      },
    },
  };
  return {
    assetReads,
    get: (pathname: string, headers: Record<string, string> = {}) =>
      worker.fetch(
        new Request(`https://example.com${pathname}`, { headers }),
        env,
      ) as Promise<Response>,
  };
};

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map(directory => fs.rm(directory, { recursive: true, force: true })),
  );
});

const embeddedRouteManifest = JSON.stringify(routesManifest);
const embeddedRemotes = JSON.stringify(remotes);

it('embeds Worker inputs privately while keeping the plain document public', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const outputDirectory = yield* Effect.promise(() =>
        createOutput({
          'loadable-stats.json': '{\n  "name": "stats"\n}',
        }),
      );
      const resources = yield* Effect.promise(() =>
        readResources(outputDirectory),
      );

      expect(resources).toEqual({
        html: {
          'html/main/index.html': mainHtml,
          'html/admin/index.html': adminHtml,
        },
        routeManifest: embeddedRouteManifest,
        loadableStats: '{"name":"stats"}',
        federationRemotes: embeddedRemotes,
      });
      const { get } = yield* Effect.promise(() => loadWorker(outputDirectory));
      for (const file of [
        'html/main/index.html',
        'html/admin/index.html',
        'routes-manifest.json',
        'loadable-stats.json',
        'mf-manifest.json',
        'route.json',
      ]) {
        yield* Effect.promise(() =>
          expect(
            fs.stat(path.join(outputDirectory, 'server', file)),
          ).resolves.toBeDefined(),
        );
        expect((yield* Effect.promise(() => get(`/${file}`))).status).toBe(404);
        expect(
          (yield* Effect.promise(() => get(`/server/${file}`))).status,
        ).toBe(404);
      }
      expect(
        (yield* Effect.promise(() => get('/mf-route-css.json'))).status,
      ).toBe(404);
    }),
  ));

it('serves a producer’s route CSS with asset CORS, never the private route graph', () =>
  createOutput({
    'mf-manifest.json': JSON.stringify({
      name: 'catalog',
      exposes: [{ path: './Route' }, { path: './Widget' }],
      remotes: [],
      metaData: { remoteEntry: { name: 'remoteEntry.js' } },
    }),
    'remoteEntry.js': 'globalThis.catalog = {};',
    'static/main.css': 'body {}',
    'routes-manifest.json': JSON.stringify({
      routeAssets: {
        main: {
          referenceCssAssets: ['static/main.css'],
          assets: ['static/main.css', 'static/private.js'],
          chunkIds: [81],
        },
      },
    }),
  })
    .then(loadWorker)
    .then(({ get }) =>
      Promise.all([
        get('/mf-route-css.json', { origin: 'https://shell.example' }),
        get('/routes-manifest.json'),
        get('/mf-manifest.json'),
        get('/remoteEntry.js'),
        get('/static/main.css'),
      ]),
    )
    .then(([projection, graph, manifest, container, css]) => {
      expect(projection.status).toBe(200);
      expect(projection.headers.get('access-control-allow-origin')).toBe('*');
      expect(graph.status).toBe(404);
      expect(manifest.status).toBe(200);
      expect(container.status).toBe(200);
      return Promise.all([projection.json(), css.text()]);
    })
    .then(([projection, css]) => {
      expect(projection).toEqual({ css: ['static/main.css'] });
      expect(css).toBe('body {}');
    }));

it('renders every entry without reading assets, keeping requests apart', async () => {
  const worker = await loadWorker(
    await createOutput({ 'loadable-stats.json': '{"name":"stats"}' }),
  );

  for (const [pathname, html] of [
    ['/', mainHtml],
    ['/admin', adminHtml],
    ['/', mainHtml],
  ] as const) {
    await expect((await worker.get(pathname)).json()).resolves.toEqual({
      htmlTemplate: asTemplate(html),
      routeManifest: routesManifest,
      loadableStats: { name: 'stats' },
    });
  }
  expect(worker.assetReads).toEqual([]);
});

it('omits loadable stats no build emitted', async () => {
  const outputDirectory = await createOutput();
  const worker = await loadWorker(outputDirectory);

  expect(await readResources(outputDirectory)).not.toHaveProperty(
    'loadableStats',
  );
  await expect((await worker.get('/')).json()).resolves.toMatchObject({
    loadableStats: {},
  });
  expect(worker.assetReads).toEqual([]);
});

it('serves the same page to a conditional request and to the next visitor', async () => {
  const worker = await loadWorker(await createOutput());
  const conditional = await worker.get('/', { 'if-none-match': '*' });
  const next = await worker.get('/');

  expect(conditional.status).toBe(200);
  const page = await next.json();
  expect(page).toMatchObject({
    htmlTemplate: asTemplate(mainHtml),
    routeManifest: routesManifest,
  });
  await expect(conditional.json()).resolves.toEqual(page);
});

it('keeps serving static HTML routes from Worker Static Assets', async () => {
  const worker = await loadWorker(await createOutput());

  await expect((await worker.get('/plain')).text()).resolves.toBe(plainHtml);
  expect(worker.assetReads).toEqual(['/html/plain/index.html']);
});

it('verifies the embedded copies against the worker manifest file', async () => {
  const outputDirectory = await createOutput();
  await expect(verifyCloudflareOutput({ outputDirectory })).resolves.toEqual({
    ok: true,
    issues: [],
  });

  const manifestPath = manifestPathOf(outputDirectory);
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.resources.html['html/main/index.html'] += '<!-- drifted -->';
  await fs.writeFile(manifestPath, JSON.stringify(manifest));

  const result = await verifyCloudflareOutput({ outputDirectory });
  expect(result.issues).toEqual([
    expect.objectContaining({
      code: 'worker-import-failed',
      message:
        'Cloudflare server entry runtime manifest must exactly match modern-worker-manifest.json.',
    }),
  ]);
});
