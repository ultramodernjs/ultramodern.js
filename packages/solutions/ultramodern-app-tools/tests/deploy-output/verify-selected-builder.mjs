import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const compositionRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const compositionRequire = createRequire(
  path.join(compositionRoot, 'package.json'),
);
const appToolsRequire = createRequire(
  compositionRequire.resolve('@modern-js/app-tools'),
);
const builderEntry = appToolsRequire.resolve('@rsbuild/core');
const builderRequire = createRequire(builderEntry);

// This runs after the normal build in plain Node. Block app-root app-tools
// lookup explicitly so ancestor node_modules and NODE_PATH cannot satisfy it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-builder-alias-'));
try {
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      dependencies: {
        'selected-tools': 'npm:@modern-js/ultramodern-app-tools@3.8.3',
      },
    }),
  );
  fs.writeFileSync(
    path.join(root, 'module-federation.config.mjs'),
    `export default { name: 'remote', exposes: { './Widget': './Widget.tsrx' }, manifest: { filePath: 'browser/meta', fileName: 'graph.json' } };`,
  );
  fs.mkdirSync(path.join(root, 'node_modules/@modern-js'), { recursive: true });
  const unavailableAppTools = path.join(
    root,
    'node_modules/@modern-js/app-tools/unavailable.cjs',
  );
  fs.mkdirSync(path.dirname(unavailableAppTools));
  fs.writeFileSync(
    path.join(path.dirname(unavailableAppTools), 'package.json'),
    JSON.stringify({
      name: '@modern-js/app-tools',
      exports: './unavailable.cjs',
    }),
  );
  fs.mkdirSync(path.join(root, 'node_modules/@module-federation'), {
    recursive: true,
  });
  fs.symlinkSync(
    compositionRoot,
    path.join(root, 'node_modules/selected-tools'),
  );
  fs.symlinkSync(
    path.resolve(compositionRoot, '../../runtime/renderer-octane'),
    path.join(root, 'node_modules/@modern-js/renderer-octane'),
  );
  const enhanced = findPackageJSON('@module-federation/enhanced', builderEntry);
  assert.ok(enhanced);
  fs.symlinkSync(
    path.dirname(enhanced),
    path.join(root, 'node_modules/@module-federation/enhanced'),
  );

  const applicationRequire = createRequire(path.join(root, 'package.json'));
  assert.equal(
    applicationRequire.resolve('@module-federation/enhanced/rspack'),
    builderRequire.resolve('@module-federation/enhanced/rspack'),
  );
  assert.throws(
    () => applicationRequire.resolve('@modern-js/app-tools'),
    error => {
      assert.ok(error instanceof Error && 'code' in error);
      assert.equal(error.code, 'MODULE_NOT_FOUND');
      assert.ok(error.message.includes(unavailableAppTools));
      return true;
    },
  );
  const selected = applicationRequire.resolve('selected-tools');
  assert.ok(selected.startsWith(fs.realpathSync(compositionRoot) + path.sep));
  const { nativeModuleFederationPlugin } = applicationRequire(
    path.join(path.dirname(selected), 'native-module-federation.js'),
  );
  /**
   * @typedef {(chain: {
   *   resolve: { alias: { set: (key: string, value: string) => void } },
   *   plugin: (key: string) => { use: (Plugin: unknown, args: unknown[]) => void },
   *   entryPoints: { entries: () => object }
   * }, context: { environment: { name: string } }) => Promise<void>} ChainHook
   */
  /** @type {{ modifyBundlerChain?: ChainHook }} */
  const hooks = {};
  const api = {
    getAppContext: () => ({
      appDirectory: root,
      internalDirectory: path.join(root, 'node_modules/.modern-js'),
      command: 'dev',
    }),
    getNormalizedConfig: () => ({}),
    /** @param {ChainHook} hook */
    modifyBundlerChain(hook) {
      hooks.modifyBundlerChain = hook;
    },
    modifyRspackConfig() {},
  };
  nativeModuleFederationPlugin('octane').setup(api);
  const aliases = new Map();
  const plugins = new Map();
  assert.ok(hooks.modifyBundlerChain);
  await hooks.modifyBundlerChain(
    {
      resolve: { alias: { set: (key, value) => aliases.set(key, value) } },
      plugin: key => ({
        use: (Plugin, args) => plugins.set(key, { Plugin, args }),
      }),
      entryPoints: { entries: () => ({}) },
    },
    { environment: { name: 'client' } },
  );
  const client = path.join(
    root,
    'node_modules/.modern-js/federation/native-dev-client.mjs',
  );
  const hmr = path.join(
    path.dirname(appToolsRequire.resolve('@rsbuild/core')),
    'client/hmr.js',
  );
  assert.ok(fs.existsSync(hmr));
  assert.deepEqual([...aliases], [[`${hmr}$`, client]]);
  assert.ok(fs.readFileSync(client, 'utf8').includes('remoteName: "remote"'));
  assert.deepEqual(
    plugins.get('ultramodern-federation-dev-browser-assets')?.args,
    ['remote', { browserManifest: 'browser/meta/graph.json' }],
  );
  console.log(
    'Verified the aliased composition uses its installed builder client.',
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
