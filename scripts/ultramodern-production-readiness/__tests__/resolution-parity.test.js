const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const audit = import('../published-create-proof/dependency-closure-audit.mjs');
/** @param {string} label */
const integrity = label =>
  `sha512-${createHash('sha512').update(label).digest('base64')}`;

/**
 * @typedef {{specifier:string, version:string}} Locator
 * @param {{name:string, version:string}[]} dependencies
 */
function lock(dependencies) {
  /** @type {Record<string, {version?:string, resolution:{integrity?:string, tarball?:string}}>} */
  const packages = {};
  /** @type {Record<string, object>} */
  const snapshots = {};
  /** @type {Record<string, Locator>} */
  const importer = {};
  for (const { name, version } of dependencies) {
    const key = `${name}@${version}`;
    importer[name] = { specifier: `^${version}`, version };
    packages[key] = { resolution: { integrity: integrity(key) } };
    snapshots[key] = {};
  }
  return {
    importers: { '.': { dependencies: importer } },
    lockfileVersion: '9.0',
    packages,
    snapshots,
  };
}

test('scaffold inventory records exact generated files without Git or installed packages', async t => {
  const { scaffoldFiles } = await import(
    '../published-create-proof/resolution-parity.mjs'
  );
  /** @param {string} value */
  const sha256 = value => createHash('sha256').update(value).digest('hex');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-inventory-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  /**
   * @param {string} file
   * @param {string} contents
   */
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  };
  write('package.json', '{"name":"acc"}\n');
  write('verticals/inventory/src/index.ts', 'export {};\n');
  const inventory = scaffoldFiles(root);
  write('.git/HEAD', 'ignored\n');
  write('node_modules/x/index.js', 'ignored\n');
  assert.deepEqual(inventory.workspaceFiles, [
    { path: 'package.json', sha256: sha256('{"name":"acc"}\n') },
    {
      path: 'verticals/inventory/src/index.ts',
      sha256: sha256('export {};\n'),
    },
  ]);
  assert.deepEqual(scaffoldFiles(root), inventory);
  write('verticals/inventory/src/index.ts', 'export const changed = true;\n');
  assert.notEqual(
    scaffoldFiles(root).workspaceSha256,
    inventory.workspaceSha256,
  );
});

test('install closure includes pnpm 12 toolchain and configuration dependencies', async () => {
  const { buildDependencyClosure } = await audit;
  const fixture = lock([
    { name: 'pnpm', version: '12.11.2' },
    { name: 'config-plugin', version: '1.0.0' },
    { name: 'effect', version: '4.0.0' },
  ]);
  const importer = fixture.importers['.'];
  const {
    pnpm,
    'config-plugin': plugin,
    ...dependencies
  } = importer.dependencies;
  assert.ok(pnpm);
  assert.ok(plugin);
  const result = buildDependencyClosure({
    ...fixture,
    importers: {
      '.': {
        dependencies,
        packageManagerDependencies: { pnpm },
        configDependencies: { 'config-plugin': plugin },
      },
    },
  });
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.closure.map(item => item.name).sort(), [
    'config-plugin',
    'effect',
    'pnpm',
  ]);
});

test('a pinned Node.js runtime contributes every official platform binary to the closure', () => {
  /** @param {string} file @param {string} [host] @param {string} [version] */
  const binaryUrl = (file, host = 'nodejs.org', version = '26.15.1') =>
    `https://${host}/download/release/v${version}/node-v${version}-${file}`;
  /** @param {string} label */
  const sha256 = label =>
    `sha256-${createHash('sha256').update(label).digest('base64')}`;
  /** @param {{url:string, integrity:string}[]} binaries */
  const runtimeLock = binaries => ({
    lockfileVersion: '9.0',
    importers: {
      '.': {
        devDependencies: {
          node: { specifier: 'runtime:26.15.1', version: 'runtime:26.15.1' },
        },
      },
    },
    packages: {
      'node@runtime:26.15.1': {
        version: '26.15.1',
        resolution: {
          type: 'variations',
          variants: Array.from(binaries, resolution => ({ resolution })),
        },
      },
    },
    snapshots: { 'node@runtime:26.15.1': {} },
  });
  const linux = {
    url: binaryUrl('linux-x64.tar.gz'),
    integrity: sha256('linux'),
  };
  const windows = {
    url: binaryUrl('win-x64.zip'),
    integrity: sha256('windows'),
  };
  return audit.then(({ buildDependencyClosure }) => {
    const result = buildDependencyClosure(runtimeLock([linux, windows]));
    assert.deepEqual(result.unresolved, []);
    const recorded = { name: 'node', version: '26.15.1' };
    const path = ['importer:.', 'node@runtime:26.15.1'];
    assert.deepEqual(result.runtimes, [
      { ...recorded, ...linux, path },
      { ...recorded, ...windows, path },
    ]);
    for (const binaries of [
      [],
      [linux, linux],
      [{ ...linux, integrity: 'sha256-unpinned' }],
      [{ ...linux, url: binaryUrl('linux-x64.tar.gz', 'nodejs.example') }],
      [
        {
          ...linux,
          url: binaryUrl('linux-x64.tar.gz', 'nodejs.org', '26.15.0'),
        },
      ],
    ])
      assert.throws(
        () => buildDependencyClosure(runtimeLock(binaries)),
        /Node\.js runtime 26\.15\.1/u,
      );
  });
});

test('unresolved lock locators report every dependency path', async () => {
  const { buildDependencyClosure } = await audit;
  const fixture = lock([]);
  fixture.importers['.'].dependencies = {
    alpha: { specifier: '^1.0.0', version: 'unresolved-alpha' },
    beta: { specifier: '^2.0.0', version: 'unresolved-beta' },
  };
  const result = buildDependencyClosure(fixture);
  assert.deepEqual(result.closure, []);
  assert.deepEqual(
    result.unresolved.map(item => item.path),
    [
      ['importer:.', 'alpha'],
      ['importer:.', 'beta'],
    ],
  );
  assert(
    result.unresolved.every(item =>
      /non-exact dependency locator/u.test(item.reason),
    ),
  );
});

test('missing SHA-512 integrity remains an unresolved closure candidate', async () => {
  const { buildDependencyClosure } = await audit;
  const fixture = lock([
    { name: 'alpha', version: '1.0.0' },
    { name: 'beta', version: '2.0.0' },
  ]);
  assert.ok(fixture.packages['alpha@1.0.0']);
  delete fixture.packages['alpha@1.0.0'].resolution.integrity;
  assert.ok(fixture.packages['beta@2.0.0']);
  fixture.packages['beta@2.0.0'].resolution.integrity = 'sha1-not-sha512';
  const result = buildDependencyClosure(fixture);
  assert.deepEqual(result.closure, []);
  assert.deepEqual(
    result.unresolved.map(item => item.package),
    ['alpha@1.0.0', 'beta@2.0.0'],
  );
  assert(
    result.unresolved.every(
      item => item.reason === 'missing exact SHA-512 lock integrity',
    ),
  );
});

test('a canonical HTTPS peer contributes its exact tarball integrity to the closure', async () => {
  const { buildDependencyClosure } = await audit;
  const url = 'https://artifacts.example/releases/core-1.2.3.tgz';
  const peer = `core@${url}`;
  const tuple = `router@1.0.0(${peer})`;
  const fixture = lock([{ name: 'router', version: '1.0.0' }]);
  const { router } = fixture.importers['.'].dependencies;
  assert.ok(router);
  router.version = tuple;
  fixture.packages[peer] = {
    version: '1.2.3',
    resolution: { tarball: url, integrity: integrity('core-archive') },
  };
  delete fixture.snapshots['router@1.0.0'];
  fixture.snapshots[tuple] = {};
  fixture.snapshots[peer] = {};
  const result = buildDependencyClosure(fixture);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(
    result.closure.map(item => item.name),
    ['router'],
  );
  assert.deepEqual(result.tarballs, [
    {
      name: 'core',
      version: '1.2.3',
      url,
      integrity: integrity('core-archive'),
      path: ['importer:.', 'router@1.0.0', peer],
    },
  ]);
  delete fixture.packages[peer].resolution.integrity;
  const missing = buildDependencyClosure(fixture);
  assert.deepEqual(missing.tarballs, []);
  assert(
    missing.unresolved.some(
      item =>
        item.package === peer &&
        item.reason === 'missing exact SHA-512 lock integrity',
    ),
  );
});

test('registry package case is preserved in exact lock identities', async () => {
  const { buildDependencyClosure } = await audit;
  const result = buildDependencyClosure(
    lock([{ name: 'Base64', version: '1.3.0' }]),
  );
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.closure, [
    {
      name: 'Base64',
      version: '1.3.0',
      integrity: integrity('Base64@1.3.0'),
      path: ['importer:.', 'Base64@1.3.0'],
    },
  ]);
});

test('HTTPS peer parsing rejects noncanonical or credential-bearing locators', async () => {
  const { buildDependencyClosure } = await audit;
  for (const url of [
    'http://artifacts.example/core.tgz',
    'https://user:secret@artifacts.example/core.tgz',
    'https://artifacts.example/core.tgz#changed',
  ]) {
    const fixture = lock([{ name: 'router', version: '1.0.0' }]);
    const { router } = fixture.importers['.'].dependencies;
    assert.ok(router);
    router.version = `router@1.0.0(core@${url})`;
    const result = buildDependencyClosure(fixture);
    assert.deepEqual(result.tarballs, []);
    assert.equal(result.unresolved.length, 1);
    assert.ok(result.unresolved[0]);
    assert.match(result.unresolved[0].reason, /non-exact dependency locator/u);
  }
});
