import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { rspack } from '@rsbuild/core';

const require = createRequire(import.meta.url);
const {
  OctaneCompilerManifestPlugin,
} = require('../src/plugin/compiler-manifest.cjs');
// The hook model invokes the normally built public admission implementation,
// rather than replacing its source/asset validation with a shape stub.
/** @type {typeof import('../src/manifest')} */
const {
  validateOctaneModuleManifest,
  OCTANE_RUNTIME_VERSION,
  OCTANE_COMPILER_VERSION,
} = require(fileURLToPath(new URL('../dist/cjs/manifest.js', import.meta.url)));
/** @typedef {{files: Set<string>, getAllReferencedChunks: () => Set<Chunk>}} Chunk */
/** @typedef {{source: InstanceType<typeof rspack.sources.RawSource>}} Asset */
/** @param {string | Uint8Array} source */
const sha256 = source => createHash('sha256').update(source).digest('hex');

function compileManifest({
  containerType = 'container entry',
  sharedAndRepeatedVisits = false,
} = {}) {
  const root = '/authored/workspace/verticals/catalog';
  /** @param {string} entryName @returns {import('@modern-js/renderer-core/identity').RendererIdentity} */
  const identity = entryName => ({
    renderer: 'octane',
    appId: 'catalog',
    entryName,
    protocolVersion: 1,
    buildId: `catalog-${entryName}`,
  });
  /** @param {string} file @param {Chunk[]} [referenced] @returns {Chunk} */
  const chunk = (file, referenced = []) => ({
    files: new Set([file]),
    getAllReferencedChunks: () => new Set(referenced),
  });
  const shared = sharedAndRepeatedVisits
    ? chunk('static/js/shared.js')
    : undefined;
  const sharedReferences = shared !== undefined ? [shared] : [];
  const exposed = chunk('static/js/Widget.js');
  const container = chunk('remoteEntry.js', [exposed, ...sharedReferences]);
  const main = chunk('static/js/main.js', sharedReferences);
  const admin = chunk('static/js/admin.js', sharedReferences);
  /** @param {string} relative @param {Chunk} selectedChunk */
  const module = (relative, selectedChunk) => ({
    resource: path.resolve(root, relative),
    identifier: () => relative,
    originalSource: () => ({
      buffer: () => Buffer.from(`compiled ${relative}`),
    }),
    buildInfo: {
      octane: {
        canonicalId: `catalog:${relative}`,
        transformKind: 'compile',
        serverRpc: false,
      },
    },
    selectedChunk,
  });
  const modules = [
    module('src/routes/page.tsx', main),
    module('../../shared/Counter.tsx', exposed),
    module('src/admin/Admin.tsx', admin),
  ];
  const counterModule = modules[1];
  assert.ok(counterModule);
  if (shared !== undefined) {
    const format = module('src/shared/Format.ts', shared);
    modules.push(format);
    // Rspack can enumerate a module both directly and through concatenation.
    // Repeated visits must not duplicate native provenance or chunk hashes.
    modules.push(counterModule, format);
  }
  /** @type {Map<string, import('../src/manifest').OctaneModuleManifest>} */
  const emitted = new Map();
  /** @type {Map<string, Asset>} */
  const assets = new Map(
    [main, admin, container, exposed, ...sharedReferences].flatMap(selected =>
      [...selected.files].map(file => [
        file,
        { source: new rspack.sources.RawSource(`asset ${file}`) },
      ]),
    ),
  );
  assets.set('octane-client-build.json', {
    source: new rspack.sources.RawSource(
      JSON.stringify({ version: 1, buildId: 'native-hash' }),
    ),
  });
  /** @type {{publish?: () => void}} */
  const processing = {};
  const compilation = {
    hash: 'native-hash',
    errors: [],
    modules,
    entries: new Map([
      ['main', { dependencies: [{ type: 'entry' }] }],
      ['admin', { dependencies: [{ type: 'entry' }] }],
      ['catalogContainer', { dependencies: [{ type: containerType }] }],
    ]),
    entrypoints: new Map([
      ['main', { chunks: [main] }],
      ['admin', { chunks: [admin] }],
      ['catalogContainer', { chunks: [container] }],
    ]),
    chunkGraph: {
      /** @param {ReturnType<typeof module>} selected */
      getModuleChunksIterable: selected => [selected.selectedChunk],
      /** @param {ReturnType<typeof module>} selected */
      getModuleId: selected => selected.identifier(),
    },
    hooks: {
      processAssets: {
        /** @param {unknown} _options @param {() => void} callback */
        tap: (_options, callback) => {
          processing.publish = callback;
        },
      },
    },
    /** @param {string} file */
    getAsset: file => assets.get(file),
    /** @param {string} file @param {Asset['source']} source */
    emitAsset: (file, source) =>
      emitted.set(file, JSON.parse(source.source().toString())),
  };
  /** @type {{onCompilation?: (value: typeof compilation) => void}} */
  const registration = {};
  const compiler = {
    hooks: {
      normalModuleFactory: { tap: () => {} },
      thisCompilation: {
        /** @param {string} _name @param {(value: typeof compilation) => void} callback */
        tap: (_name, callback) => {
          registration.onCompilation = callback;
        },
      },
    },
    webpack: rspack,
  };
  new OctaneCompilerManifestPlugin({
    root,
    emitClientManifest: true,
    runtimeVersion: OCTANE_RUNTIME_VERSION,
    compilerVersion: OCTANE_COMPILER_VERSION,
    rendererIdentities: () => ({
      main: identity('main'),
      admin: identity('admin'),
    }),
    manifestFilename: entryName => `native-${entryName}.json`,
    validateManifest: validateOctaneModuleManifest,
  }).apply(compiler);
  assert.ok(registration.onCompilation);
  registration.onCompilation(compilation);
  assert.ok(processing.publish);
  processing.publish();
  return { emitted, counterModule };
}

test('each document authenticates the same-compilation MF expose closure without another document', () => {
  const { emitted, counterModule } = compileManifest();
  const main = emitted.get('native-main.json');
  const admin = emitted.get('native-admin.json');
  assert.ok(main);
  assert.ok(admin);
  assert.deepEqual(
    main.assets.map(asset => asset.file),
    ['remoteEntry.js', 'static/js/Widget.js', 'static/js/main.js'],
  );
  assert.deepEqual(
    admin.assets.map(asset => asset.file),
    ['remoteEntry.js', 'static/js/Widget.js', 'static/js/admin.js'],
  );
  assert.equal(main.rendererIdentity.entryName, 'main');
  assert.equal(admin.rendererIdentity.entryName, 'admin');
  assert(
    !main.sourceModules.some(
      source => source.resource === 'src/admin/Admin.tsx',
    ),
  );
  assert(
    !admin.sourceModules.some(
      source => source.resource === 'src/routes/page.tsx',
    ),
  );
  for (const manifest of [main, admin]) {
    const counter = manifest.sourceModules.find(
      source => source.resource === '../../shared/Counter.tsx',
    );
    assert(
      counter,
      'The exposed native Counter must have provenance in its publication.',
    );
    assert.equal(counter.canonicalId, 'catalog:../../shared/Counter.tsx');
    assert.equal(counter.transformKind, 'compile');
    assert.equal(
      counter.emittedSourceSha256,
      sha256(counterModule.originalSource().buffer()),
    );
    assert.deepEqual(counter.assets, ['static/js/Widget.js']);
    for (const asset of manifest.assets)
      assert.equal(asset.sha256, sha256(`asset ${asset.file}`));
  }
});

test('an ordinary entry named as a container cannot expand native provenance', () => {
  const { emitted } = compileManifest({ containerType: 'entry' });
  assert.deepEqual(
    emitted.get('native-main.json')?.assets.map(asset => asset.file),
    ['static/js/main.js'],
  );
  assert.deepEqual(
    emitted.get('native-admin.json')?.assets.map(asset => asset.file),
    ['static/js/admin.js'],
  );
  for (const manifest of emitted.values())
    assert(
      !manifest.sourceModules.some(
        source => source.resource === '../../shared/Counter.tsx',
      ),
    );
});

test('shared chunks and repeated native module visits retain unique validated provenance', () => {
  const { emitted } = compileManifest({ sharedAndRepeatedVisits: true });
  for (const [filename, manifest] of emitted) {
    assert.equal(
      new Set(manifest.assets.map(asset => asset.file)).size,
      manifest.assets.length,
    );
    assert.equal(
      manifest.sourceModules.filter(
        source => source.resource === '../../shared/Counter.tsx',
      ).length,
      1,
    );
    const shared = manifest.sourceModules.filter(
      source => source.resource === 'src/shared/Format.ts',
    );
    assert.equal(shared.length, 1);
    assert.deepEqual(shared[0]?.assets, ['static/js/shared.js']);
    assert.equal(
      manifest.assets.find(asset => asset.file === 'static/js/shared.js')
        ?.sha256,
      sha256('asset static/js/shared.js'),
    );
    const foreignDocument =
      filename === 'native-main.json'
        ? 'static/js/admin.js'
        : 'static/js/main.js';
    assert(!manifest.assets.some(asset => asset.file === foreignDocument));
  }
});
