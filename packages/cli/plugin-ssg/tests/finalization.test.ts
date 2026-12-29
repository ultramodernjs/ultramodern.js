import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ServerRoute,
  SSGConfig,
  SSGMultiEntryOptions,
} from '@modern-js/types';
import { ssgPlugin } from '../src';
import { readJSONSpec, writeJSONSpec } from '../src/libs/util';
import { createServer } from '../src/server';
import type { AgreedRoute } from '../src/types';

rstest.mock('../src/server', () => ({ createServer: rstest.fn() }));
const render = rstest.mocked(createServer);
const main = {
  entryName: 'main',
  urlPath: '/',
  entryPath: 'html/main/index.html',
  isSPA: true,
  isSSR: false,
  bundle: 'bundles/main.js',
  worker: 'worker/main.js',
  isStream: true,
  isRSC: true,
  responseHeaders: { 'x-site': 'docs' },
};
let dist: string;

beforeEach(() => {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-ssg-'));
  render.mockReset();
});
afterEach(() => fs.rmSync(dist, { recursive: true, force: true }));

function setup(
  ssg: SSGConfig,
  agreed?: AgreedRoute[],
  routes: ServerRoute[] = [main],
  entryNames = [main.entryName],
  server: { baseUrl?: string[] } = {},
  ssgByEntries?: SSGMultiEntryOptions,
) {
  const plugin = ssgPlugin();
  const entrypoint = { entryName: main.entryName };
  const output = { ssg, ssgByEntries };
  let build!: () => Promise<void>;
  writeJSONSpec(dist, { routes });
  plugin.setup!({
    getAppContext: () => ({
      distDirectory: dist,
      serverRoutes: routes,
      entrypoints: entryNames.map(entryName => ({ entryName })),
    }),
    getNormalizedConfig: () => ({ output, server }),
    modifyFileSystemRoutes(handler: (input: object) => void) {
      if (agreed !== undefined)
        handler({
          entrypoint,
          routes: agreed.map(route => ({ _component: 'page', ...route })),
        });
    },
    onAfterBuild(handler: () => Promise<void>) {
      build = handler;
    },
  } as unknown as Parameters<NonNullable<typeof plugin.setup>>[0]);
  return { build, output };
}

it('plans slashless document keys for automatically discovered localized routes', async () => {
  const { build } = setup(true, [
    { path: '/' },
    { path: '/en/' },
    { path: '/blog/hello/' },
    { path: '/en/blog/hello/' },
  ]);
  render.mockImplementation(async (_, targets) =>
    targets.map(route => route.urlPath),
  );
  await build();
  const { routes, ssg } = readJSONSpec(dist);
  const expected = ['/', '/en', '/blog/hello', '/en/blog/hello'].map(
    urlPath => ({
      entryName: 'main',
      urlPath,
      entryPath: path.posix.join('html/main', urlPath, 'index.html'),
    }),
  );
  expect(ssg).toEqual({ version: 1, expected, skipped: [], unresolved: [] });
  expect(routes).toHaveLength(expected.length);
  expect(routes.every(route => route.hydrate === true)).toBe(true);
  for (const { urlPath, entryPath } of expected) {
    expect(fs.readFileSync(path.join(dist, entryPath), 'utf8')).toBe(urlPath);
  }
});

it('renders a non-router entry at its original asset with object options and no listed routes', async () => {
  const entry = { ...main, urlPath: '/docs', entryPath: 'html/docs.html' };
  const headers = { 'x-language': 'cs' };
  const { build } = setup({ hydrate: false, headers }, undefined, [entry]);
  render.mockResolvedValue(['Documentation']);
  await build();
  expect(render.mock.calls[0]?.[1]).toEqual([
    { ...entry, output: entry.entryPath, headers, hydrate: false },
  ]);
  expect(readJSONSpec(dist).routes).toMatchObject([
    {
      urlPath: '/docs',
      entryPath: 'html/docs.html',
      isSSG: true,
      hydrate: false,
    },
  ]);
});

it('resolves a factory once per mount and inherits it on every discovered page', async () => {
  const factory = rstest.fn(
    (_name: string, { baseUrl }: { baseUrl?: string | string[] }) => ({
      hydrate: baseUrl !== '/shop/',
    }),
  );
  const { build } = setup(
    { hydrate: false },
    [{ path: '/' }, { path: '/about' }],
    [main, { ...main, urlPath: '/shop', entryPath: 'html/shop/index.html' }],
    ['main'],
    { baseUrl: ['/', '/shop/'] },
    { main: factory },
  );
  render.mockImplementation(async (_, targets) =>
    targets.map(route => route.urlPath),
  );
  await build();
  expect(factory.mock.calls).toEqual([
    ['main', { baseUrl: '/' }],
    ['main', { baseUrl: '/shop/' }],
  ]);
  const policies = readJSONSpec(dist).routes.map(({ urlPath, hydrate }) => [
    urlPath,
    hydrate,
  ]);
  expect(policies).toEqual([
    ['/', true],
    ['/shop', false],
    ['/about', true],
    ['/shop/about', false],
  ]);
});

it('publishes exactly written documents, without changing API, file or other SSR dispatch', async () => {
  const live = {
    ...main,
    entryName: 'live',
    urlPath: '/live',
    entryPath: 'live.html',
    isSSR: true,
  };
  const api = {
    urlPath: '/api',
    isApi: true,
    isSPA: true,
    entryName: 'main',
    entryPath: '',
  };
  const file = {
    urlPath: '/logo.svg',
    isSPA: true,
    entryPath: 'public/logo.svg',
  };
  const { build } = setup(
    {
      hydrate: false,
      routes: [
        '/',
        '/en/',
        {
          url: '/en/news/',
          output: './custom/news.html',
          headers: { lang: 'en' },
          hydrate: true,
        },
        '/missing/',
      ],
    },
    undefined,
    [main, live, api, file],
  );
  render.mockResolvedValue(['Home', 'English', 'News', undefined]);
  await build();
  const expected = [
    { entryName: 'main', urlPath: '/', entryPath: main.entryPath },
    { entryName: 'main', urlPath: '/en', entryPath: 'html/main/en/index.html' },
    { entryName: 'main', urlPath: '/en/news', entryPath: 'custom/news.html' },
    {
      entryName: 'main',
      urlPath: '/missing',
      entryPath: 'html/main/missing/index.html',
    },
  ];
  const { routes, ssg } = readJSONSpec(dist);
  expect(ssg).toEqual({
    version: 1,
    expected,
    skipped: [{ entryName: 'main', urlPath: '/missing' }],
    unresolved: [],
  });
  expect(routes.filter(route => route.isSSG)).toEqual(
    expected.slice(0, 3).map(document => ({
      ...document,
      isSPA: true,
      isSSG: true,
      isSSR: false,
      hydrate: document.urlPath === '/en/news',
      responseHeaders: main.responseHeaders,
    })),
  );
  expect(routes.filter(route => route.isSSG !== true)).toEqual([
    live,
    api,
    file,
  ]);
  expect(fs.readFileSync(path.join(dist, 'custom/news.html'), 'utf8')).toBe(
    'News',
  );
  expect(fs.existsSync(path.join(dist, 'html/main/missing/index.html'))).toBe(
    false,
  );
});

it('records only unexpanded dynamic patterns, not finite generators, explicit paths or excluded pages', async () => {
  fs.mkdirSync(path.join(dist, 'bundles'));
  fs.writeFileSync(
    path.join(dist, 'bundles/main-server-loaders.js'),
    `
    exports.ssgParams = {
      posts: () => [{ slug: 'chosen' }, { slug: 'release.v1' }],
      none: () => [],
    };
  `,
  );
  const { build } = setup(
    {
      routes: [
        {
          url: '/post/chosen/',
          output: 'preview.html',
          headers: { variant: 'preview' },
          hydrate: false,
        },
        '/user/one/',
      ],
    },
    [
      { path: '/post/:slug', id: 'posts', ssgParams: './post.data.ts' },
      { path: '/empty/:id', id: 'none', ssgParams: './empty.data.ts' },
      { path: '/user/:id' },
      { path: '/private/*' },
      { path: '/excluded' },
    ],
  );
  render.mockImplementation(async (_, targets) =>
    targets.map(route => route.headers?.['variant'] ?? route.urlPath),
  );
  await build();
  expect(readJSONSpec(dist).ssg).toEqual({
    version: 1,
    expected: [
      { entryName: 'main', urlPath: '/post/chosen', entryPath: 'preview.html' },
      {
        entryName: 'main',
        urlPath: '/user/one',
        entryPath: 'html/main/user/one/index.html',
      },
      {
        entryName: 'main',
        urlPath: '/post/release.v1',
        entryPath: 'html/main/post/release.v1/index.html',
      },
    ],
    skipped: [],
    unresolved: [{ entryName: 'main', urlPath: '/private/*' }],
  });
  expect(fs.readFileSync(path.join(dist, 'preview.html'), 'utf8')).toBe(
    'preview',
  );
  expect(render.mock.calls[0]?.[1].map(route => route.hydrate)).toEqual([
    false,
    true,
    true,
  ]);
});

it('applies pattern options only to its finite expansion and keeps concrete overrides', async () => {
  fs.mkdirSync(path.join(dist, 'bundles'));
  fs.writeFileSync(
    path.join(dist, 'bundles/main-server-loaders.js'),
    `exports.ssgParams = {
      posts: () => [{ slug: 'chosen' }, { slug: 'release.v1' }],
      tags: () => [{ tag: 'news' }],
    };`,
  );
  const { build } = setup(
    {
      hydrate: false,
      headers: { language: 'en' },
      routes: [
        { url: '/post/:slug/', hydrate: true, headers: { language: 'cs' } },
        { url: '/post/chosen', hydrate: false, output: 'chosen.html' },
        { url: '/other/:id', hydrate: true },
      ],
    },
    [
      { path: '/post/:slug', id: 'posts', ssgParams: './post.data.ts' },
      { path: '/tag/:tag', id: 'tags', ssgParams: './tag.data.ts' },
    ],
  );
  render.mockImplementation(async (_, targets) =>
    targets.map(route => route.urlPath),
  );
  await build();
  expect(render.mock.calls[0]?.[1]).toMatchObject([
    {
      urlPath: '/post/chosen',
      hydrate: false,
      headers: { language: 'en' },
      output: 'chosen.html',
    },
    {
      urlPath: '/post/release.v1',
      hydrate: true,
      headers: { language: 'cs' },
      output: 'html/main/post/release.v1/index.html',
    },
    { urlPath: '/tag/news', hydrate: false, headers: { language: 'en' } },
  ]);
  const { routes, ssg } = readJSONSpec(dist);
  expect(
    routes.filter(route => route.isSSG).map(route => route.hydrate),
  ).toEqual([false, true, false]);
  expect(ssg?.unresolved).toEqual([
    { entryName: 'main', urlPath: '/other/:id' },
  ]);
});

it('rejects two entrypoints claiming the same public URL before rendering', async () => {
  const { build } = setup(
    true,
    undefined,
    [main, { ...main, entryName: 'other', entryPath: 'html/other/index.html' }],
    ['main', 'other'],
  );
  await expect(build()).rejects.toThrow('Duplicate SSG document: /');
  expect(render).not.toHaveBeenCalled();
});

it('keeps unresolved evidence even when no concrete documents remain', async () => {
  const { build } = setup(true, [{ path: '/post/:slug' }]);
  await build();
  expect(render).not.toHaveBeenCalled();
  expect(readJSONSpec(dist)).toEqual({
    routes: [main],
    ssg: {
      version: 1,
      expected: [],
      skipped: [],
      unresolved: [{ entryName: 'main', urlPath: '/post/:slug' }],
    },
  });
});

it('does not count an explicit literal page as the expansion of a matching wildcard', async () => {
  const { build } = setup({ routes: ['/news/'] }, [
    { path: '/news' },
    { path: '/*' },
  ]);
  render.mockResolvedValue(['News']);
  await build();
  expect(readJSONSpec(dist).ssg?.unresolved).toEqual([
    { entryName: 'main', urlPath: '/*' },
  ]);
});

it('keeps a live SSR mount when a child is generated but refuses to replace the mount itself', async () => {
  const live = { ...main, urlPath: '/docs/', isSSR: true };
  const { build, output } = setup({ routes: ['/help/'] }, undefined, [live]);
  render.mockResolvedValue(['Help']);
  await build();
  const { routes } = readJSONSpec(dist);
  expect(routes[0]).toEqual(live);
  expect(routes[1]).toEqual({
    entryName: 'main',
    entryPath: 'html/main/help/index.html',
    urlPath: '/docs/help',
    isSPA: true,
    isSSR: false,
    isSSG: true,
    hydrate: true,
    responseHeaders: main.responseHeaders,
  });
  output.ssg = { routes: ['/'] };
  await expect(build()).rejects.toThrow('SSG and SSR cannot share');
  expect(readJSONSpec(dist)).toEqual({ routes: [live] });
});

it('starts repeat renders from analyzed mounts and invalidates evidence before a failure or disable', async () => {
  const { build, output } = setup({ routes: ['/', '/old'] });
  render.mockResolvedValueOnce(['Root', 'Old']);
  await build();
  output.ssg = { routes: ['/', '/new'] };
  render.mockResolvedValueOnce([undefined, 'New']);
  await build();
  const { routes, ssg } = readJSONSpec(dist);
  expect(routes.map(route => route.urlPath)).toEqual(['/', '/new']);
  expect(routes[0]).toEqual(main);
  expect(ssg?.skipped).toEqual([{ entryName: 'main', urlPath: '/' }]);
  render.mockImplementationOnce(async () => {
    expect(readJSONSpec(dist)).toEqual({ routes: [main] });
    throw new Error('render failed');
  });
  await expect(build()).rejects.toThrow('render failed');
  expect(readJSONSpec(dist)).toEqual({ routes: [main] });
  render.mockResolvedValueOnce(['Root', 'New']);
  await build();
  output.ssg = false;
  await build();
  expect(readJSONSpec(dist)).toEqual({ routes: [main] });
});

it('reads a regenerated spec rather than a cached route tree', async () => {
  const { build } = setup(true);
  render.mockResolvedValue(['Home']);
  await build();
  writeJSONSpec(dist, { routes: [{ ...main, urlPath: '/moved/' }] });
  await build();
  expect(readJSONSpec(dist).ssg?.expected).toEqual([
    { entryName: 'main', urlPath: '/moved', entryPath: main.entryPath },
  ]);
});

it.each([
  ['/same/', 'second.html'],
  ['/other', './first.html'],
  ['/other', 'FIRST.html'],
  ['/other', '../outside.html'],
  ['/other', '..\\outside.html'],
  ['/other', '/outside.html'],
  ['/other', 'C:\\outside.html'],
  ['/other', 'route.json'],
  ['/%2e%2e/bad', 'second.html'],
  ['/other', main.entryPath],
])(
  'rejects ambiguous or unsafe %s → %s before writing',
  async (url, output) => {
    const { build } = setup({
      routes: [
        { url: '/same', output: 'first.html' },
        { url, output },
      ],
    });
    await expect(build()).rejects.toThrow(/SSG/);
    expect(render).not.toHaveBeenCalled();
    expect(fs.readdirSync(dist)).toEqual(['route.json']);
    expect(readJSONSpec(dist)).toEqual({ routes: [main] });
  },
);

it('does not publish an empty render or leave a partial batch', async () => {
  const { build } = setup({ routes: ['/first', '/empty'] });
  render.mockResolvedValue(['First', ' ']);
  await expect(build()).rejects.toThrow('Empty SSG document: /empty');
  expect(fs.readdirSync(dist)).toEqual(['route.json']);
  expect(readJSONSpec(dist)).toEqual({ routes: [main] });
});

it('preflights the entire batch before writing through a symlink', async () => {
  const { build } = setup({
    routes: ['/first', { url: '/second', output: 'link/page.html' }],
  });
  fs.symlinkSync(dist, path.join(dist, 'link'), 'junction');
  render.mockResolvedValue(['First', 'Second']);
  await expect(build()).rejects.toThrow('Unsafe SSG output');
  expect(fs.existsSync(path.join(dist, 'html'))).toBe(false);
  expect(fs.existsSync(path.join(dist, 'page.html'))).toBe(false);
  expect(readJSONSpec(dist)).toEqual({ routes: [main] });
});
