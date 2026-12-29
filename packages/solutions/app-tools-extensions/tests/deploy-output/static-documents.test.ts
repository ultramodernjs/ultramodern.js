import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readStaticDocuments } from '../../src/deploy-output/static-documents';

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
const write = async (name: string, content: string) => {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
};
const save = (spec: unknown, name = 'route.json') =>
  write(name, JSON.stringify(spec));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-ssg-evidence-'));
  await save({ routes: [...routes, file], ssg });
  await write(post.entryPath, '<h1>News</h1>');
  await write(home.entryPath, '<h1>Home</h1>');
});
afterEach(async () => fs.rm(root, { force: true, recursive: true }));

it('derives sorted document identity from matching routes, not every HTML or public file', async () => {
  await write('stale.html', 'old build');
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
  await save({ routes });
  expect(await readStaticDocuments(root)).toBeUndefined();
  await fs.unlink(path.join(root, 'route.json'));
  expect(await readStaticDocuments(root)).toBeUndefined();
});

it('checks staged files at their actual Worker or assets-only paths, not in dist', async () => {
  await save({ routes, ssg }, 'server/route.json');
  await expect(readStaticDocuments(root, 'worker')).rejects.toThrow();
  await write('public/custom/post.html', 'News');
  await write('public/html/main/index.html', 'Home');
  expect((await readStaticDocuments(root, 'worker'))?.complete).toBe(true);
  await expect(readStaticDocuments(root, 'assets-only')).rejects.toThrow();
  await write('public/index.html', 'Home');
  await write('public/en/news/index.html', 'News');
  expect((await readStaticDocuments(root, 'assets-only'))?.complete).toBe(true);
});

it('distinguishes partial finalization from corrupt evidence even when skipped files still exist', async () => {
  const skipped = [{ entryName: 'main', urlPath: '/en/news' }];
  const unresolved = [{ entryName: 'main', urlPath: '/post/:slug' }];
  await save({ routes: [routes[1]], ssg: { ...ssg, skipped } });
  expect(await readStaticDocuments(root)).toMatchObject({
    documents: [{ ...home, hydrate: true }],
    skipped,
    complete: false,
  });
  await save({ routes, ssg: { ...ssg, unresolved } });
  expect(await readStaticDocuments(root)).toMatchObject({
    complete: false,
    unresolved,
  });
  await save({ routes: [file], ssg: { ...ssg, expected: [] } });
  expect(await readStaticDocuments(root)).toMatchObject({
    complete: false,
    documents: [],
  });
  await save({ routes, ssg: { ...ssg, skipped } });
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
    await save({ routes: [...routes, { ...live, urlPath: '/live' }], ssg });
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
    { routes, ssg: { ...ssg, expected: [home, { ...post, urlPath: '/' }] } },
    {
      routes,
      ssg: { ...ssg, expected: [home, { ...post, entryPath: home.entryPath }] },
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
    await save(spec);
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
    await save({
      routes: [{ ...changed, ...page }],
      ssg: { ...ssg, expected: [changed] },
    });
    await expect(readStaticDocuments(root)).rejects.toThrow(
      /Invalid route.json/,
    );
  }
  await save({ routes, ssg });
  await write(post.entryPath, '  ');
  await expect(readStaticDocuments(root)).rejects.toThrow(/empty document/);
  const target = path.join(root, post.entryPath);
  await fs.unlink(target);
  await expect(readStaticDocuments(root)).rejects.toThrow(/ENOENT/);
  await fs.symlink(path.join(root, home.entryPath), target, 'file');
  await expect(readStaticDocuments(root)).rejects.toThrow(/regular file/);
  await fs.unlink(target);
  await fs.rmdir(path.dirname(target));
  await fs.symlink(
    path.join(root, 'html/main'),
    path.dirname(target),
    'junction',
  );
  await expect(readStaticDocuments(root)).rejects.toThrow(/unsafe directory/);
});
