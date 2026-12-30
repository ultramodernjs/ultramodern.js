import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from '@rstest/core';
import { createBuilder } from '../src';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'builder-workers-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

// Rspack's own default starts one thread per core, whatever the app needs.
it('runs parallel loaders on at most four worker threads', async () => {
  const modules = Array.from({ length: 64 }, (_, index) => index);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(
    path.join(root, 'thread-loader.cjs'),
    `const { threadId } = require('node:worker_threads');
module.exports = async function () {
  await new Promise(resolve => setTimeout(resolve, this.getOptions().delay));
  return 'globalThis.threads.push(' + threadId + ');';
};`,
  );
  for (const index of modules)
    fs.writeFileSync(path.join(root, `src/${index}.thread`), '');
  fs.writeFileSync(
    path.join(root, 'src/index.js'),
    `globalThis.threads = [];\n${modules
      .map(index => `require('./${index}.thread');`)
      .join('\n')}\nmodule.exports = globalThis.threads;`,
  );

  const builder = await createBuilder({
    bundlerType: 'rspack',
    cwd: root,
    config: {
      source: { entry: { main: './src/index.js' } },
      output: { target: 'node', minify: false },
      performance: { buildCache: false, printFileSize: false },
      tools: {
        bundlerChain: chain => {
          chain.output.library({ type: 'commonjs2' });
          chain.module
            .rule('thread')
            .test(/\.thread$/)
            .type('javascript/auto')
            .use('thread')
            .loader(path.join(root, 'thread-loader.cjs'))
            .options({ delay: 20 })
            .parallel(true);
        },
      },
    },
  });
  await (await builder.build()).close();

  const bundle = fs
    .readdirSync(path.join(root, 'dist'), { recursive: true })
    .map(String)
    .find(file => path.basename(file) === 'main.js');
  if (bundle === undefined) throw new Error('Missing bundle');
  const threads: number[] = require(path.join(root, 'dist', bundle));
  expect(threads).toHaveLength(modules.length);
  expect(threads).not.toContain(0);
  expect(new Set(threads).size).toBeLessThanOrEqual(4);
}, 60_000);

it('builds an SVG with an SVGR option function, which a worker cannot receive', async () => {
  const cwd = path.join(root, 'svgr');
  fs.mkdirSync(cwd);
  fs.writeFileSync(
    path.join(cwd, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1"/></svg>',
  );
  fs.writeFileSync(
    path.join(cwd, 'index.js'),
    "module.exports = require('./icon.svg?react').default;",
  );
  const builder = await createBuilder({
    bundlerType: 'rspack',
    cwd,
    config: {
      source: { entry: { main: './index.js' } },
      output: { target: 'node', minify: false },
      performance: { buildCache: false, printFileSize: false },
      tools: {
        svgr: {
          svgrOptions: {
            template: (_, { tpl }) => tpl`export default 'from template';`,
          },
        },
        bundlerChain: chain => {
          chain.output.library({ type: 'commonjs2' });
        },
      },
    },
  });
  await (await builder.build()).close();
  const bundle = fs
    .readdirSync(path.join(cwd, 'dist'), { recursive: true })
    .map(String)
    .find(file => path.basename(file) === 'main.js');
  if (bundle === undefined) throw new Error('Missing bundle');
  expect(require(path.join(cwd, 'dist', bundle))).toBe('from template');
}, 60_000);
