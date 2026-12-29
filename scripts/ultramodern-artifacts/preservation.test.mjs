import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fixture } from '../ultramodern-renderers/native-artifacts/fixtures.test-support.mjs';
import * as native from '../ultramodern-renderers/native-artifacts/protocol.mjs';
import {
  canonicalTarSha256,
  packFiles as historicalPackFiles,
} from './native-pack.test-reference.mjs';
import { artifactPolicy, bindArtifactProtocol } from './protocol.mjs';
import {
  reconstructArtifact,
  validateRecipe,
  verifySourceQualification,
} from './reconstruct.mjs';
import { verifyPayloads } from './release.mjs';
import { authenticateDescriptor } from './transport.mjs';

// These are fabricated control archives, not production release receipts.
// Gzip output varies between Node providers' zlib builds. Require exact old/new
// compressed bytes in the SAME runtime, and pin ALL uncompressed tar bytes across
// runtimes. Only the two proven archive-integrity fields may vary in the goldens.
/**
 * @typedef {keyof typeof canonicalTarSha256} Stage
 * @typedef {Map<string,Buffer>} Archives
 * @typedef {import('./transport.mjs').Manifest} Manifest
 */
/** @param {'manifest'|'reconstruction'} kind */
function readGolden(kind) {
  const bytes = fs.readFileSync(
    new URL(`./native-${kind}.golden`, import.meta.url),
  );
  assert.equal(
    native.sha256(bytes),
    kind === 'manifest'
      ? '4d79ab61a7e046a1b4840aac86a48003501f1fadb0b2db690b176bfd137525c7'
      : '46518f5ffe91e66b63066e6bbca49b7e559752530e46ef40c9650f4d7c26935f',
    'Untouched historical golden bytes',
  );
  return bytes;
}

const historical = bindArtifactProtocol({
  ...artifactPolicy(native),
  cohort: Object.fromEntries(
    Object.entries(
      JSON.parse(readGolden('manifest').toString('utf8')).packages,
    ).map(([name, item]) => [name, item.version]),
  ),
});

/**
 * @param {Manifest} golden
 * @param {string} name
 * @param {Stage} stage
 */
function controlFiles(golden, name, stage) {
  const item = golden.packages[name];
  assert(item !== undefined);
  const pkg = {
    name,
    version: item.version,
    ...(name === '@octanejs/tanstack-router'
      ? {
          peerDependencies: {
            '@tanstack/router-core':
              golden.packages['@tanstack/router-core']?.version,
          },
        }
      : {}),
  };
  return new Map([
    ['package.json', { bytes: Buffer.from(JSON.stringify(pkg)), mode: 0o644 }],
    ['LICENSE', { bytes: Buffer.from('unit control license'), mode: 0o644 }],
    [
      'index.js',
      {
        bytes: Buffer.from(`export const control = ${stage === 'fixture'};\n`),
        mode: 0o644,
      },
    ],
  ]);
}

/**
 * @param {Buffer} bytes
 * @param {Manifest} golden
 * @param {string} name
 * @param {Stage} stage
 */
function assertArchiveParity(bytes, golden, name, stage) {
  const reference = historicalPackFiles(controlFiles(golden, name, stage));
  const pinned = Object.entries(canonicalTarSha256[stage]).find(
    ([key]) => key === name,
  )?.[1];
  assert(pinned !== undefined);
  assert.equal(
    native.sha256(gunzipSync(reference)),
    pinned,
    `${name}: historical tar pin`,
  );
  assert.equal(
    native.sha256(gunzipSync(bytes)),
    pinned,
    `${name}: actual tar pin`,
  );
  assert.deepEqual(
    bytes,
    reference,
    `${name}: pre/post extraction compressed bytes`,
  );
}

/**
 * @param {Buffer} bytes
 * @param {Buffer} goldenBytes
 * @param {Archives} archives
 * @param {Archives} upstreamArchives
 * @param {Stage} stage
 */
function assertGoldenParity(
  bytes,
  goldenBytes,
  archives,
  upstreamArchives,
  stage,
) {
  const expected = JSON.parse(goldenBytes.toString('utf8'));
  const names = Object.keys(expected.packages);
  assert.deepEqual([...archives.keys()].sort(), [...names].sort());
  assert.deepEqual([...upstreamArchives.keys()].sort(), [...names].sort());
  for (const name of names) {
    // Validate both actual archive byte streams BEFORE allowing either digest
    // substitution. No other fields are removed, replaced or ignored.
    const archive = archives.get(name);
    const upstream = upstreamArchives.get(name);
    assert(archive !== undefined && upstream !== undefined);
    assertArchiveParity(archive, expected, name, stage);
    assertArchiveParity(upstream, expected, name, 'fixture');
    expected.packages[name].integrity = native.integrity(archive);
    expected.packages[name].upstream.integrity = native.integrity(upstream);
  }
  // Serialize only the expected golden; compare actual bytes verbatim so key
  // ordering, whitespace and every non-archive field remain part of the contract.
  assert.deepEqual(
    bytes,
    Buffer.from(`${JSON.stringify(expected, null, 2)}\n`),
  );
}

/**
 * @param {ReturnType<typeof fixture>} f
 */
function fixtureArchives(f) {
  return new Map(
    Object.entries(f.manifest.packages).map(([name, item]) => {
      const bytes = f.payloads.get(native.assetFilename(name, item.version));
      assert(bytes !== undefined, `Missing fixture archive for ${name}`);
      return [name, bytes];
    }),
  );
}

test('native manifest preserves historical bytes except proven provider-local archive pins', () => {
  const golden = readGolden('manifest');
  const f = fixture(historical);
  const archives = fixtureArchives(f);
  const bytes = historical.manifestBytes(f.manifest);
  assertGoldenParity(bytes, golden, archives, archives, 'fixture');
  assert.deepEqual(f.payloads.get(native.manifestFilename), bytes);
  assert.equal(f.descriptor.manifest.integrity, native.integrity(bytes));
});

test('actual reconstruction preserves four historical archives and strict manifest parity', async t => {
  const ownedTempDir = process.env['OWNED_TEMP_DIR'];
  assert(ownedTempDir, 'Use owned-temp-dir');
  const root = fs.mkdtempSync(path.join(ownedTempDir, 'golden-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(historical);
  const patch = Buffer.from(
    '--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-export const control = true;\n+export const control = false;\n',
  );
  const patchPath = path.join(root, 'control.patch');
  fs.writeFileSync(patchPath, patch);
  const recipe = {
    packages: Object.fromEntries(
      Object.entries(f.manifest.packages).map(([name, item]) => [
        name,
        {
          upstream: item.upstream,
          patchPath,
          patchSha256: native.sha256(patch),
        },
      ]),
    ),
    qualifySource() {},
    qualifyPacked() {},
  };
  const directory = path.join(root, 'out');
  await reconstructArtifact({
    protocol: historical,
    recipe,
    producer: f.producer,
    directory,
    fetchArtifact: url => {
      const name = Object.keys(recipe.packages).find(
        name => recipe.packages[name]?.upstream.request === url,
      );
      assert(name !== undefined);
      const item = f.manifest.packages[name];
      assert(item !== undefined);
      return f.fetchArtifact(item.request);
    },
  });
  const golden = readGolden('reconstruction');
  const manifestBytes = fs.readFileSync(
    path.join(directory, native.manifestFilename),
  );
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.deepEqual(
    fs.readdirSync(directory).sort(),
    [
      native.manifestFilename,
      ...Object.entries(JSON.parse(golden.toString('utf8')).packages).map(
        ([name, { version }]) => native.assetFilename(name, version),
      ),
    ].sort(),
  );
  const archives = new Map();
  for (const [name, item] of Object.entries(manifest.packages)) {
    const bytes = fs.readFileSync(
      path.join(directory, native.assetFilename(name, item.version)),
    );
    assert.equal(native.integrity(bytes), item.integrity);
    archives.set(name, bytes);
  }
  assertGoldenParity(
    manifestBytes,
    golden,
    archives,
    fixtureArchives(f),
    'reconstructed',
  );
});

test('golden parity rejects fabricated content, metadata, inventory and compressed-byte mutations', () => {
  const goldenBytes = readGolden('manifest');
  const golden = JSON.parse(goldenBytes.toString('utf8'));
  const f = fixture(historical);
  const archives = fixtureArchives(f);
  const name = Object.keys(golden.packages)[0];
  assert(name !== undefined);
  /** @type {Record<string,(files:ReturnType<typeof controlFiles>)=>void>} */
  const mutations = {
    content(files) {
      const entry = files.get('index.js');
      assert(entry !== undefined);
      entry.bytes = Buffer.from('export const control = false;\n');
    },
    mode(files) {
      const entry = files.get('index.js');
      assert(entry !== undefined);
      entry.mode = 0o755;
    },
    inventory(files) {
      files.set('extra.js', { bytes: Buffer.from('extra'), mode: 0o644 });
    },
  };
  for (const [label, mutate] of Object.entries(mutations)) {
    const files = controlFiles(golden, name, 'fixture');
    mutate(files);
    const altered = new Map(archives);
    altered.set(name, historicalPackFiles(files));
    const manifest = structuredClone(f.manifest);
    // Update the digest honestly: failure must be due to archive parity, not a
    // stale digest or corrupt gzip. These are deliberately fabricated controls.
    assert(manifest.packages[name] !== undefined);
    manifest.packages[name].integrity = native.integrity(altered.get(name));
    assert.throws(
      () =>
        assertGoldenParity(
          historical.manifestBytes(manifest),
          goldenBytes,
          altered,
          archives,
          'fixture',
        ),
      /actual tar pin/u,
      label,
    );
  }
  const original = archives.get(name);
  assert(original !== undefined);
  const recompressed = new Map(archives);
  recompressed.set(name, gzipSync(gunzipSync(original), { level: 1 }));
  const manifest = structuredClone(f.manifest);
  assert(manifest.packages[name] !== undefined);
  manifest.packages[name].integrity = native.integrity(recompressed.get(name));
  assert.throws(
    () =>
      assertGoldenParity(
        historical.manifestBytes(manifest),
        goldenBytes,
        recompressed,
        archives,
        'fixture',
      ),
    /pre\/post extraction compressed bytes/u,
  );
  const changedUpstream = new Map(archives);
  changedUpstream.set(
    name,
    historicalPackFiles(controlFiles(golden, name, 'reconstructed')),
  );
  const upstreamManifest = structuredClone(f.manifest);
  assert(upstreamManifest.packages[name] !== undefined);
  upstreamManifest.packages[name].upstream.integrity = native.integrity(
    changedUpstream.get(name),
  );
  assert.throws(
    () =>
      assertGoldenParity(
        historical.manifestBytes(upstreamManifest),
        goldenBytes,
        archives,
        changedUpstream,
        'fixture',
      ),
    /actual tar pin/u,
  );
  const changedProvenance = structuredClone(f.manifest);
  assert(changedProvenance.packages[name] !== undefined);
  changedProvenance.packages[name].patchSha256 = 'd'.repeat(64);
  assert.throws(() =>
    assertGoldenParity(
      historical.manifestBytes(changedProvenance),
      goldenBytes,
      archives,
      archives,
      'fixture',
    ),
  );
  assert.throws(() =>
    assertGoldenParity(
      Buffer.concat([historical.manifestBytes(f.manifest), Buffer.from('\n')]),
      goldenBytes,
      archives,
      archives,
      'fixture',
    ),
  );
});

function otherProtocol(overrides = {}) {
  return bindArtifactProtocol({
    protocol: 'unit.other-artifacts.v1',
    repository: native.repository,
    repositoryId: native.repositoryId,
    workflow: '.github/workflows/unit-other.yml',
    cohort: { 'unit-control': '1.0.0' },
    manifestFilename: 'unit-other.json',
    tagPrefix: 'unit-other',
    releaseTitle: 'Unit other artifacts',
    reconstructionPrefix: 'unit-other-',
    /** @param {unknown} value */
    validateUpstream(value) {
      native.exactKeys(value, ['authority', 'integrity'], 'unit npm authority');
      assert.equal(value.authority, 'authenticated-npm-source');
      native.digest(value.integrity);
    },
    ...overrides,
  });
}

test('bound protocols reject mixing, external policy input and substituted controls before transport', async () => {
  const f = fixture();
  const other = otherProtocol();
  await assert.rejects(
    authenticateDescriptor({
      protocol: other,
      descriptor: f.descriptor,
      readGithub: () => assert.fail('must not make a network request'),
    }),
  );
  assert.throws(() =>
    verifyPayloads({
      protocol: other,
      descriptor: f.descriptor,
      payloads: f.payloads,
    }),
  );
  assert.throws(() =>
    artifactPolicy(JSON.parse(JSON.stringify({ protocol: native.protocol }))),
  );
  assert.throws(() =>
    artifactPolicy({
      ...native,
      cohort: { ...native.cohort, 'unit-control': '1.0.0' },
    }),
  );
  assert.throws(() => artifactPolicy({ ...native, validateDescriptor() {} }));
  const recipe = {
    packages: f.manifest.packages,
    qualifySource() {},
    qualifyPacked() {},
  };
  assert.throws(() => validateRecipe({ protocol: other, recipe }));
});

test('trusted npm-source authority can omit Git commit without relaxing native upstream validation', async () => {
  const evidence = {
    'unit-control': { sourceBytes: Buffer.from('actual unit npm source') },
  };
  const other = otherProtocol({
    /** @param {typeof recipe} recipeInput @param {typeof evidence} proof */
    async verifySourceQualification(recipeInput, proof) {
      assert.equal(
        native.integrity(proof['unit-control'].sourceBytes),
        recipeInput.packages['unit-control'].upstream.integrity,
      );
    },
  });
  const upstream = {
    authority: 'authenticated-npm-source',
    integrity: native.integrity(evidence['unit-control'].sourceBytes),
  };
  other.validateUpstream(upstream, 'unit-control', '1.0.0');
  assert.throws(() =>
    native.validateUpstream(upstream, 'unit-control', '1.0.0'),
  );
  const recipe = {
    packages: {
      'unit-control': {
        upstream,
        patchPath: 'unit.patch',
        patchSha256: 'a'.repeat(64),
      },
    },
    qualifySource() {},
    qualifyPacked() {},
  };
  validateRecipe({ protocol: other, recipe });
  await verifySourceQualification({ protocol: other, recipe, evidence });
  const rejected = verifySourceQualification({
    protocol: other,
    recipe,
    evidence: { 'unit-control': { sourceBytes: Buffer.from('tampered') } },
  });
  assert(rejected instanceof Promise);
  await assert.rejects(rejected);
  assert.throws(() =>
    verifySourceQualification({ protocol: other, recipe, evidence: {} }),
  );
});

test('native entry and shared engine load with every non-builtin bare import forbidden', () => {
  const entry = new URL(
    '../ultramodern-renderers/native-artifacts/main.mjs',
    import.meta.url,
  ).href;
  const script = `
    import { registerHooks, isBuiltin } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (!isBuiltin(specifier) && !specifier.startsWith('.') && !specifier.startsWith('file:') && !specifier.startsWith('/')) throw new Error('Forbidden bare dependency: ' + specifier);
      return next(specifier, context);
    }});
    await import(${JSON.stringify(entry)});
  `;
  assert(isBuiltin('node:module'));
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: 'pipe',
  });
});
