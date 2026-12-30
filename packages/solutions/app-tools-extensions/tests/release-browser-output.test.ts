import os from 'node:os';
import { fs, upath } from '@modern-js/utils';
import { Effect } from 'effect';
import type {
  StaticDocument,
  StaticDocumentLayout,
} from '../src/deploy-output/static-documents';
import { readBrowserExecution } from '../src/release-envelope/browser-output';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

let root: string;
let files: Set<string>;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-browser-output-'));
  files = new Set();
});
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

function write(file: string, value: unknown = 'run();') {
  files.add(file);
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}
const resolve = (
  layout: StaticDocumentLayout,
  documents: readonly StaticDocument[] = [],
) =>
  readBrowserExecution({
    root,
    layout,
    files: [...files],
    documents,
    staticOnly: documents.length > 0,
  });
const client = 'static/js/main.js';
const other = 'static/js/other.js';
const css = 'styles/app.css';
const doc = {
  entryName: 'main',
  urlPath: '/news/item',
  entryPath: 'custom/story.html',
  hydrate: true,
};
const routes = (assets: unknown[]) => ({ routeAssets: { main: { assets } } });
const consumer = {
  exposes: [],
  remotes: [
    {
      alias: 'shop',
      moduleName: 'Widget',
      federationContainerName: 'shop',
      entry: 'https://shop.example/mf-manifest.json',
    },
  ],
  metaData: {
    publicPath: 'auto',
    remoteEntry: { name: '', path: '', type: 'global' },
  },
};
const producer = {
  remotes: [],
  metaData: {
    publicPath: '/',
    remoteEntry: { name: 'container.js', path: 'federation/', type: 'module' },
  },
  exposes: ['Route', 'Widget'].map(name => ({
    path: `./${name}`,
    assets: {
      js: { sync: ['chunks/vendor.js'], async: [`chunks/${name}.mjs`] },
      css: { sync: [css] },
    },
  })),
};
const invalid = /UI\/client manifest references no compiled execution module/u;

for (const layout of ['dist', 'node', 'worker', 'assets-only'] as const) {
  const cf = layout === 'worker' || layout === 'assets-only';
  const web = cf ? 'public/' : '';
  const internal = cf ? 'server/' : '';
  const html =
    web + (layout === 'assets-only' ? 'news/item/index.html' : doc.entryPath);
  const routeFile = `${internal}routes-manifest.json`;
  const assets = (...names: string[]) =>
    names.map(name => web + name).sort((a, b) => a.localeCompare(b));

  describe(`${layout} browser references`, () => {
    it('binds only the script, stylesheet and transitive local resources of a non-MF document', () => {
      write(
        html,
        `<link href="/${css}?v=1" rel="stylesheet"><a href="/other.js">link</a><script type=module src="/${client}"></script>`,
      );
      write(web + client);
      write(web + other);
      write(
        web + css,
        '@import "theme.css"; a { background:url(../images/logo.svg#brand) }',
      );
      write(`${web}styles/theme.css`, 'a { color: red }');
      write(`${web}images/logo.svg`, '<svg/>');
      return expect(resolve(layout, [doc]))
        .resolves.toEqual({
          producer: false,
          consumer: false,
          clientExecutionPaths: assets(client),
          clientAssetPaths: assets(
            client,
            css,
            'styles/theme.css',
            'images/logo.svg',
          ),
        })
        .then(() => {
          fs.unlinkSync(path.join(root, `${web}images/logo.svg`));
          return expect(resolve(layout, [doc])).rejects.toThrow(/logo\.svg/);
        });
    });

    it('does not require or count unused JS on a fully script-free site', () => {
      write(html, '<main>readable</main>');
      write(routeFile, {
        routeAssets: { main: { assets: [client], referenceCssAssets: [css] } },
      });
      write(web + css, 'main {}');
      if (!cf) write(web + client);
      return expect(resolve(layout, [{ ...doc, hydrate: false }]))
        .resolves.toEqual({
          producer: false,
          consumer: false,
          clientExecutionPaths: [],
          clientAssetPaths: assets(css),
        })
        .then(() => {
          files.delete(web + css);
          return expect(
            resolve(layout, [{ ...doc, hydrate: false }]),
          ).rejects.toThrow(/app\.css/);
        });
    });

    it('requires an exact entry and every expose even when none of the documents hydrate', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          write(html, '<h1>News</h1>');
          write(`${web}mf-manifest.json`, producer);
          const modules = assets(
            'chunks/Route.mjs',
            'chunks/Widget.mjs',
            'chunks/vendor.js',
            'federation/container.js',
          );
          for (const file of modules) write(file);
          write(web + css, 'h1 {}');
          write(`${web}nested/federation/container.js`);
          write(`${web}nested/chunks/Widget.mjs`);
          const docs = [{ ...doc, hydrate: false }];
          expect(yield* Effect.promise(() => resolve(layout, docs))).toEqual({
            producer: true,
            consumer: false,
            clientExecutionPaths: modules,
            clientAssetPaths: [...modules, web + css],
          });
          for (const name of [
            'federation/container.js',
            'chunks/Widget.mjs',
            css,
          ]) {
            files.delete(web + name);
            yield* Effect.promise(() =>
              expect(resolve(layout, docs)).rejects.toThrow(invalid),
            );
            files.add(web + name);
          }
        }),
      ));
  });
}

it('requires a real execution tag on every hydrated page, not a sibling or a preload', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sibling = {
        ...doc,
        entryName: 'other',
        entryPath: 'sibling.html',
        urlPath: '/other',
      };
      write(client);
      write(other);
      write('routes-manifest.json', {
        routeAssets: { main: { assets: [client] }, other: { assets: [other] } },
      });
      write(sibling.entryPath, `<script src="/${other}"></script>`);
      for (const markup of [
        `<link rel="modulepreload" href="/${client}">`,
        `<!-- <script src="/${client}"></script> -->`,
        `<script data-src="/${client}"></script>`,
        `<script type="application/json">"<script src='/${client}'>"</script>`,
        `<script src="/${other}"></script>`,
        `<script src="/static/js/deleted.js"></script>`,
      ]) {
        write(doc.entryPath, markup);
        yield* Effect.promise(() =>
          expect(resolve('node', [sibling, doc])).rejects.toThrow(invalid),
        );
      }
      write(doc.entryPath, `<SCRIPT defer src='/${client}'></SCRIPT>`);
      expect(
        (yield* Effect.promise(() => resolve('node', [sibling, doc])))
          .clientExecutionPaths,
      ).toEqual([client, other]);
    }),
  ));

it('uses the private route manifest for a live non-MF Worker and a consumer, never the public directory listing', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      write(`public/${client}`);
      write(`public/${other}`);
      write('server/routes-manifest.json', routes([client, `/${client}`]));
      const expected = {
        producer: false,
        consumer: false,
        clientExecutionPaths: [`public/${client}`],
        clientAssetPaths: [`public/${client}`],
      };
      expect(yield* Effect.promise(() => resolve('worker'))).toEqual(expected);
      write('server/mf-manifest.json', consumer);
      expect(yield* Effect.promise(() => resolve('worker'))).toEqual({
        ...expected,
        consumer: true,
      });
      write('server/routes-manifest.json', routes([]));
      yield* Effect.promise(() =>
        expect(resolve('worker')).rejects.toThrow(invalid),
      );
      files.delete('server/routes-manifest.json');
      write('public/routes-manifest.json', routes([client]));
      yield* Effect.promise(() =>
        expect(resolve('worker')).rejects.toThrow(/mapping/),
      );
    }),
  ));

it.each([
  ['dist', 'renderer-assets.json', 'ultramodern-renderer-assets', ''],
  ['node', 'renderer-assets.json', 'ultramodern-renderer-assets', ''],
  [
    'worker',
    'server/worker/native-renderer.json',
    'ultramodern-native-worker-resources',
    'public/',
  ],
] as const)(
  'binds the client assets a native renderer declares in %s output',
  (layout, file, schema, web) => {
    const manifest = (...hrefs: string[]) => ({
      schema,
      version: 1,
      entries: {
        main: {
          assets: Array.from(hrefs, href => ({
            kind: /\.css$/u.test(href) ? 'stylesheet' : 'script',
            href,
          })),
        },
      },
    });
    write(web + client);
    write(web + other);
    write(web + css, 'main {}');
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          expect(resolve(layout)).rejects.toThrow(/routes-manifest\.json/),
        );
        write(file, manifest(`/${client}`, `/${css}`));
        const standalone = yield* Effect.promise(() => resolve(layout));
        expect(standalone).toEqual({
          producer: false,
          consumer: false,
          clientExecutionPaths: [web + client],
          clientAssetPaths: [web + client, web + css],
        });
        // Solid and Octane containers are ES modules, also when nothing is
        // exposed and the manifest names no container.
        const federated = (remoteEntry: object) => ({
          ...consumer,
          metaData: { ...consumer.metaData, remoteEntry },
        });
        const manifestPath = `${layout === 'worker' ? 'server/' : ''}mf-manifest.json`;
        write(manifestPath, federated({ name: '', path: '', type: 'module' }));
        const host = yield* Effect.promise(() => resolve(layout));
        expect(host).toMatchObject({
          producer: false,
          consumer: true,
        });
        for (const remoteEntry of [
          { name: 'remoteEntry.js', path: '', type: 'module' },
          { name: '', path: '', type: 'commonjs-module' },
        ]) {
          write(manifestPath, federated(remoteEntry));
          yield* Effect.promise(() =>
            expect(resolve(layout)).rejects.toThrow(/empty remoteEntry/),
          );
        }
        files.delete(manifestPath);
        for (const invalidManifest of [
          { ...manifest(`/${client}`), schema: 'unknown' },
          manifest(`/${css}`),
          manifest('/static/js/missing.js'),
          manifest('/server/index.js'),
        ]) {
          write(file, invalidManifest);
          yield* Effect.promise(() =>
            expect(resolve(layout)).rejects.toThrow(invalid),
          );
        }
      }),
    );
  },
);

it.each([
  ['auto', `/${client}`],
  ['/', client],
  ['/app/', `/app/${client}`],
  ['https://cdn.example/app/', `/app/${client}`],
  ['https://cdn.example/app/', `https://cdn.example/app/${client}`],
])('resolves %s without suffix matching %s', (publicPath, reference) => {
  write(client);
  write('mf-manifest.json', {
    ...consumer,
    remotes: [],
    metaData: { ...consumer.metaData, publicPath },
  });
  write('routes-manifest.json', routes([reference]));
  return resolve('dist').then(value => {
    expect(value.clientExecutionPaths).toEqual([client]);
  });
});

it('rejects unsafe, foreign, server, missing and malformed references even alongside valid JS', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      write(client);
      write('mf-manifest.json', {
        ...consumer,
        metaData: {
          ...consumer.metaData,
          publicPath: 'https://cdn.example/app/',
        },
      });
      const server = [
        'bundles/main.js',
        'api/handler.js',
        'worker/main.js',
        'server/index.mjs',
        'index.js',
        'backendRemoteEntry.cjs',
      ];
      for (const file of server) write(file);
      for (const reference of [
        ...server,
        1,
        'main.js',
        'missing.css',
        '../static/js/main.js',
        '%2e%2e/static/js/main.js',
        '//cdn.example/app/main.js',
        `https://cdn.example/app/../app/${client}`,
        `https://other.example/app/${client}`,
      ]) {
        write('routes-manifest.json', routes([client, reference]));
        yield* Effect.promise(() =>
          expect(resolve('node')).rejects.toThrow(invalid),
        );
      }
    }),
  ));

it('rejects malformed federation metadata and misplaced private/public evidence', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      write('public/' + client);
      write('server/routes-manifest.json', routes([client]));
      for (const manifest of [
        { ...consumer, exposes: undefined },
        { ...consumer, remotes: undefined },
        { ...consumer, remotes: [{ alias: 'shop' }] },
        {
          ...consumer,
          metaData: { publicPath: '/', remoteEntry: { name: '', path: '' } },
        },
        {
          ...consumer,
          metaData: {
            ...consumer.metaData,
            publicPath: 'https://user@cdn.example/',
          },
        },
        { ...producer, exposes: [{ path: './Widget' }] },
        {
          ...producer,
          exposes: [{ path: './Widget', assets: { js: { sync: [] } } }],
        },
        producer,
      ]) {
        write('server/mf-manifest.json', manifest);
        yield* Effect.promise(() =>
          expect(resolve('worker')).rejects.toThrow(invalid),
        );
      }
      files.delete('server/mf-manifest.json');
      write('public/mf-manifest.json', consumer);
      yield* Effect.promise(() =>
        expect(resolve('worker')).rejects.toThrow(/mapping/),
      );
    }),
  ));

it('does not follow a browser-named symlink to server bytes', () => {
  write('bundles/main.js');
  write('routes-manifest.json', routes([client]));
  fs.mkdirSync(path.join(root, 'static'));
  fs.symlinkSync(path.join(root, 'bundles'), path.join(root, 'static/js'));
  files.add(client);
  return expect(resolve('dist')).rejects.toThrow(invalid);
});

it('separates the real browser graph from server containers and incidental module names', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const shared = 'static/js/runtime.js';
      const remote = 'remoteEntry.js';
      for (const file of [
        remote,
        client,
        shared,
        other,
        'bundles/remoteEntry.js',
      ])
        write(file);
      write('routes-manifest.json', routes([client]));
      const manifest = {
        ...consumer,
        name: other,
        metaData: {
          publicPath: 'https://cdn.example/app/',
          remoteEntry: { name: remote, path: '', type: 'global' },
          ssrRemoteEntry: {
            name: 'remoteEntry.js',
            path: 'bundles/',
            type: 'commonjs-module',
          },
        },
        shared: [{ assets: { js: { async: [shared] } } }],
        exposes: [{ path: './Widget', assets: { js: { sync: [client] } } }],
      };
      write('mf-manifest.json', manifest);
      const modules = [remote, client, shared];
      expect(yield* Effect.promise(() => resolve('dist'))).toEqual({
        producer: true,
        consumer: true,
        clientExecutionPaths: modules,
        clientAssetPaths: modules,
      });
      write('mf-manifest.json', {
        ...manifest,
        exposes: [
          { path: './Widget', assets: { js: { sync: [`/app/${remote}`] } } },
        ],
      });
      yield* Effect.promise(() =>
        expect(resolve('dist')).rejects.toThrow(/missing JS for .\/Widget/),
      );
    }),
  ));

it('rejects a malformed route graph or an empty entry, even with other modules on disk', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      write(client, '');
      write(other);
      for (const graph of [
        { routeAssets: [] },
        { routeAssets: { main: { assets: client } } },
        {
          routeAssets: {
            main: { assets: [other], referenceCssAssets: [client] },
          },
        },
        routes([client]),
      ]) {
        write('routes-manifest.json', graph);
        yield* Effect.promise(() =>
          expect(resolve('node')).rejects.toThrow(invalid),
        );
      }
    }),
  ));

it('resolves assets-only relative links against the published index, not the compiler template', () => {
  write('public/index.html', `<script src="${client}"></script>`);
  write(`public/${client}`);
  write('public/news/item/index.html', '<script src="./client.js"></script>');
  write('public/news/item/client.js');
  return resolve('assets-only', [
    { ...doc, urlPath: '/', entryPath: 'html/home.html' },
    doc,
  ]).then(result => {
    expect(result.clientExecutionPaths).toEqual([
      'public/news/item/client.js',
      `public/${client}`,
    ]);
  });
});
