import os from 'node:os';
import path from 'node:path';
import type { ServerRoute } from '@modern-js/types';
import { fs } from '@modern-js/utils';
import { getHtmlTemplates } from '../../src/adapters/node/plugins/resource';

const page = (name: string, isSSG: boolean): ServerRoute => ({
  urlPath: `/${name}`,
  entryName: 'main',
  entryPath: `html/${name}.html`,
  isSPA: true,
  isSSR: false,
  isSSG,
});

describe('templates of prerendered pages', () => {
  const nodeEnv = process.env.NODE_ENV;
  const routes = [page('app', false), page('a', true), page('b', true)];
  let pwd: string;

  beforeEach(async () => {
    pwd = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-templates-'));
    for (const name of ['app', 'a', 'b']) {
      await fs.outputFile(path.join(pwd, `html/${name}.html`), `<p>${name}`);
    }
  });

  afterEach(async () => {
    process.env.NODE_ENV = nodeEnv;
    rstest.restoreAllMocks();
    await fs.remove(pwd);
  });

  it('are read once, when their page is first used in production', async () => {
    process.env.NODE_ENV = 'production';
    const read = rstest.spyOn(fs, 'readFileSync');
    const templates = await getHtmlTemplates(pwd, routes);

    expect(read).not.toHaveBeenCalled();
    expect(templates['main-/app']).toBe('<p>app');
    expect(templates['main-/a']).toBe('<p>a');
    expect(templates['main-/a']).toBe('<p>a');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('look like plain strings to middleware', async () => {
    process.env.NODE_ENV = 'production';
    const templates = await getHtmlTemplates(pwd, [
      ...routes,
      page('missing', true),
    ]);

    templates['main-/b'] = 'replaced by middleware';
    expect({ ...templates }).toEqual({
      'main-/app': '<p>app',
      'main-/a': '<p>a',
      'main-/b': 'replaced by middleware',
      'main-/missing': undefined,
    });
  });
});
