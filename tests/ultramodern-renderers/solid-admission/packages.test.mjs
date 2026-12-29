import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acceptedRouter,
  admissionTuple,
  assertNativePackageGraph,
  assertNativeRendererManifest,
  prepareRendererPackages,
} from './packages.mjs';

/** @param {string} relative */
const read = async relative =>
  JSON.parse(await fs.readFile(new URL(relative, import.meta.url), 'utf8'));
const require = createRequire(import.meta.url);

test('the actual packed-consumer workspace plan includes bounded generator serializer policy, not global native overrides', async t => {
  const directory = await fs.mkdtemp(
    path.join(
      process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(),
      'solid-admission-plan-',
    ),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  /** @type {Record<string,{tarball:string,integrity:string}>} */
  const packages = {};
  for (const name of [
    '@modern-js/renderer-core',
    '@modern-js/renderer-solid',
  ]) {
    const tarball = path.join(
      directory,
      `${name.slice('@modern-js/'.length)}.tgz`,
    );
    const bytes = Buffer.from(`synthetic transport ${name}`);
    await fs.writeFile(tarball, bytes);
    packages[name] = {
      tarball,
      integrity: createHash('sha256').update(bytes).digest('hex'),
    };
  }
  const filename = path.join(directory, 'packed.json');
  await fs.writeFile(filename, JSON.stringify({ packages }));
  const previous = process.env['MODERN_TEST_PACKAGE_MANIFEST'];
  process.env['MODERN_TEST_PACKAGE_MANIFEST'] = filename;
  t.after(() => {
    if (previous === undefined)
      delete process.env['MODERN_TEST_PACKAGE_MANIFEST'];
    else process.env['MODERN_TEST_PACKAGE_MANIFEST'] = previous;
  });
  const digests = await prepareRendererPackages(
    directory,
    'must-not-run-pnpm',
    () => {
      throw new Error('Planning must not install or build');
    },
  );
  assert.deepEqual(
    digests,
    Object.fromEntries(
      Object.entries(packages).map(([name, item]) => [name, item.integrity]),
    ),
  );
  const consumer = JSON.parse(
    await fs.readFile(path.join(directory, 'package.json'), 'utf8'),
  );
  const author = await read('../../package.json');
  assert.equal(
    consumer.dependencies['@tanstack/router-core'],
    acceptedRouter.request,
  );
  for (const name of /** @type {const} */ ([
    'solid-js',
    '@solidjs/web',
    '@solidjs/compiler',
  ])) {
    assert.equal(consumer.dependencies[name], admissionTuple[name], name);
    assert.equal(author.devDependencies[name], admissionTuple[name], name);
  }
  const workspace = JSON.parse(
    await fs.readFile(path.join(directory, 'pnpm-workspace.yaml'), 'utf8'),
  );
  assert.deepEqual(workspace, {
    packages: [],
    overrides: {
      ...Object.fromEntries(
        Object.entries(packages).map(([name, item]) => [
          name,
          `file:${item.tarball}`,
        ]),
      ),
      'seroval@>=1.0.0 <1.9.11': '1.9.11',
      'seroval-plugins@>=1.0.0 <1.9.4': '1.9.4',
    },
  });
  assert.ok(packages['@modern-js/renderer-solid']);
  await fs.appendFile(
    packages['@modern-js/renderer-solid'].tarball,
    'tampered',
  );
  await assert.rejects(
    prepareRendererPackages(directory, 'must-not-run-pnpm'),
    /Packed prerequisite changed/u,
  );
});

test('the live fixture preserves exactly one native URL import under the Babel 8 AST contract', () => {
  const loader = require('./fixture/preserve-import-loader.cjs');
  const context = {
    resourcePath: 'web.js',
    getOptions: () => ({ babelPath: require.resolve('@babel/core') }),
  };
  assert.match(
    loader.call(context, 'const entryUrl = "/lazy.js"; import(entryUrl);'),
    /webpackIgnore: true/u,
  );
  for (const source of [
    'import(otherUrl);',
    'import(entryUrl); import(entryUrl);',
  ])
    assert.throws(
      () => loader.call(context, source),
      /native URL import contract changed/u,
    );
});

test('native owner metadata retains the accepted artifact and rejects stale declarations or identity', async () => {
  const manifest = await read(
    '../../../packages/runtime/renderer-solid/package.json',
  );
  assertNativeRendererManifest(manifest);
  /** @type {((value:import('./packages.mjs').RendererManifest)=>void)[]} */
  const changes = [
    value => {
      value.dependencies['isbot'] = '5.2.6';
    },
    value => {
      value.dependencies['solid-js'] = '2.0.0-rc.15';
    },
    value => {
      value.peerDependencies['solid-js'] = '2.0.0-rc.22';
    },
    value => {
      value.dependencies['@tanstack/router-core'] = '1.171.37';
    },
    value => {
      value.peerDependencies['@tanstack/router-core'] = '1.171.38';
    },
    value => {
      value.ultramodern.nativeArtifacts.packages[
        '@tanstack/router-core'
      ].request = 'https://example.test/unreviewed.tgz';
    },
    value => {
      value.ultramodern.nativeArtifacts.packages[
        '@tanstack/router-core'
      ].integrity = 'sha512-unreviewed';
    },
    value => {
      value.dependencies['seroval'] = '1.9.1';
    },
  ];
  for (const change of changes) {
    const changed = structuredClone(manifest);
    change(changed);
    assert.throws(() => assertNativeRendererManifest(changed));
  }
});

test('the verifier enforces the latest tuple and obsolete-runtime rejection in a synthetic consumer graph', async t => {
  const directory = await fs.mkdtemp(
    path.join(
      process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(),
      'solid-admission-graph-',
    ),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const consumerManifest = path.join(directory, 'package.json');
  const consumer = {
    dependencies: { '@tanstack/router-core': acceptedRouter.request },
  };
  await fs.writeFile(consumerManifest, JSON.stringify(consumer));
  const manifests = new Map();
  /**
   * @param {string} name
   * @param {Record<string,unknown>} manifest
   */
  const add = async (name, manifest) => {
    const owner = path.join(directory, 'node_modules', name);
    await fs.mkdir(path.join(owner, 'dist'), { recursive: true });
    const filename = path.join(owner, 'package.json');
    await fs.writeFile(
      filename,
      JSON.stringify({ name, main: './dist/index.cjs', ...manifest }),
    );
    await fs.writeFile(
      path.join(owner, 'dist/index.cjs'),
      'module.exports = {};',
    );
    manifests.set(name, filename);
  };
  await add('@modern-js/renderer-solid', {
    ...(await read('../../../packages/runtime/renderer-solid/package.json')),
    exports: {
      './package.json': './package.json',
      './router': './dist/index.cjs',
    },
  });
  for (const [name, version] of Object.entries({
    ...admissionTuple,
    '@tanstack/router-core': acceptedRouter.version,
    '@tanstack/history': '1.162.5',
  }))
    await add(name, {
      version,
      ...(name === 'seroval-plugins'
        ? { exports: { '.': './dist/index.cjs', './web': './dist/index.cjs' } }
        : {}),
    });
  const routerPlugin = path.join(
    directory,
    'node_modules/@tanstack/router-core/node_modules/seroval-plugins',
  );
  await fs.mkdir(routerPlugin, { recursive: true });
  await fs.writeFile(
    path.join(routerPlugin, 'package.json'),
    JSON.stringify({
      name: 'seroval-plugins',
      version: '1.9.4',
      main: './index.cjs',
    }),
  );
  await fs.writeFile(
    path.join(routerPlugin, 'index.cjs'),
    'module.exports = {};',
  );
  await fs.mkdir(path.join(directory, 'node_modules/.pnpm'));
  const graph = await assertNativePackageGraph(directory);
  for (const [name, version] of Object.entries(admissionTuple))
    assert.equal(graph.versions[name], version, name);
  await fs.writeFile(
    consumerManifest,
    JSON.stringify({
      dependencies: {
        '@tanstack/router-core': `https://example.test/tanstack-router-core-${acceptedRouter.version}.tgz`,
      },
    }),
  );
  await assert.rejects(
    assertNativePackageGraph(directory),
    /Native router request drift/u,
  );
  await fs.writeFile(consumerManifest, JSON.stringify(consumer));
  const solidManifest = manifests.get('solid-js');
  const original = await fs.readFile(solidManifest, 'utf8');
  await fs.writeFile(
    solidManifest,
    JSON.stringify({ ...JSON.parse(original), version: '0.0.0' }),
  );
  await assert.rejects(assertNativePackageGraph(directory), /drift/u);
  await fs.writeFile(solidManifest, original);
  const routerPluginManifest = path.join(routerPlugin, 'package.json');
  const routerPluginOriginal = await fs.readFile(routerPluginManifest, 'utf8');
  for (const version of ['1.6.7', '1.8.0']) {
    await fs.writeFile(
      routerPluginManifest,
      JSON.stringify({ ...JSON.parse(routerPluginOriginal), version }),
    );
    await assert.rejects(
      assertNativePackageGraph(directory),
      /Router HTTP serializer plugins version drift/u,
    );
  }
  await fs.writeFile(routerPluginManifest, routerPluginOriginal);
  await fs.mkdir(path.join(directory, 'node_modules/.pnpm/solid-js@1.9.17'));
  await assert.rejects(
    assertNativePackageGraph(directory),
    /obsolete runtime/u,
  );
});
