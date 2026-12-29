import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(import.meta.url);
/** @param {string} root */
const runtimeAt = root =>
  createRequire(
    path.join(root, 'packages/runtime/plugin-runtime/package.json'),
  );

/** @param {string} root @param {string} directory */
async function buildFixture(root, directory) {
  // Resolve what the framework installs, not a second list of approved versions.
  const builder = createRequire(
    path.join(root, 'packages/cli/builder/package.json'),
  );
  const federation = createRequire(
    path.join(root, 'packages/toolkit/mcp-apps/package.json'),
  );
  const runtime = runtimeAt(root);
  const { createRsbuild } = await import(
    pathToFileURL(builder.resolve('@rsbuild/core')).href
  );
  const { ModuleFederationPlugin } = federation(
    '@module-federation/enhanced/rspack',
  );
  const alias = Object.fromEntries(
    ['react', 'react-dom/server', 'react-router'].map(name => [
      `${name}$`,
      runtime.resolve(name),
    ]),
  );
  const shared = Object.fromEntries(
    ['react', 'react-router'].map(name => [
      name,
      { singleton: true, eager: true, requiredVersion: false },
    ]),
  );
  const rsbuild = await createRsbuild({
    cwd: directory,
    rsbuildConfig: {
      mode: 'production',
      source: { entry: { index: './index.js' } },
      output: {
        target: 'node',
        distPath: { root: 'dist' },
        minify: false,
      },
      performance: {
        buildCache: { cacheDirectory: path.join(directory, '.cache') },
      },
      tools: {
        rspack: {
          resolve: { alias },
          externals: [],
          module: {
            rules: [
              {
                include: [path.join(directory, 'index.js')],
                use: [path.join(directory, 'cache-probe-loader.cjs')],
              },
            ],
          },
          plugins: [
            new ModuleFederationPlugin({
              name: 'dependency_behaviour',
              dts: false,
              manifest: false,
              // Let MF resolve provider requests normally. An explicit absolute
              // shared.import takes a different path and hides rspack#17034.
              shared,
            }),
          ],
        },
      },
    },
  });
  const build = await rsbuild.build();
  try {
    const compilations = build.stats.stats ?? [build.stats];
    assert.equal(compilations.length, 1);
    const { modules } = compilations[0].toJson({
      all: false,
      modules: true,
      cachedModules: true,
    });
    /** @type {{nameForCondition?: string | null}[]} */
    const compiledModules = modules;
    const entry = compiledModules.find(
      module => module.nameForCondition === path.join(directory, 'index.js'),
    );
    assert.ok(entry, 'The fixture entry must be present in compiler stats.');
    assert.equal(
      fs.readFileSync(path.join(directory, 'entry-loader-runs.txt'), 'utf8'),
      'loaded\n',
      'The warm build must reuse the unchanged entry loader result from disk.',
    );
  } finally {
    await build.close();
  }
}

/** @param {string} root */
export async function checkBehaviour(root) {
  const runtime = runtimeAt(root);
  const directory = fs.mkdtempSync(
    path.join(
      process.env['OWNED_TEMP_DIR'] || os.tmpdir(),
      'dependency-behaviour-',
    ),
  );
  /** @param {string} file @param {string} content */
  const write = (file, content) =>
    fs.writeFileSync(path.join(directory, file), content);
  try {
    write(
      'cache-probe-loader.cjs',
      `module.exports = function(source) {
  this.cacheable(true);
  require('node:fs').appendFileSync(
    require('node:path').join(this.rootContext, 'entry-loader-runs.txt'),
    'loaded\\n',
  );
  return source;
};\n`,
    );
    write(
      'package.json',
      JSON.stringify({
        private: true,
        type: 'module',
        dependencies: Object.fromEntries(
          ['react', 'react-dom', 'react-router'].map(name => [
            name,
            runtime(`${name}/package.json`).version,
          ]),
        ),
      }),
    );
    write(
      'index.js',
      `
import React from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter, Routes, Route, Link, useParams } from 'react-router';
import revision from './revision.js';

function Order() {
  const { id } = useParams();
  return React.createElement(Link, { to: '/orders/43' }, 'Order ' + id + ' revision ' + revision);
}

(async () => {
  await __webpack_init_sharing__('default');
  const html = renderToString(
    React.createElement(MemoryRouter, { initialEntries: ['/orders/42'] },
      React.createElement(Routes, null,
        React.createElement(Route, { path: '/orders/:id', element: React.createElement(Order) }),
      ),
    ),
  );
  console.log(JSON.stringify({ html, providers: Object.keys(__webpack_share_scopes__.default).sort() }));
})();
`,
    );
    for (const revision of [0, 1]) {
      write('revision.js', `export default ${revision};\n`);
      execFileSync(process.execPath, [script, '--build', root, directory], {
        env: { ...process.env, NODE_ENV: 'production' },
        stdio: 'inherit',
        timeout: 60_000,
      });
      const result = JSON.parse(
        execFileSync(
          process.execPath,
          [path.join(directory, 'dist/index.js')],
          { encoding: 'utf8', timeout: 30_000 },
        ),
      );
      assert.match(result.html, /href="\/orders\/43"/u);
      assert.match(
        result.html,
        new RegExp(`>Order 42 revision ${revision}<`, 'u'),
      );
      assert.deepEqual(result.providers, ['react', 'react-router']);
      console.log(
        `${revision === 0 ? 'Cold' : 'Warm'} build: shared React/router rendered order 42, revision ${revision}.`,
      );
    }
  } finally {
    fs.rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
}

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  path.resolve(process.argv[1]) === script
) {
  if (process.argv[2] === '--build') {
    assert(process.argv[3] && process.argv[4]);
    await buildFixture(process.argv[3], process.argv[4]);
  } else {
    await checkBehaviour(fileURLToPath(new URL('../../', import.meta.url)));
  }
}
