import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import { verifyCloudflareOutput } from '@modern-js/app-tools-extensions/cloudflare-output-verifier';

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

it('embeds the public files of every Worker entry and nothing else', async () => {
  const outputDirectory = await createOutput({
    'loadable-stats.json': '{\n  "name": "stats"\n}',
  });
  const resources = await readResources(outputDirectory);

  expect(resources).toEqual({
    html: {
      'html/main/index.html': await readPublic(
        outputDirectory,
        'html/main/index.html',
      ),
      'html/admin/index.html': await readPublic(
        outputDirectory,
        'html/admin/index.html',
      ),
    },
    routeManifest: JSON.stringify(routesManifest),
    loadableStats: '{"name":"stats"}',
    federationRemotes: JSON.stringify(remotes),
  });
});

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
