import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SSG_TEMPLATE_DIRECTORY } from '@modern-js/utils';
import { createServer } from '../src/server';
import type { SsgRoute } from '../src/types';

const mount = {
  entryName: 'main',
  urlPath: '/docs',
  entryPath: 'html/docs/start.html',
  isSPA: true,
};
const article = {
  ...mount,
  urlPath: '/docs/news/today',
  output: 'custom/story.html',
  hydrate: false,
};
let dist: string;

const render = (routes: SsgRoute[]) =>
  createServer(
    {
      appDirectory: dist,
      distDirectory: dist,
      serverPlugins: [],
    } as unknown as Parameters<typeof createServer>[0],
    routes,
    [mount],
    [],
    { server: { logger: false } } as Parameters<typeof createServer>[4],
  );

async function writePrivateTemplate(html: string) {
  const filename = path.join(dist, SSG_TEMPLATE_DIRECTORY, mount.entryPath);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, html);
}

beforeEach(async () => {
  dist = await mkdtemp(path.join(tmpdir(), 'modern-ssg-hydration-'));
  await mkdir(path.join(dist, 'bundles'));
  await mkdir(path.join(dist, path.dirname(mount.entryPath)), {
    recursive: true,
  });
  await writeFile(path.join(dist, mount.entryPath), 'normal');
  await writeFile(
    path.join(dist, 'bundles/main.js'),
    `const pending = [];
    let release;
    const both = new Promise(resolve => { release = resolve; });
    exports.requestHandler = async (_, { staticGenerate, resource }) => {
      pending.push(resource.route);
      if (pending.length === 2) release();
      await both;
      const { route, htmlTemplate } = resource;
      return new Response(
        [staticGenerate, route.entryName, route.urlPath, route.hydrate, htmlTemplate, pending[0] !== pending[1]].join('|'),
        { headers: { 'content-type': 'text/html' } },
      );
    };`,
  );
});
afterEach(() => rm(dist, { recursive: true, force: true }));

it('isolates concurrent sibling templates and policies without changing the app mount', async () => {
  await writePrivateTemplate('private');
  const documents = await render([
    { ...article, headers: { 'x-modern-ssg-hydrate': 'true' } },
    {
      ...mount,
      output: mount.entryPath,
      headers: { 'x-modern-ssg-hydrate': 'false' },
    },
  ]);
  expect(documents).toEqual([
    'true|main|/docs|false|private|true',
    'true|main|/docs|true|normal|true',
  ]);
  expect(mount).not.toHaveProperty('hydrate');
});

it('fails the document instead of substituting the normal entry when its private template is missing', async () => {
  await expect(render([article])).rejects.toMatchObject({
    message: expect.stringContaining('/docs/news/today'),
    cause: expect.objectContaining({ code: 'ENOENT' }),
  });
});

it('does not silently use the hydrated shell for an empty private template', async () => {
  await writePrivateTemplate('');
  await expect(render([article])).rejects.toThrow(
    /No HTML template.*\/docs\/news\/today/,
  );
});

it.each([{ entryPath: 'html/other.html' }, { entryName: 'other' }])(
  'rejects a document that points at another entry or asset: %o',
  async mismatch => {
    await expect(
      render([{ ...article, hydrate: true, ...mismatch }]),
    ).rejects.toThrow(/does not match the render route.*\/docs\/news\/today/);
  },
);
