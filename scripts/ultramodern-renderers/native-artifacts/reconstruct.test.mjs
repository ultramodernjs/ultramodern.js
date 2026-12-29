import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { reconstructPackage } from '../../ultramodern-artifacts/reconstruct.mjs';
import {
  inspectNpmTarball,
  readNpmTarballFile,
} from '../../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { fixture } from './fixtures.test-support.mjs';
import * as protocol from './protocol.mjs';
import { assetFilename, cohort, sha256 } from './protocol.mjs';
import { applyExactPatch, packFiles, reconstruct } from './reconstruct.mjs';

/** @param {import('node:test').TestContext} t */
function root(t) {
  const ownedTempDir = process.env['OWNED_TEMP_DIR'];
  assert(ownedTempDir, 'Use owned-temp-dir');
  const directory = fs.mkdtempSync(path.join(ownedTempDir, 'native-producer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
/** @param {ReturnType<typeof fixture>} f */
function cohortPackages(f) {
  /** @type {Record<string,typeof f.manifest.packages.octane>} */
  const packages = f.manifest.packages;
  return Object.keys(cohort).map(name => {
    const pkg = packages[name];
    assert(pkg, name);
    return { name, ...pkg };
  });
}
test('deterministically packs actual npm bytes and modes', () => {
  const files = new Map([
    [
      'package.json',
      {
        bytes: Buffer.from('{"name":"control","version":"1.0.0"}'),
        mode: 0o644,
      },
    ],
    ['cli.js', { bytes: Buffer.from('control'), mode: 0o755 }],
  ]);
  const bytes = packFiles(files);
  assert.deepEqual(bytes, packFiles(new Map([...files].reverse())));
  const inspected = inspectNpmTarball(bytes);
  assert.equal(
    inspected.files.find(file => file.path === 'cli.js')?.mode,
    0o755,
  );
  assert.throws(
    () => readNpmTarballFile(inspected, 'absent.js'),
    /missing absent\.js/u,
  );
});
test('tarball inspection rejects malformed identities and dependency tables', () => {
  const identity = { name: 'control', version: '1.0.0' };
  for (const manifest of [
    null,
    { name: 'control' },
    { ...identity, version: 1 },
    { ...identity, dependencies: [] },
    { ...identity, peerDependencies: { react: null } },
    { ...identity, bin: { cli: false } },
  ]) {
    const bytes = Buffer.from(JSON.stringify(manifest));
    const packed = packFiles(
      new Map([['package.json', { bytes, mode: 0o644 }]]),
    );
    assert.throws(() => inspectNpmTarball(packed), /npm tarball/u);
  }
});
test('zero fuzz rejects offsets, reversed patches, and traversal', t => {
  const directory = root(t);
  const patch = Buffer.from(
    '--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-old\n+new\n',
  );
  fs.writeFileSync(path.join(directory, 'index.js'), 'old\n');
  applyExactPatch(patch, directory);
  assert.equal(
    fs.readFileSync(path.join(directory, 'index.js'), 'utf8'),
    'new\n',
  );
  assert.throws(() => applyExactPatch(patch, directory));
  fs.writeFileSync(path.join(directory, 'index.js'), 'extra\nold\n');
  assert.throws(() => applyExactPatch(patch, directory), /Non-exact/u);
  assert.throws(
    () =>
      applyExactPatch(
        Buffer.from(patch.toString().replaceAll('index.js', '../outside')),
        directory,
      ),
    /traversal/u,
  );
});
test('reconstructs complete authenticated upstream archives using only exact canonical patch bytes', async t => {
  const f = fixture();
  const packages = cohortPackages(f);
  const directory = root(t);
  const patch = Buffer.from(
    '--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-export const control = true;\n+export const control = false;\n',
  );
  const patchPath = path.join(directory, 'control.patch');
  fs.writeFileSync(patchPath, patch);
  const recipe = {
    packages: Object.fromEntries(
      packages.map(({ name, upstream }) => [
        name,
        {
          upstream,
          patchPath,
          patchSha256: sha256(patch),
        },
      ]),
    ),
    qualifySource() {},
    qualifyPacked() {},
  };
  /** @param {string} url */
  const fetchArtifact = async url => {
    const pkg = packages.find(item => item.upstream.request === url);
    assert(pkg);
    return f.fetchArtifact(pkg.request);
  };
  const output = path.join(directory, 'out');
  const manifest = await reconstruct({
    recipe,
    producer: f.producer,
    directory: output,
    fetchArtifact,
  });
  assert.deepEqual(fs.readdirSync(output).sort(), [
    'native-artifacts.json',
    'octane-0.20.0.tgz',
    'octanejs-rspack-plugin-0.2.12.tgz',
    'octanejs-tanstack-router-0.3.6.tgz',
    'tanstack-router-core-1.171.39.tgz',
  ]);
  for (const [name, { version }] of Object.entries(manifest.packages)) {
    const bytes = fs.readFileSync(
      path.join(output, assetFilename(name, version)),
    );
    assert.deepEqual(
      await reconstructPackage({
        protocol,
        name,
        input: recipe.packages[name],
        directory,
        fetchArtifact,
      }),
      bytes,
      `${name}: selected-only and whole-cohort reconstruction bytes`,
    );
    const packed = inspectNpmTarball(bytes);
    assert.equal(packed.packageJson.name, name);
    assert.equal(packed.packageJson.version, version);
    assert.equal(
      readNpmTarballFile(packed, 'index.js').toString(),
      'export const control = false;\n',
    );
  }
  for (const fail of ['patch', 'integrity', 'license']) {
    const name = 'octane';
    const item = recipe.packages[name];
    assert(item);
    const original = structuredClone(item);
    if (fail === 'patch') item.patchSha256 = 'f'.repeat(64);
    if (fail === 'integrity') {
      const router = packages.find(pkg => pkg.name === '@tanstack/router-core');
      assert(router);
      item.upstream.integrity = router.integrity;
    }
    if (fail === 'license') item.upstream.licenseSha256 = 'f'.repeat(64);
    await assert.rejects(
      reconstruct({
        recipe,
        producer: f.producer,
        directory: path.join(directory, fail),
        fetchArtifact,
      }),
    );
    recipe.packages[name] = original;
  }
});

test('source qualification binds actual source, built patch and source/npm license bytes', async () => {
  const { verifySourceQualification } = await import('./reconstruct.mjs');
  const f = fixture();
  const packages = cohortPackages(f);
  const builtPatchBytes = Buffer.from('unit patch');
  /** @type {Record<string,import('./source-qualification.mjs').Receipt>} */
  const evidence = Object.fromEntries(
    Object.keys(cohort).map(name => [
      name,
      {
        sourceArchiveBytes: Buffer.from('unit source'),
        builtPatchBytes: Buffer.from(builtPatchBytes),
        licenseBytes: Buffer.from('unit control license'),
      },
    ]),
  );
  const recipe = {
    packages: Object.fromEntries(
      packages.map(({ name, upstream }) => [
        name,
        {
          upstream,
          patchPath: 'unit.patch',
          patchSha256: sha256(builtPatchBytes),
        },
      ]),
    ),
    qualifySource() {
      return evidence;
    },
    qualifyPacked() {
      assert.fail();
    },
  };
  verifySourceQualification(recipe, evidence);
  /** @type {(keyof import('./source-qualification.mjs').Receipt)[]} */
  const keys = ['sourceArchiveBytes', 'builtPatchBytes', 'licenseBytes'];
  for (const key of keys) {
    const altered = Object.fromEntries(
      Object.entries(evidence).map(([name, proof]) => [name, { ...proof }]),
    );
    const octane = altered['octane'];
    assert(octane);
    octane[key] = Buffer.from('substituted');
    assert.throws(() => verifySourceQualification(recipe, altered));
  }
});
