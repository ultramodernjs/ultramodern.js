import os from 'node:os';
import { fs, upath } from '@modern-js/utils';

import { readStaticDocuments } from '../../src/deploy-output/static-documents';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

let root: string;
const home = {
  entryName: 'main',
  urlPath: '/',
  entryPath: 'html/main/index.html',
};
const post = {
  entryName: 'main',
  urlPath: '/en/news',
  entryPath: 'custom/post.html',
};
const page = { isSPA: true, isSSG: true, isSSR: false };
const routes = [
  { ...post, ...page, hydrate: false },
  { ...home, ...page },
];
const file = {
  isSPA: true,
  isSSR: false,
  urlPath: '/logo.svg',
  entryPath: 'public/logo.svg',
};
const ssg = { version: 1, expected: [home, post], skipped: [], unresolved: [] };
const write = (name: string, content: string) => {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const save = (spec: unknown, name = 'route.json') =>
  write(name, JSON.stringify(spec));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-ssg-evidence-'));
  save({ routes: [...routes, file], ssg });
  write(post.entryPath, '<h1>News</h1>');
  write(home.entryPath, '<h1>Home</h1>');
});
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

it('derives sorted document identity from matching routes, not every HTML or public file', async () => {
  write('stale.html', 'old build');
  await expect(readStaticDocuments(root, 'node')).resolves.toEqual({
    complete: true,
    liveRoutes: [],
    skipped: [],
    unresolved: [],
    documents: [
      { ...home, hydrate: true },
      { ...post, hydrate: false },
    ],
  });
  save({ routes });
  expect(await readStaticDocuments(root)).toBeUndefined();
  fs.unlinkSync(path.join(root, 'route.json'));
  expect(await readStaticDocuments(root)).toBeUndefined();
});

it('checks staged files at their actual Worker or assets-only paths, not in dist', async () => {
  save({ routes, ssg }, 'server/route.json');
  await expect(readStaticDocuments(root, 'worker')).rejects.toThrow();
  write('public/custom/post.html', 'News');
  write('public/html/main/index.html', 'Home');
  expect((await readStaticDocuments(root, 'worker'))?.complete).toBe(true);
  await expect(readStaticDocuments(root, 'assets-only')).rejects.toThrow();
  write('public/index.html', 'Home');
  write('public/en/news/index.html', 'News');
  expect((await readStaticDocuments(root, 'assets-only'))?.complete).toBe(true);
});

it('distinguishes partial finalization from corrupt evidence even when skipped files still exist', async () => {
  const skipped = [{ entryName: 'main', urlPath: '/en/news' }];
  const unresolved = [{ entryName: 'main', urlPath: '/post/:slug' }];
  save({ routes: [routes[1]], ssg: { ...ssg, skipped } });
  expect(await readStaticDocuments(root)).toMatchObject({
    documents: [{ ...home, hydrate: true }],
    skipped,
    complete: false,
  });
  save({ routes, ssg: { ...ssg, unresolved } });
  expect(await readStaticDocuments(root)).toMatchObject({
    complete: false,
    unresolved,
  });
  save({ routes: [file], ssg: { ...ssg, expected: [] } });
  expect(await readStaticDocuments(root)).toMatchObject({
    complete: false,
    documents: [],
  });
  save({ routes, ssg: { ...ssg, skipped } });
  await expect(readStaticDocuments(root)).rejects.toThrow(
    /unexpected or stale/,
  );
});

it('keeps actual documents on a mixed deployment without granting static-only coverage', async () => {
  for (const live of [
    { entryName: 'app', isSPA: true },
    { entryName: 'app', isSSR: true, bundle: 'bundles/app.js' },
    { isApi: true, entryPath: '' },
    { isApi: true, ...file },
  ]) {
    save({ routes: [...routes, { ...live, urlPath: '/live' }], ssg });
    expect(await readStaticDocuments(root)).toMatchObject({
      liveRoutes: ['/live'],
      complete: false,
      documents: [
        { ...home, hydrate: true },
        { ...post, hydrate: false },
      ],
    });
  }
});

it('rejects missing, duplicate, incorrectly classified and stale documents', async () => {
  for (const spec of [
    { routes, ssg: { ...ssg, version: 2 } },
    { routes, ssg: { ...ssg, unresolved: null } },
    { routes, ssg: { ...ssg, complete: true } },
    { routes: routes.slice(1), ssg },
    { routes: [...routes, routes[0]], ssg },
    {
      routes,
      ssg: { ...ssg, expected: [home, { ...post, urlPath: '/' }] },
    },
    {
      routes,
      ssg: {
        ...ssg,
        expected: [home, { ...post, entryPath: home.entryPath }],
      },
    },
    {
      routes,
      ssg: { ...ssg, skipped: [{ entryName: 'wrong', urlPath: '/' }] },
    },
    ...[
      { entryPath: 'replacement.html' },
      { entryName: 'other' },
      { worker: 'worker/main.js' },
      { bundle: 'bundles/main.js' },
      { isApi: true },
      { isSSR: true },
      { isSPA: false },
      { hydrate: 0 },
    ].map(change => ({
      routes: [{ ...routes[0], ...change }, routes[1]],
      ssg,
    })),
  ]) {
    save(spec);
    await expect(readStaticDocuments(root)).rejects.toThrow(
      /Invalid route.json/,
    );
  }
});

it('rejects ambiguous paths, missing or blank content, and symlinks at every level', async () => {
  for (const entryPath of [
    '../page.html',
    '/page.html',
    'a//page.html',
    'a\\page.html',
    'a/%2e%2e/page.html',
    'doc.js',
  ]) {
    const changed = { ...home, entryPath };
    save({
      routes: [{ ...changed, ...page }],
      ssg: { ...ssg, expected: [changed] },
    });
    await expect(readStaticDocuments(root)).rejects.toThrow(
      /Invalid route.json/,
    );
  }
  save({ routes, ssg });
  write(post.entryPath, '  ');
  await expect(readStaticDocuments(root)).rejects.toThrow(/empty document/);
  const target = path.join(root, post.entryPath);
  fs.unlinkSync(target);
  await expect(readStaticDocuments(root)).rejects.toThrow(/ENOENT/);
  fs.symlinkSync(path.join(root, home.entryPath), target, 'file');
  await expect(readStaticDocuments(root)).rejects.toThrow(/regular file/);
  fs.unlinkSync(target);
  fs.rmdirSync(path.dirname(target));
  fs.symlinkSync(
    path.join(root, 'html/main'),
    path.dirname(target),
    'junction',
  );
  await expect(readStaticDocuments(root)).rejects.toThrow(/unsafe directory/);
});
