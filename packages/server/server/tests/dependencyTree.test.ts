import { spawnSync } from 'node:child_process';
import { Module } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DependencyTree } from '../src/dev-tools/watcher/dependencyTree';

const createModule = (filename: string) => {
  const module = new Module(filename);
  module.filename = filename;
  return module;
};

describe('DependencyTree', () => {
  it('loads with native ESM without CommonJS interop', () => {
    const url = pathToFileURL(
      path.join(__dirname, '../src/dev-tools/watcher/dependencyTree.ts'),
    );
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '--eval',
        `await import(${JSON.stringify(url.href)})`,
      ],
      { encoding: 'utf8' },
    );

    expect(result.stderr).not.toContain('SyntaxError');
    expect(result.status).toBe(0);
  });

  it('ignores generated files, dependencies and hidden directories outside cwd', () => {
    const root = path.resolve(process.cwd(), '../dependency-tree-app');
    const filenames = [
      'src/index.ts',
      'src/page.test.ts',
      'coverage/index.js',
      'node_modules/package/index.js',
      '.modern-js/index.js',
      'src/.cache/index.js',
      'src/index.d.ts',
      'server.log',
    ].map(filename => path.join(root, filename));
    const tree = new DependencyTree(root, path.join(root, 'mock'));
    tree.update(
      Object.fromEntries(
        filenames.map(filename => [filename, createModule(filename)]),
      ),
    );

    for (const filename of filenames.slice(0, 2)) {
      expect(tree.getNode(filename)?.module.filename).toBe(filename);
    }
    for (const filename of filenames.slice(2)) {
      expect(tree.getNode(filename)).toBeUndefined();
    }
  });
});
