import { tmpdir } from 'node:os';
import { fs, upath as path, SSG_TEMPLATE_DIRECTORY } from '@modern-js/utils';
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

function writePrivateTemplate(html: string) {
  fs.outputFileSync(
    path.join(dist, SSG_TEMPLATE_DIRECTORY, mount.entryPath),
    html,
  );
}

beforeEach(() => {
  dist = fs.mkdtempSync(path.join(tmpdir(), 'modern-ssg-hydration-'));
  fs.outputFileSync(path.join(dist, mount.entryPath), 'normal');
  fs.outputFileSync(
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
afterEach(() => fs.rmSync(dist, { recursive: true, force: true }));

it('isolates concurrent sibling templates and policies without changing the app mount', () => {
  writePrivateTemplate('private');
  return render([
    { ...article, headers: { 'x-modern-ssg-hydrate': 'true' } },
    {
      ...mount,
      output: mount.entryPath,
      headers: { 'x-modern-ssg-hydrate': 'false' },
    },
  ]).then(documents => {
    expect(documents).toEqual([
      'true|main|/docs|false|private|true',
      'true|main|/docs|true|normal|true',
    ]);
    expect(mount).not.toHaveProperty('hydrate');
  });
});

it('fails the document instead of substituting the normal entry when its private template is missing', () =>
  expect(render([article])).rejects.toMatchObject({
    message: expect.stringContaining('/docs/news/today'),
    cause: expect.objectContaining({ code: 'ENOENT' }),
  }));

it('does not silently use the hydrated shell for an empty private template', () => {
  writePrivateTemplate('');
  return expect(render([article])).rejects.toThrow(
    /No HTML template.*\/docs\/news\/today/,
  );
});

it.each([{ entryPath: 'html/other.html' }, { entryName: 'other' }])(
  'rejects a document that points at another entry or asset: %o',
  mismatch =>
    expect(
      render([{ ...article, hydrate: true, ...mismatch }]),
    ).rejects.toThrow(/does not match the render route.*\/docs\/news\/today/),
);
