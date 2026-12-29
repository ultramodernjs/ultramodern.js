import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  StaticDocument,
  StaticDocumentLayout,
} from '../src/deploy-output/static-documents';
import { readBrowserExecution } from '../src/release-envelope/browser-output';

let root: string;
let files: Set<string>;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-browser-output-'));
  files = new Set();
});
afterEach(async () => fs.rm(root, { force: true, recursive: true }));

async function write(file: string, value: unknown = 'run();') {
  files.add(file);
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(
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
    it('binds only the script, stylesheet and transitive local resources of a non-MF document', async () => {
      await write(
        html,
        `<link href="/${css}?v=1" rel="stylesheet"><a href="/other.js">link</a><script type=module src="/${client}"></script>`,
      );
      await write(web + client);
      await write(web + other);
      await write(
        web + css,
        '@import "theme.css"; a { background:url(../images/logo.svg#brand) }',
      );
      await write(`${web}styles/theme.css`, 'a { color: red }');
      await write(`${web}images/logo.svg`, '<svg/>');
      expect(await resolve(layout, [doc])).toEqual({
        producer: false,
        consumer: false,
        clientExecutionPaths: assets(client),
        clientAssetPaths: assets(
          client,
          css,
          'styles/theme.css',
          'images/logo.svg',
        ),
      });
      await fs.unlink(path.join(root, `${web}images/logo.svg`));
      await expect(resolve(layout, [doc])).rejects.toThrow(/logo\.svg/);
    });

    it('does not require or count unused JS on a fully script-free site', async () => {
      await write(html, '<main>readable</main>');
      await write(routeFile, {
        routeAssets: { main: { assets: [client], referenceCssAssets: [css] } },
      });
      await write(web + css, 'main {}');
      if (!cf) await write(web + client);
      expect(await resolve(layout, [{ ...doc, hydrate: false }])).toEqual({
        producer: false,
        consumer: false,
        clientExecutionPaths: [],
        clientAssetPaths: assets(css),
      });
      files.delete(web + css);
      await expect(
        resolve(layout, [{ ...doc, hydrate: false }]),
      ).rejects.toThrow(/app\.css/);
    });

    it('requires an exact entry and every expose even when none of the documents hydrate', async () => {
      await write(html, '<h1>News</h1>');
      await write(`${web}mf-manifest.json`, producer);
      const modules = assets(
        'chunks/Route.mjs',
        'chunks/Widget.mjs',
        'chunks/vendor.js',
        'federation/container.js',
      );
      for (const file of modules) await write(file);
      await write(web + css, 'h1 {}');
      await write(`${web}nested/federation/container.js`);
      await write(`${web}nested/chunks/Widget.mjs`);
      const docs = [{ ...doc, hydrate: false }];
      expect(await resolve(layout, docs)).toEqual({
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
        await expect(resolve(layout, docs)).rejects.toThrow(invalid);
        files.add(web + name);
      }
    });
  });
}

it('requires a real execution tag on every hydrated page, not a sibling or a preload', async () => {
  const sibling = {
    ...doc,
    entryName: 'other',
    entryPath: 'sibling.html',
    urlPath: '/other',
  };
  await write(client);
  await write(other);
  await write('routes-manifest.json', {
    routeAssets: { main: { assets: [client] }, other: { assets: [other] } },
  });
  await write(sibling.entryPath, `<script src="/${other}"></script>`);
  for (const markup of [
    `<link rel="modulepreload" href="/${client}">`,
    `<!-- <script src="/${client}"></script> -->`,
    `<script data-src="/${client}"></script>`,
    `<script type="application/json">"<script src='/${client}'>"</script>`,
    `<script src="/${other}"></script>`,
    `<script src="/static/js/deleted.js"></script>`,
  ]) {
    await write(doc.entryPath, markup);
    await expect(resolve('node', [sibling, doc])).rejects.toThrow(invalid);
  }
  await write(doc.entryPath, `<SCRIPT defer src='/${client}'></SCRIPT>`);
  expect((await resolve('node', [sibling, doc])).clientExecutionPaths).toEqual([
    client,
    other,
  ]);
});

it('uses the private route manifest for a live non-MF Worker and a consumer, never the public directory listing', async () => {
  await write(`public/${client}`);
  await write(`public/${other}`);
  await write('server/routes-manifest.json', routes([client, `/${client}`]));
  const expected = {
    producer: false,
    consumer: false,
    clientExecutionPaths: [`public/${client}`],
    clientAssetPaths: [`public/${client}`],
  };
  expect(await resolve('worker')).toEqual(expected);
  await write('server/mf-manifest.json', consumer);
  expect(await resolve('worker')).toEqual({ ...expected, consumer: true });
  await write('server/routes-manifest.json', routes([]));
  await expect(resolve('worker')).rejects.toThrow(invalid);
  files.delete('server/routes-manifest.json');
  await write('public/routes-manifest.json', routes([client]));
  await expect(resolve('worker')).rejects.toThrow(/mapping/);
});

it.each([
  ['auto', `/${client}`],
  ['/', client],
  ['/app/', `/app/${client}`],
  ['https://cdn.example/app/', `/app/${client}`],
  ['https://cdn.example/app/', `https://cdn.example/app/${client}`],
])('resolves %s without suffix matching %s', async (publicPath, reference) => {
  await write(client);
  await write('mf-manifest.json', {
    ...consumer,
    remotes: [],
    metaData: { ...consumer.metaData, publicPath },
  });
  await write('routes-manifest.json', routes([reference]));
  expect((await resolve('dist')).clientExecutionPaths).toEqual([client]);
});

it('rejects unsafe, foreign, server, missing and malformed references even alongside valid JS', async () => {
  await write(client);
  await write('mf-manifest.json', {
    ...consumer,
    metaData: { ...consumer.metaData, publicPath: 'https://cdn.example/app/' },
  });
  const server = [
    'bundles/main.js',
    'api/handler.js',
    'worker/main.js',
    'server/index.mjs',
    'index.js',
    'backendRemoteEntry.cjs',
  ];
  for (const file of server) await write(file);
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
    await write('routes-manifest.json', routes([client, reference]));
    await expect(resolve('node')).rejects.toThrow(invalid);
  }
});

it('rejects malformed federation metadata and misplaced private/public evidence', async () => {
  await write('public/' + client);
  await write('server/routes-manifest.json', routes([client]));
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
    await write('server/mf-manifest.json', manifest);
    await expect(resolve('worker')).rejects.toThrow(invalid);
  }
  files.delete('server/mf-manifest.json');
  await write('public/mf-manifest.json', consumer);
  await expect(resolve('worker')).rejects.toThrow(/mapping/);
});

it('does not follow a browser-named symlink to server bytes', async () => {
  await write('bundles/main.js');
  await write('routes-manifest.json', routes([client]));
  await fs.mkdir(path.join(root, 'static'));
  await fs.symlink(path.join(root, 'bundles'), path.join(root, 'static/js'));
  files.add(client);
  await expect(resolve('dist')).rejects.toThrow(invalid);
});

it('separates the real browser graph from server containers and incidental module names', async () => {
  const shared = 'static/js/runtime.js';
  const remote = 'remoteEntry.js';
  for (const file of [remote, client, shared, other, 'bundles/remoteEntry.js'])
    await write(file);
  await write('routes-manifest.json', routes([client]));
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
  await write('mf-manifest.json', manifest);
  const modules = [remote, client, shared];
  expect(await resolve('dist')).toEqual({
    producer: true,
    consumer: true,
    clientExecutionPaths: modules,
    clientAssetPaths: modules,
  });
  await write('mf-manifest.json', {
    ...manifest,
    exposes: [
      { path: './Widget', assets: { js: { sync: [`/app/${remote}`] } } },
    ],
  });
  await expect(resolve('dist')).rejects.toThrow(/missing JS for .\/Widget/);
});

it('rejects a malformed route graph or an empty entry, even with other modules on disk', async () => {
  await write(client, '');
  await write(other);
  for (const graph of [
    { routeAssets: [] },
    { routeAssets: { main: { assets: client } } },
    {
      routeAssets: { main: { assets: [other], referenceCssAssets: [client] } },
    },
    routes([client]),
  ]) {
    await write('routes-manifest.json', graph);
    await expect(resolve('node')).rejects.toThrow(invalid);
  }
});

it('resolves assets-only relative links against the published index, not the compiler template', async () => {
  await write('public/index.html', `<script src="${client}"></script>`);
  await write(`public/${client}`);
  await write(
    'public/news/item/index.html',
    '<script src="./client.js"></script>',
  );
  await write('public/news/item/client.js');
  const result = await resolve('assets-only', [
    { ...doc, urlPath: '/', entryPath: 'html/home.html' },
    doc,
  ]);
  expect(result.clientExecutionPaths).toEqual([
    'public/news/item/client.js',
    `public/${client}`,
  ]);
});
