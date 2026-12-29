import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  admissionCompiler,
  admissionTuple,
  checkedNodeDeclarationRoot,
} from './native-artifact.mjs';

const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const adapter = path.join(workspace, 'packages/runtime/renderer-octane');
const require = createRequire(path.join(adapter, 'package.json'));
const directory = path.join(adapter, 'src/plugin');
const { OctaneCompilerManifestPlugin } = require(
  path.join(directory, 'compiler-manifest.cjs'),
);

/**
 * @typedef {{runtimeVersion:string,compilerVersion:string}} Versions
 * @typedef {{target:string, plugins?: {options:Record<string,unknown>}[]}} Config
 * @typedef {(config:Config, context:{environment:{name:string}})=>void} Modify
 * @param {Versions} versions
 * @param {(candidate:Versions)=>void} validateManifest
 */
function emitManifest(versions, validateManifest) {
  const emitted = new Map();
  const hash = 'actual-native-compilation';
  const chunk = { files: ['main.js'], getAllReferencedChunks: () => [] };
  const identity = {
    renderer: 'octane',
    appId: 'version-binding-test',
    entryName: 'main',
    protocolVersion: 1,
    buildId: 'source-build-identity',
  };
  /** @param {string} value */
  const source = value => ({
    source: () => value,
    buffer: () => Buffer.from(value),
  });
  const compilation = {
    errors: [],
    hash,
    modules: [],
    // Ordinary application control: no Module Federation container entries.
    entries: new Map(),
    entrypoints: new Map([['main', { chunks: [chunk] }]]),
    /** @param {string} file */
    getAsset(file) {
      return {
        source: source(
          file === 'octane-client-build.json'
            ? JSON.stringify({ version: 1, buildId: hash })
            : 'console.log("native output");',
        ),
      };
    },
    /** @param {string} file @param {{source:()=>string}} asset */
    emitAsset(file, asset) {
      emitted.set(file, JSON.parse(asset.source()));
    },
    hooks: {
      processAssets: {
        /** @param {unknown} _options @param {()=>void} callback */
        tap(_options, callback) {
          callback();
        },
      },
    },
  };
  const plugin = new OctaneCompilerManifestPlugin({
    ...versions,
    emitClientManifest: true,
    root: workspace,
    rendererIdentities: () => ({ main: identity }),
    /** @param {string} name */
    manifestFilename: name => `${name}.json`,
    validateManifest,
  });
  plugin.apply({
    options: { module: { rules: [] } },
    hooks: {
      normalModuleFactory: { tap() {} },
      thisCompilation: {
        /** @param {string} _name @param {(input:typeof compilation)=>void} callback */
        tap(_name, callback) {
          callback(compilation);
        },
      },
    },
    webpack: {
      Compilation: { PROCESS_ASSETS_STAGE_REPORT: 0 },
      sources: {
        RawSource: class {
          /** @param {string} value */
          constructor(value) {
            this.value = value;
          }
          source() {
            return this.value;
          }
        },
      },
    },
  });
  return emitted.get('main.json');
}

test('native inspection requires the checker’s actual tsrs and Effect compiler versions', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(adapter, 'package.json'), 'utf8'),
  );
  const cli = path.resolve(adapter, manifest.bin['octane-tsc']);
  const api = path.join(adapter, 'src/typecheck.ts');
  for (const name of ['tsrs', '@effect/tsgo']) {
    assert.throws(
      () =>
        admissionCompiler(require, cli, api, {
          ...manifest.dependencies,
          [name]: '0.0.0',
        }),
      error =>
        error instanceof assert.AssertionError &&
        error.message.startsWith(
          `Wrong installed ${name} version for the Octane checker`,
        ),
    );
  }
  const compiler = admissionCompiler(require, cli, api, manifest.dependencies);
  assert.equal(compiler.typescriptVersion, admissionTuple.typescript);
  assert.equal(
    compiler.tsrsManifest,
    fs.realpathSync(require.resolve('tsrs/package.json')),
  );
  assert.equal(compiler.sync.API, require('tsrs/sync').API);
  assert.equal(
    compiler.ast.isImportDeclaration,
    require('tsrs/ast').isImportDeclaration,
  );
  assert.equal(compiler.fs.serverFS, require('tsrs/fs').serverFS);
  assert.ok(fs.statSync(compiler.tsserverPath).isFile());
});

test('only the consumer’s installed Node declarations may enter the native program', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'octane-node-types-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const consumer = createRequire(path.join(root, 'package.json'));
  const link = path.join(root, 'node_modules/@types/node');
  const installed = path.join(root, 'store/node_modules/@types/node');
  const competing = path.join(root, 'fixture/node_modules/@types/node');
  const manifest = {
    name: '@types/node',
    version: admissionTuple['@types/node'],
  };
  for (const directory of [installed, competing]) {
    fs.mkdirSync(path.join(directory, 'ts5.7'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify(manifest),
    );
    fs.writeFileSync(path.join(directory, 'ts5.7/index.d.ts'), '');
  }
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(installed, link, 'junction');
  const selected = path.join(link, 'ts5.7/index.d.ts');
  const other = path.join(competing, 'ts5.7/index.d.ts');
  assert.equal(
    checkedNodeDeclarationRoot(consumer, [selected]),
    fs.realpathSync(installed),
  );
  for (const files of [[], [other], [selected, other]])
    assert.throws(
      () => checkedNodeDeclarationRoot(consumer, files),
      /Node declaration roots/u,
    );
  fs.writeFileSync(
    path.join(installed, 'package.json'),
    JSON.stringify({ ...manifest, version: '0.0.0' }),
  );
  assert.throws(
    () => checkedNodeDeclarationRoot(consumer, [selected]),
    /Node declaration version/u,
  );
});

test('the owning manifest producer forwards selected SDK versions', () => {
  for (const versions of [
    { runtimeVersion: '0.7.1+selected.first', compilerVersion: '0.1.55' },
    { runtimeVersion: '0.7.1+selected.second', compilerVersion: '0.1.56' },
  ]) {
    const manifest = emitManifest(versions, candidate => {
      assert.equal(candidate.runtimeVersion, versions.runtimeVersion);
      assert.equal(candidate.compilerVersion, versions.compilerVersion);
    });
    assert.equal(manifest.runtimeVersion, versions.runtimeVersion);
    assert.equal(manifest.compilerVersion, versions.compilerVersion);
  }
});

test('a stale SDK version is rejected before the manifest is emitted', () => {
  assert.throws(
    () =>
      emitManifest(
        { runtimeVersion: '0.7.1', compilerVersion: '0.1.55' },
        candidate => assert.equal(candidate.runtimeVersion, '0.7.1+selected'),
      ),
    /0\.7\.1/u,
  );
});

test('the factory binds canonical versions only to its owning manifest plugin', async () => {
  const rsbuild = path.dirname(require.resolve('@rsbuild/core/package.json'));
  const { createJiti } = await import(
    pathToFileURL(path.join(rsbuild, 'compiled/jiti/lib/jiti.mjs')).href
  );
  const jiti = createJiti(import.meta.url, {
    tryNative: false,
    alias: {
      '@modern-js/renderer-octane/manifest': path.join(
        workspace,
        'packages/runtime/renderer-octane/src/manifest.ts',
      ),
    },
  });
  const { createOctaneCompilerPlugin } = await jiti.import(
    path.join(directory, 'compiler.ts'),
  );
  const { OCTANE_RUNTIME_VERSION, OCTANE_COMPILER_VERSION } = await jiti.import(
    path.join(adapter, 'src/manifest.ts'),
  );
  const compiler = createOctaneCompilerPlugin({
    rendererIdentities: () => ({}),
    workerEnvironmentName: 'workerSSR',
  });
  /** @type {Config} */
  const config = { target: 'web' };
  compiler.setup({
    context: { rootPath: adapter },
    modifyRsbuildConfig() {},
    /** @param {Modify} callback */
    modifyRspackConfig(callback) {
      callback(config, { environment: { name: 'client' } });
    },
  });
  assert.ok(config.plugins);
  assert.equal(config.plugins.length, 2);
  const native = config.plugins[0];
  const manifest = config.plugins[1];
  assert.ok(native && manifest);
  assert.equal(Object.hasOwn(native.options, 'runtimeVersion'), false);
  assert.equal(Object.hasOwn(native.options, 'compilerVersion'), false);
  assert.equal(manifest.options['runtimeVersion'], OCTANE_RUNTIME_VERSION);
  assert.equal(manifest.options['compilerVersion'], OCTANE_COMPILER_VERSION);
});

test('the factory uses the application compiler rather than the SDK compiler', async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'octane-app-compiler-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), '{"private":true}');
  const compiler = path.join(root, 'node_modules/@octanejs/rspack-plugin');
  fs.mkdirSync(compiler, { recursive: true });
  fs.writeFileSync(
    path.join(compiler, 'index.js'),
    `exports.inferRspackEnvironment = () => 'client';
exports.OctaneRspackPlugin = class ApplicationCompiler {
  constructor(options) { this.options = options; }
};`,
  );
  const rsbuild = path.dirname(require.resolve('@rsbuild/core/package.json'));
  const { createJiti } = await import(
    pathToFileURL(path.join(rsbuild, 'compiled/jiti/lib/jiti.mjs')).href
  );
  const { createOctaneCompilerPlugin } = await createJiti(import.meta.url, {
    tryNative: false,
  }).import(path.join(directory, 'compiler.ts'));
  /** @type {Config} */
  const config = { target: 'web' };
  createOctaneCompilerPlugin({ rendererIdentities: () => ({}) }).setup({
    context: { rootPath: root },
    modifyRsbuildConfig() {},
    /** @param {Modify} callback */
    modifyRspackConfig(callback) {
      callback(config, { environment: { name: 'client' } });
    },
  });
  const application = config.plugins?.[0];
  assert.ok(application);
  assert.equal(application.constructor.name, 'ApplicationCompiler');
  assert.equal(application.options['root'], root);
});
