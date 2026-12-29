import os from 'node:os';
import { fs, upath } from '@modern-js/utils';
import { Effect } from 'effect';
import {
  assertStaticCapabilities,
  assertStaticDocumentUrls,
} from '../../src/cloudflare/static-capabilities';
import type {
  CloudflareAppContext,
  CloudflareModernConfig,
} from '../../src/cloudflare/types';
import { reactReleaseUi } from '../renderer-release-fixture';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

let context: CloudflareAppContext;
const home = { entryName: 'main', urlPath: '/', entryPath: 'index.html' };
const page = { isSPA: true, isSSG: true, isSSR: false };
const logo = {
  urlPath: '/images/logo.svg',
  entryPath: 'public/images/logo.svg',
  isSPA: true,
  isSSR: false,
};
const check = (config: CloudflareModernConfig = {}) =>
  assertStaticCapabilities(context, config);
function write(file: string, value: unknown) {
  const target = path.join(context.distDirectory, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}
function build(
  expected = [home],
  extraRoutes: object[] = [],
  change: object = {},
  finalization: object = {},
) {
  for (const doc of expected) write(doc.entryPath, `<h1>${doc.urlPath}</h1>`);
  write('route.json', {
    routes: [
      ...expected.map(doc => ({ ...doc, ...page, ...change })),
      ...extraRoutes,
    ],
    ssg: { version: 1, expected, skipped: [], unresolved: [], ...finalization },
  });
}
const i18n = (localeDetection: object) => ({
  name: '@modern-js/plugin-i18n/server',
  options: { localeDetection: { languages: ['en', 'cs'], ...localeDetection } },
});
const buildId = 'c'.repeat(64);
const ui = reactReleaseUi(buildId, 'website');
const renderer = (nativeDocuments: boolean) => ({
  schema: 'ultramodern-renderer-build',
  version: 2,
  buildId,
  renderer: 'react',
  profile: ui.rendererProfile,
  worker: { nativeDocuments, rsc: true },
  entries: { main: ui.rendererIdentity },
});

beforeEach(() => {
  const appDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-static-'));
  context = {
    apiOnly: false,
    appDirectory,
    distDirectory: path.join(appDirectory, 'dist'),
    serverPlugins: [],
  };
  build();
});
afterEach(() =>
  fs.rmSync(context.appDirectory, { recursive: true, force: true }),
);

it('allows a standalone hydrated SSG and literal, nested, dotted and encoded directory URLs', () => {
  build([
    home,
    { ...home, urlPath: '/en/v1.2', entryPath: 'editions/version.html' },
    { ...home, urlPath: '/post.html', entryPath: 'articles/post.html' },
    { ...home, urlPath: '/café', entryPath: 'caf%C3%A9/index.html' },
    { ...home, urlPath: '/a%20b', entryPath: 'space.htm' },
  ]);
  context.serverPlugins = [{ name: '@modern-js/app-tools/server-plugin' }];
  return expect(check()).resolves.toBeUndefined();
});

it('keeps React prerender inputs, generated UI-only defaults, browser exposes and public files legal', () => {
  const post = { ...home, urlPath: '/en/blog/hello', entryPath: 'post.html' };
  build([home, post], [logo], { hydrate: false });
  write(logo.entryPath, '<svg/>');
  write('bundles/main.js', 'prerender()');
  write('bundles/main-server-loaders.js', 'export const routes = []');
  write('server/ssg-templates/index.html', '<div id="root"></div>');
  write('renderer-build.json', renderer(false));
  write('mf-manifest.json', {
    exposes: [{ path: './Route' }, { path: './Widget' }],
    remotes: [],
  });
  context.serverRoutes = [
    {
      ...home,
      isSSR: false,
      isSPA: true,
      worker: undefined,
      bundle: undefined,
    },
    logo,
  ];
  context.resolveServerCompileSourceDirs = () => [];
  context.serverPlugins = [
    { name: '@modern-js/ultramodern-app-tools/server-plugin' },
    {
      name: '/node_modules/@bleedingdev/modern-js-ultramodern-app-tools/dist/cjs/renderers/react/build-metadata-server.js',
      options: { entries: { main: ui.rendererIdentity } },
    },
    i18n({ localePathRedirect: false }),
  ];
  return expect(
    check({
      bff: { requestId: 'website' },
      server: {
        baseUrl: '/',
        port: 8080,
        ssrByEntries: { main: false },
        publicDir: ['./locales', './assets'],
        routes: { main: { route: '/', resHeaders: {} } },
        telemetry: { enabled: true, failLoudStartup: false },
      },
      deploy: {
        worker: {
          mode: 'assets-only',
          ssr: false,
          name: 'website',
          compatibilityDate: '2026-06-02',
          services: [],
          publicAssets: [{ from: 'assets', to: '.' }],
        },
      },
    }),
  ).resolves.toBeUndefined();
});

it('requires finalized evidence and all of the actual document bytes', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      write('route.json', { routes: [{ ...home, ...page }] });
      yield* Effect.promise(() =>
        expect(check()).rejects.toThrow('route.json.ssg'),
      );
      build(
        [],
        [],
        {},
        { unresolved: [{ entryName: 'main', urlPath: '/:id' }] },
      );
      yield* Effect.promise(() =>
        expect(check()).rejects.toThrow('unresolved'),
      );
      build();
      fs.unlinkSync(path.join(context.distDirectory, home.entryPath));
      yield* Effect.promise(() =>
        expect(check()).rejects.toThrow('index.html'),
      );
    }),
  ));

it.each([
  { isSSR: true, entryName: 'live', bundle: 'bundles/live.js' },
  { isApi: true },
  { isSPA: true, entryName: 'fallback' },
])('refuses mixed live routes: %j', live => {
  build([home], [{ ...live, urlPath: '/live', entryPath: '' }]);
  return expect(check()).rejects.toThrow('live routes');
});

it.each([
  ['routeDataWorker', 'worker/main-server-loaders.js'],
  ['loader', 'loadProduct'],
  ['responseHeaders', { 'X-Region': 'eu' }],
] as const)('does not drop a finalized route’s %s', (field, value) => {
  build([home], [], { [field]: value });
  return expect(check()).rejects.toThrow(field);
});

it.each([
  ['/index', '/'],
  ['/en/index', '/en'],
  ['/post.html', '/post'],
  ['/caf%C3%A9', '/café'],
  ['/%65n', '/'],
  ['/items/:id', '/'],
])(
  'refuses an ambiguous or non-literal document at %s with %s',
  (urlPath, other) => {
    build([
      { ...home, urlPath },
      { ...home, urlPath: other, entryPath: 'other.html' },
    ]);
    return expect(check()).rejects.toThrow(/URL|unsafe path/);
  },
);

it('does not claim static hosting for a missing or remapped public file', () => {
  build([home], [logo]);
  return expect(check())
    .rejects.toThrow('public route')
    .then(() => {
      write(logo.entryPath, '<svg/>');
      build([home], [{ ...logo, urlPath: '/alias.svg' }]);
      return expect(check()).rejects.toThrow('/alias.svg');
    });
});

it('checks the actual staged paths, not the original HTML names', () => {
  const document = { ...home, urlPath: '/en', hydrate: false };
  const paths = new Set(['public/en/index.html', 'public/fr.html']);
  expect(() =>
    assertStaticDocumentUrls([document], paths.keys()),
  ).not.toThrow();
  paths.delete('public/en/index.html');
  expect(() => assertStaticDocumentUrls([document], paths)).toThrow(
    'missing document /en',
  );
});

it.each([
  ['/en', 'public/en.html'],
  ['/en', 'public/en'],
  ['/en/index', 'public/en/index.html'],
  ['/en/index.html', 'public/en.html'],
  ['/en.html', 'public/en/index.html'],
  ['/a%20b', 'public/a b.html'],
])('rejects a projected %s shadowed by %s', (urlPath, shadow) => {
  const document = { ...home, urlPath, hydrate: true };
  const paths = [`public${decodeURIComponent(urlPath)}/index.html`, shadow];
  expect(() => assertStaticDocumentUrls([document], paths)).toThrow(shadow);
});

it('compares the current deploy mounts against the finalized application', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      context.serverRoutes = [{ ...home, urlPath: '/renamed' }];
      yield* Effect.promise(() => expect(check()).rejects.toThrow('/renamed'));
      context.serverRoutes = [{ ...home, isApi: true }];
      yield* Effect.promise(() => expect(check()).rejects.toThrow('live'));
      context.serverRoutes = [
        { ...home, responseHeaders: { Vary: 'Accept-Language' } },
      ];
      yield* Effect.promise(() =>
        expect(check()).rejects.toThrow('responseHeaders'),
      );
      context.serverRoutes = [{ ...home, bundle: 'bundles/main.js' }];
      yield* Effect.promise(() => expect(check()).rejects.toThrow('bundle'));
    }),
  ));

it('uses entry-specific locale redirect policy, including every registered detector', () => {
  context.serverPlugins = [
    i18n({
      localePathRedirect: true,
      localeDetectionByEntry: { main: { localePathRedirect: false } },
    }),
  ];
  return expect(check())
    .resolves.toBeUndefined()
    .then(() => {
      context.serverPlugins.push(
        i18n({
          localePathRedirect: false,
          localeDetectionByEntry: { main: { localePathRedirect: true } },
        }),
      );
      return expect(check()).rejects.toThrow('localePathRedirect');
    });
});

it.each([
  { name: '@module-federation/modern-js-v3/data-fetch-server-plugin' },
  { name: '@module-federation/modern-js-v3/server', options: { api: true } },
  { name: '@module-federation/modern-js-v3/server', includeEntries: ['api'] },
])('rejects request-time federation plugins and extensions: %j', plugin => {
  context.serverPlugins = [plugin];
  return expect(check()).rejects.toThrow(`server plugin ${plugin.name}`);
});

it('rejects custom server effects without executing their implementation', () => {
  context.serverPlugins = [{ name: '/app/server/middleware.js' }];
  return expect(check())
    .rejects.toThrow('middleware.js')
    .then(() => {
      context.serverPlugins = [];
      context.resolveServerCompileSourceDirs = () => ['/app/server'];
      return expect(check()).rejects.toThrow('middleware');
    });
});

it('requires a Worker for a native document renderer, not merely an RSC-capable adapter', () => {
  write('renderer-build.json', renderer(true));
  return expect(check()).rejects.toThrow('native renderer');
});

it('rejects an API-only context even with a complete stale site', () => {
  context.apiOnly = true;
  return expect(check()).rejects.toThrow('API-only');
});

const settings: [string, CloudflareModernConfig][] = [
  ['bff', { bff: { prefix: '/api' } }],
  ['bff', { bff: { runtimeFramework: 'hono' } }],
  ['bff', { bff: { effect: { entry: 'api/index.ts' } } }],
  ['server.ssr', { server: { ssr: true } }],
  [
    'server.ssrByEntries',
    { server: { ssrByEntries: { main: { mode: 'stream' } } } },
  ],
  ['server.ssrByRouteIds', { server: { ssrByRouteIds: ['account'] } }],
  ['server.rsc', { server: { rsc: {} } }],
  [
    'server.telemetry.exporters',
    { server: { telemetry: { exporters: { otlp: { enabled: true } } } } },
  ],
  [
    'server.telemetry.health',
    { server: { telemetry: { enabled: true, health: { enabled: true } } } },
  ],
  [
    'server.routes.main.disableSpa',
    { server: { routes: { main: { disableSpa: true } } } },
  ],
  [
    'server.routes.main.resHeaders',
    {
      server: {
        routes: { main: { route: ['/'], resHeaders: { Vary: 'Cookie' } } },
      },
    },
  ],
  [
    'deploy.worker.d1Databases',
    {
      deploy: {
        worker: {
          d1Databases: [
            { binding: 'DB', databaseId: 'id', databaseName: 'site' },
          ],
        },
      },
    },
  ],
  [
    'deploy.worker.vpcServices',
    {
      deploy: {
        worker: { vpcServices: [{ binding: 'ORIGIN', serviceId: 'id' }] },
      },
    },
  ],
  [
    'deploy.worker.services',
    { deploy: { worker: { services: [{ binding: 'API', service: 'api' }] } } },
  ],
  [
    'deploy.worker.services',
    {
      deploy: {
        worker: {
          services: [
            {
              binding: 'REMOTE',
              service: 'other',
              fragments: [
                {
                  expose: './Widget',
                  path: '/widget',
                  remote: 'other',
                  boundaryId: 'other',
                },
              ],
            },
          ],
        },
      },
    },
  ],
  [
    'deploy.worker.artifacts',
    { deploy: { worker: { artifacts: [{ from: 'data', to: 'data' }] } } },
  ],
  [
    'deploy.worker.federation.contextProfiles',
    { deploy: { worker: { federation: { contextProfiles: ['./profile'] } } } },
  ],
];
it.each(settings)('rejects request-time setting %s', (field, config) =>
  expect(check(config)).rejects.toThrow(field),
);

it.each([
  'worker/main.js',
  'worker/main-server-loaders.js',
  'worker/__modern_bff_effect.js',
  'worker/native-renderer.json',
  'server/modern.server.js',
  'server/cache.js',
  'api/handlers/orders.js',
  'backend-mf-manifest.json',
  'backendRemoteEntry.cjs',
])('rejects live build output %s even with no live route left', file => {
  write(file, 'server-only');
  return expect(check()).rejects.toThrow(file);
});
