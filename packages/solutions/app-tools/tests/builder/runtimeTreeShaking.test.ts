import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Rspack, rspack } from '@rsbuild/core';

const packageRoot = path.resolve(
  __dirname,
  '../../../../runtime/plugin-tanstack',
);
const directories: string[] = [];

afterAll(async () => {
  await Promise.all(
    directories.map(directory =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

/** Production build of an app module, with the package's own `sideEffects`. */
const build = async (source: string) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), 'modern-runtime-tree-shaking-'),
  );
  directories.push(directory);
  await writeFile(path.join(directory, 'app.jsx'), source);
  const stats = await new Promise<Rspack.Stats>((resolve, reject) => {
    rspack.rspack(
      {
        context: directory,
        entry: './app.jsx',
        mode: 'production',
        target: 'node',
        module: {
          rules: [
            {
              test: /\.[jt]sx?$/,
              exclude: /node_modules/,
              loader: 'builtin:swc-loader',
              options: {
                detectSyntax: 'auto',
                jsc: { transform: { react: { runtime: 'automatic' } } },
              },
            },
          ],
        },
        output: {
          path: path.join(directory, 'dist'),
          filename: 'app.js',
          library: { type: 'commonjs2' },
        },
        resolve: {
          alias: {
            '@modern-js/plugin-tanstack/runtime/router$': path.join(
              packageRoot,
              'src/runtime/router.ts',
            ),
            '@modern-js/plugin-tanstack/runtime$': path.join(
              packageRoot,
              'src/runtime/index.tsx',
            ),
          },
          modules: [path.join(packageRoot, 'node_modules'), 'node_modules'],
          extensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs'],
        },
      },
      (error, result) => {
        if (error !== null) reject(error);
        else if (result === undefined || result.hasErrors())
          reject(new Error(result?.toString({ all: false, errors: true })));
        else resolve(result);
      },
    );
  });
  const modules = [...stats.compilation.modules].flatMap(
    module => module.nameForCondition() ?? [],
  );
  return {
    exports: createRequire(path.join(directory, 'app.jsx'))(
      path.join(directory, 'dist/app.js'),
    ),
    built: (file: string) =>
      modules.includes(path.join(packageRoot, 'src/runtime', file)),
  };
};

describe('production tree shaking of @modern-js/plugin-tanstack', () => {
  it('renders a page and leaves out the data mutation code it does not use', async () => {
    const { exports, built } = await build(`
      import {
        createMemoryHistory, createRootRoute, createRoute, createRouter,
        Outlet, RouterProvider, useMatch,
      } from '@modern-js/plugin-tanstack/runtime';
      import { renderToString } from 'react-dom/server';
      const root = createRootRoute({ component: () => <main><Outlet /></main> });
      const page = createRoute({
        getParentRoute: () => root, path: '/user/$id',
        component: () => <p>user {useMatch({ strict: false }).params.id}</p>,
      });
      export const render = async () => {
        const router = createRouter({
          routeTree: root.addChildren([page]),
          history: createMemoryHistory({ initialEntries: ['/user/42'] }),
        });
        await router.load();
        return renderToString(<RouterProvider router={router} />);
      };
    `);
    const html: string = await exports.render();
    expect(html.replaceAll('<!-- -->', '')).toContain('<p>user 42</p>');
    expect(built('dataMutation.tsx')).toBe(false);
  });

  it('keeps the mutation code for a page that uses it', async () => {
    const { exports, built } = await build(`
      import { Form } from '@modern-js/plugin-tanstack/runtime';
      export { Form };
    `);
    expect(exports.Form).toBeDefined();
    expect(built('dataMutation.tsx')).toBe(true);
  });

  it('keeps the TanStack provider of the custom entry router plugin', async () => {
    const { exports } = await build(
      `export { routerPlugin } from '@modern-js/plugin-tanstack/runtime/router';`,
    );
    const taps: string[] = [];
    const api = new Proxy(
      {
        getRuntimeConfig: () => ({ router: { framework: 'tanstack' } }),
        getHooks: () => ({}),
      } as Record<string, unknown>,
      {
        get: (target, name: string) =>
          target[name] ?? (() => void taps.push(name)),
      },
    );
    exports.routerPlugin().setup(api);
    expect(taps).toContain('wrapRoot');
  });
});
