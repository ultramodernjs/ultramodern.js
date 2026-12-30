import os from 'node:os';
import { fs, upath } from '@modern-js/utils';

import {
  copyCloudflareD1Migrations,
  getCloudflareArtifacts,
} from '../../src/cloudflare/artifacts';
import type { CloudflarePublicationMode } from '../../src/cloudflare/mode';
import {
  stageCloudflarePublication,
  verifyCloudflarePublication,
} from '../../src/cloudflare/publication';
import type { CloudflareModernConfig } from '../../src/cloudflare/types';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

let appDirectory: string;
let distDirectory: string;
let outputDirectory: string;
const home = {
  urlPath: '/',
  entryPath: 'html/main/index.html',
  entryName: 'main',
};
const post = {
  urlPath: '/en/news',
  entryPath: 'custom/post.html',
  entryName: 'main',
};
const documents = [home, post];
const specification = (hydrate = false) => ({
  routes: documents.map((doc, index) => ({
    ...doc,
    isSSG: true,
    isSSR: false,
    isSPA: true,
    hydrate: hydrate && index === 1,
  })),
  ssg: { version: 1, expected: documents, skipped: [], unresolved: [] },
});
function write(file: string, value: unknown, root = distDirectory) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}
const text = (file: string) =>
  fs.promises.readFile(path.join(outputDirectory, file), 'utf8');
const stage = (
  mode: CloudflarePublicationMode,
  modernConfig: CloudflareModernConfig = {},
) =>
  stageCloudflarePublication({
    appContext: {
      appDirectory,
      distDirectory,
      apiOnly: false,
      serverPlugins: [],
    },
    modernConfig,
    outputDirectory,
    mode,
  });

beforeEach(() => {
  appDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-publication-'));
  distDirectory = path.join(appDirectory, 'dist');
  outputDirectory = path.join(appDirectory, 'output');
  write('route.json', specification());
  write(
    home.entryPath,
    '<link rel="stylesheet" href="/styles/site.css"><h1>Home</h1>',
  );
  write(post.entryPath, '<h1>News</h1>');
  write(
    'styles/site.css',
    'body { background:url(../images/background.webp) }',
  );
  write('images/background.webp', 'background');
  write(
    'static/css/async/child.css',
    '@font-face{src:url(/fonts/brand.woff2)}',
  );
  write('fonts/brand.woff2', 'brand');
  write('static/js/main.js', 'hydrate()');
  write('static/js/async/chunk.js', 'lazy()');
  write('static/js/main.js.map', 'debug');
  write('static/js/main.js.map.br', 'compressed debug');
  write('static/js/main.js.map.gz', 'compressed debug');
  write('static/js/main.js.br', 'compressed hydration');
  write('static/data/countries.json', ['CZ']);
  write('locales/cs/translation.json', { hello: 'Ahoj' });
  write('routes-manifest.json', {
    routeAssets: {
      main: {
        assets: [
          'static/js/main.js',
          'static/css/async/child.css',
          'static/data/countries.json',
        ],
        referenceCssAssets: ['static/css/async/child.css'],
        chunkIds: [321],
      },
    },
  });
  write('renderer-build.json', { buildId: 'private' });
  write('public/robots.txt', 'Allow: /');
  write('public/.well-known/app.json', { app: 'website' });
});
afterEach(() => fs.rmSync(appDirectory, { force: true, recursive: true }));

describe.each(['worker', 'assets-only'] as const)('%s publication', mode => {
  it('serves exactly the declared static documents and their resources, not the build tree', async () => {
    for (const file of [
      'modern.config.json',
      'nestedRoutes.json',
      'mf-stats.json',
      '@mf-types.zip',
      '@mf-types/index.d.ts',
      'debug/report.html',
      'bundles/main.js',
      'worker/main.js',
      'server/ssg-templates/html/main/index.html',
      'html/main/stale.html',
      'stale.json',
      'release/build.json',
      'unrelated/server.js',
      'static/unknown.json',
      'static/.env.local',
      'static/unowned.js',
      'remoteEntry.js',
      'remoteEntry.js.map',
      'remoteEntry.js.map.gz',
      'public/route.json',
      'public/.env',
      'public/renderer-build.json',
      'public/routes-manifest.json',
      'public/worker/other.js',
      'public/server/ssg-templates/main.html',
      'public/mf-stats.json',
      'public/routes-manifest.json.br',
      'public/release/private.json',
    ])
      write(file, 'private');
    const publication = await stage(mode);
    await verifyCloudflarePublication({ outputDirectory, publication });
    const paths = publication.files.map(file => file.logicalPath).sort();
    const [first, second] =
      mode === 'worker'
        ? (['public/html/main/index.html', 'public/custom/post.html'] as const)
        : (['public/index.html', 'public/en/news/index.html'] as const);
    expect(paths).toEqual(
      [
        first,
        second,
        'public/fonts/brand.woff2',
        'public/images/background.webp',
        'public/styles/site.css',
        'public/static/css/async/child.css',
        'public/locales/cs/translation.json',
        'public/static/data/countries.json',
        'public/.well-known/app.json',
        'public/robots.txt',
        'server/route.json',
        'server/routes-manifest.json',
        'server/renderer-build.json',
      ].sort(),
    );
    expect(await text(first)).toContain('<h1>Home</h1>');
    expect(await text(second)).toBe('<h1>News</h1>');
    expect(await text('server/routes-manifest.json')).toContain('chunkIds');
  });

  it('retains the JS graph of a hydrated sibling without an MF manifest', async () => {
    write('route.json', specification(true));
    const publication = await stage(mode);
    await verifyCloudflarePublication({ outputDirectory, publication });
    expect(await text('public/static/js/main.js')).toBe('hydrate()');
    expect(await text('public/static/js/main.js.br')).toBe(
      'compressed hydration',
    );
    expect(await text('public/static/js/async/chunk.js')).toBe('lazy()');
    expect(
      publication.files.some(file => file.logicalPath.includes('.map')),
    ).toBe(false);
  });

  it('does not advertise a consumer-only container as a lazy chunk', async () => {
    write('route.json', specification(true));
    write('mf-manifest.json', {
      remotes: [{ alias: 'catalog' }],
      exposes: [],
      metaData: {
        remoteEntry: { path: 'static/js/', name: 'container.js' },
      },
    });
    write('static/js/container.js', 'unused');
    write('static/js/container.js.gz', 'unused compressed');
    const publication = await stage(mode);
    await verifyCloudflarePublication({ outputDirectory, publication });
    await expect(text('server/mf-manifest.json')).resolves.toContain('catalog');
    await expect(text('public/mf-manifest.json')).rejects.toThrow();
    await expect(text('public/mf-route-css.json')).rejects.toThrow();
    await expect(text('public/static/js/container.js')).rejects.toThrow();
    await expect(text('public/static/js/container.js.gz')).rejects.toThrow();
    expect(await text('public/static/js/main.js')).toBe('hydrate()');
  });

  it('rejects a producer whose declared remote entry was not emitted', () => {
    write('mf-manifest.json', {
      exposes: [{ path: './Widget' }],
      metaData: { remoteEntry: { name: 'missing.js' } },
    });
    return expect(stage(mode)).rejects.toThrow(
      /Missing.*federation.*missing.js/,
    );
  });

  it('keeps both exposes for a zero-hydration producer with no remotes', async () => {
    const exposes = ['./Route', './Widget'];
    write(
      'topology/reference-topology.json',
      {
        shell: { kind: 'shell', path: 'apps/shell' },
        verticals: [
          { path: '.', kind: 'vertical', moduleFederation: { exposes } },
        ],
      },
      appDirectory,
    );
    const manifest = {
      name: 'website',
      remotes: [],
      metaData: {
        remoteEntry: { path: 'federation/', name: 'container.js' },
      },
      exposes: exposes.map(name => ({
        path: name,
        assets: { js: { async: [`exposed/${name.slice(2)}.js`] } },
      })),
    };
    write('mf-manifest.json', manifest);
    write('federation/container.js', 'remote');
    write('remoteEntry.js', 'stale');
    write('exposed/Route.js', 'route');
    write('exposed/Widget.js', 'widget');
    const publication = await stage(mode);
    await verifyCloudflarePublication({ outputDirectory, publication });
    expect(
      fs.readJSONSync(path.join(outputDirectory, 'public/mf-manifest.json')),
    ).toEqual(manifest);
    expect(
      fs.readJSONSync(path.join(outputDirectory, 'public/mf-route-css.json')),
    ).toEqual({
      css: ['static/css/async/child.css'],
    });
    expect(await text('public/federation/container.js')).toBe('remote');
    expect(await text('public/exposed/Route.js')).toBe('route');
    expect(await text('public/exposed/Widget.js')).toBe('widget');
    await expect(text('public/routes-manifest.json')).rejects.toThrow();
    await expect(text('public/remoteEntry.js')).rejects.toThrow();
  });

  it('resolves custom client roots and CDN resources, not links to unrelated files', async () => {
    write('route.json', specification(true));
    write(
      home.entryPath,
      '<link rel="stylesheet" href="https://cdn.example/v1/theme/site.css?v=1"><a href="/other.js">source</a><script src="/vendor.js"></script>',
    );
    write('routes-manifest.json', {
      routeAssets: { main: { assets: ['public/vendor.js'] } },
    });
    write('theme/site.css', 'body { color: red }');
    write('client/chunks/lazy.js', 'lazy()');
    write('sheets/lazy.css', 'p {}');
    write('icons/home.svg', '<svg/>');
    write('other.js', 'not an asset');
    write('public/vendor.js', 'vendor()');
    const publication = await stage(mode, {
      output: {
        assetPrefix: 'https://cdn.example/v1',
        distPath: {
          jsAsync: 'client/chunks',
          cssAsync: 'sheets',
          svg: 'icons',
        },
      },
    });
    await verifyCloudflarePublication({ outputDirectory, publication });
    for (const asset of [
      'theme/site.css',
      'client/chunks/lazy.js',
      'sheets/lazy.css',
      'icons/home.svg',
      'vendor.js',
    ])
      await expect(text(`public/${asset}`)).resolves.toBeTruthy();
    await expect(text('public/other.js')).rejects.toThrow();
    await expect(text('public/public/vendor.js')).rejects.toThrow();
  });

  it('honors publicDir, upload, exclusions and explicit declarations without a second copy', async () => {
    write('catalog/data.json', 'catalog');
    write('public/hidden/file.json', 'excluded');
    write('upload/data.map', 'app map');
    write('assets/robots.txt', 'Disallow: /', appDirectory);
    write('assets/help.html', 'help', appDirectory);
    const publication = await stage(mode, {
      server: { publicDir: ['catalog'] },
      deploy: {
        worker: {
          publicAssetExcludes: ['hidden'],
          publicAssets: [{ from: 'assets', to: '.' }],
        },
      },
    });
    expect(publication.declaredPublicAssets).toEqual(['public/help.html']);
    expect(await text('public/robots.txt')).toBe('Disallow: /');
    expect(await text('public/catalog/data.json')).toBe('catalog');
    expect(await text('public/upload/data.map')).toBe('app map');
    await expect(text('public/hidden/file.json')).rejects.toThrow();
    await verifyCloudflarePublication({ outputDirectory, publication });
    write('public/_headers', '/*\n  X-Test: ok', outputDirectory);
    await verifyCloudflarePublication({
      outputDirectory,
      publication,
      headers: '/*\n  X-Test: ok',
    });
    await expect(
      verifyCloudflarePublication({ outputDirectory, publication }),
    ).rejects.toThrow(/Unexpected.*_headers/);
  });

  it.each([
    'server/route.json',
    'server/renderer-build.json',
    'server/routes-manifest.json',
    'public/styles/site.css',
  ])('rejects substituted bytes in %s', file =>
    stage(mode).then(publication => {
      write(file, 'other build', outputDirectory);
      return expect(
        verifyCloudflarePublication({ outputDirectory, publication }),
      ).rejects.toThrow(/publication mismatch/);
    }),
  );
});

it('keeps live templates private beside successful SSG documents and rejects the mixed site in assets-only mode', async () => {
  const spec = specification();
  const live = {
    urlPath: '/app',
    entryPath: 'html/live.html',
    entryName: 'app',
    isSSR: true,
    worker: 'worker/app.js',
  };
  write('route.json', { ...spec, routes: [...spec.routes, live] });
  write(live.entryPath, '<main>live template</main>');
  write('mf-manifest.json', {
    exposes: [],
    remotes: [{ alias: 'shop' }],
  });
  write('loadable-stats.json', { names: ['app'] });
  await expect(stage('assets-only')).rejects.toThrow(/complete static/);
  const publication = await stage('worker');
  await verifyCloudflarePublication({ outputDirectory, publication });
  for (const path of [
    'mf-manifest.json',
    live.entryPath,
    'loadable-stats.json',
  ]) {
    await expect(text(`public/${path}`)).rejects.toThrow();
    await expect(text(`server/${path}`)).resolves.toBeTruthy();
  }
  expect(await text(`public/${home.entryPath}`)).toContain('Home');
  expect(await text('public/static/js/main.js')).toBe('hydrate()');
});

it('fails before a public file can replace a finalized directory index', () => {
  write('public/en/news/index.html', 'wrong page');
  return expect(stage('assets-only')).rejects.toThrow(
    /Conflicting.*custom\/post.html/,
  );
});

it('rejects renamed private inputs and reserved destinations in declared assets', async () => {
  write('assets/info.txt', 'data', appDirectory);
  for (const declaration of [
    { from: 'dist/routes-manifest.json', to: 'data.json' },
    { from: 'assets/info.txt', to: 'mf-route-css.json' },
    { from: 'assets/info.txt', to: 'renderer-build.json' },
  ]) {
    await expect(
      stage('worker', {
        deploy: { worker: { publicAssets: [declaration] } },
      }),
    ).rejects.toThrow(/reserved path/);
  }
});

it('prevents artifact and D1 phases from overwriting generated paths', async () => {
  for (const to of ['release/changes', 'Public/other', '././server/routes']) {
    expect(() =>
      getCloudflareArtifacts({
        deploy: { worker: { artifacts: [{ from: 'assets', to }] } },
      }),
    ).toThrow(/must not target generated/);
  }
  await expect(
    copyCloudflareD1Migrations(appDirectory, outputDirectory, {
      deploy: {
        worker: {
          d1Databases: [
            {
              binding: 'DB',
              databaseName: 'db',
              databaseId: 'id',
              migrationsDir: 'public/migrations',
            },
          ],
        },
      },
    }),
  ).rejects.toThrow(/must not target generated/);
});

it('does not write through a link in the staging tree', () => {
  const outside = path.join(appDirectory, 'outside');
  fs.mkdirSync(outside);
  fs.mkdirSync(outputDirectory);
  fs.symlinkSync(outside, path.join(outputDirectory, 'public'));
  return expect(stage('worker'))
    .rejects.toThrow(/Unsafe Cloudflare/)
    .then(() => {
      expect(fs.readdirSync(outside)).toEqual([]);
    });
});

it('rejects links in dist, in the path to declared assets and in staged files', async () => {
  write('assets/help.html', 'help', appDirectory);
  fs.symlinkSync(
    path.join(appDirectory, 'assets'),
    path.join(appDirectory, 'alias'),
  );
  await expect(
    stage('worker', {
      deploy: {
        worker: {
          publicAssets: [{ from: 'alias/help.html', to: 'help.html' }],
        },
      },
    }),
  ).rejects.toThrow(/symbolic links/);
  const link = path.join(distDirectory, 'public/private');
  fs.symlinkSync(path.join(distDirectory, 'renderer-build.json'), link);
  await expect(stage('worker')).rejects.toThrow(/regular file/);
  fs.unlinkSync(link);
  const publication = await stage('worker');
  fs.symlinkSync(
    path.join(outputDirectory, 'server'),
    path.join(outputDirectory, 'public/private'),
  );
  await expect(
    verifyCloudflarePublication({ outputDirectory, publication }),
  ).rejects.toThrow(/regular file/);
});
