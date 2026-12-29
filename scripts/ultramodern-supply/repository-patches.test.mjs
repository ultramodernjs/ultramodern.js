import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import { parse, parseAllDocuments } from 'yaml';
import inventory from '../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/patch-inventory.ts';
import { EFFECT_VERSION } from '../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';

const root = new URL('../../', import.meta.url);
/** @param {string} file */
const read = file => fs.readFileSync(new URL(file, root));
/** @param {Uint8Array} bytes */
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const workspace = parse(read('pnpm-workspace.yaml').toString());
const document = parseAllDocuments(read('pnpm-lock.yaml').toString()).at(-1);
assert.ok(document);
/**
 * @typedef {Record<string, Record<string, {specifier:string, version:string}>>} Project
 * @typedef {Record<string, Record<string, string>>} Snapshot
 * @type {{importers: Record<string, Project>, snapshots: Record<string, Snapshot>, packages: Record<string, {resolution: unknown}>, patchedDependencies?: Record<string, string>}}
 */
const lock = document.toJS({ maxAliasCount: -1 });
const supportInputs = JSON.parse(
  read('scripts/ultramodern-support-artifacts/inputs.json').toString(),
);

// Every resolution of a producer-corrected package must be the authenticated
// archive pinned by its owning descriptor, so pnpm must not reapply the
// canonical correction on top of bytes that already carry it.
/** @param {string} packageName @param {string} producerPatchSha256 */
const assertQualifiedArchiveOnly = (packageName, producerPatchSha256) => {
  const descriptors = new Map();
  const specifiers = [];
  for (const importer of Object.keys(lock.importers)) {
    const manifest = JSON.parse(read(`${importer}/package.json`).toString());
    for (const kind of ['nativeArtifacts', 'supportArtifacts']) {
      const descriptor = manifest.ultramodern?.[kind]?.packages?.[packageName];
      if (descriptor != null)
        descriptors.set(JSON.stringify(descriptor), descriptor);
    }
    for (const block of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ]) {
      const specifier = manifest[block]?.[packageName];
      if (specifier != null && specifier !== '')
        specifiers.push([importer, specifier]);
    }
  }
  assert.equal(descriptors.size, 1, `${packageName} descriptor`);
  const [descriptor] = descriptors.values();
  assert.equal(descriptor.patchSha256, producerPatchSha256, packageName);
  assert.ok(specifiers.length > 0, packageName);
  for (const [importer, specifier] of specifiers)
    assert.equal(specifier, descriptor.request, `${importer} ${packageName}`);

  const selector = `${packageName}@${descriptor.version}`;
  assert.equal(Object.hasOwn(workspace.patchedDependencies, selector), false);
  assert.equal(Object.hasOwn(lock.patchedDependencies ?? {}, selector), false);
  const archive = `${packageName}@${descriptor.request}`;
  const packages = Object.keys(lock.packages).filter(key =>
    key.startsWith(`${packageName}@`),
  );
  assert.deepEqual(packages, [archive], packageName);
  assert.deepEqual(lock.packages[archive]?.resolution, {
    integrity: descriptor.integrity,
    tarball: descriptor.request,
  });
  const references = [];
  for (const [key, snapshot] of Object.entries(lock.snapshots)) {
    if (key.startsWith(`${packageName}@`))
      references.push(key.slice(packageName.length + 1));
    for (const block of ['dependencies', 'optionalDependencies']) {
      const reference = snapshot[block]?.[packageName];
      if (reference !== undefined && reference !== '')
        references.push(reference);
    }
  }
  for (const project of Object.values(lock.importers))
    for (const block of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ]) {
      const dependency = project[block]?.[packageName];
      if (dependency !== undefined) references.push(dependency.version);
    }
  assert.ok(references.length > 0, packageName);
  for (const reference of references) {
    assert.equal(reference.split('(')[0], descriptor.request, packageName);
    assert.doesNotMatch(reference, /patch_hash=/u, packageName);
  }
  return descriptor;
};

/** @param {string} packageName @param {string} version */
const retiredPatch = (packageName, version) => {
  const patch = inventory.find(
    item => item.packageName === packageName && item.version === version,
  );
  assert.ok(patch, `${packageName}@${version}`);
  assert.equal(patch.repository, false);
  assert.equal(patch.workspace, null);
  assert.equal(sha256(read(patch.path)), patch.sha256);
  return patch;
};

test('repository router-core resolves only the native archive built from the canonical correction', () => {
  const patch = retiredPatch('@tanstack/router-core', '1.171.39');
  const descriptor = assertQualifiedArchiveOnly(
    '@tanstack/router-core',
    patch.sha256,
  );
  assert.equal(descriptor.version, patch.version);
});

test('repository uses native Effect telemetry without reapplying the historical support correction', () => {
  const support = supportInputs['@effect/opentelemetry'];
  const patch = retiredPatch('@effect/opentelemetry', support.version);
  assert.equal(patch.path, support.patchPath);
  assert.equal(patch.sha256, support.patchSha256);
  const name = '@effect/opentelemetry';
  assert.deepEqual(
    Object.keys(lock.packages).filter(key => key.startsWith(`${name}@`)),
    [`${name}@${EFFECT_VERSION}`],
  );
  for (const project of Object.values(lock.importers)) {
    for (const block of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ]) {
      const dependency = project[block]?.[name];
      if (dependency === undefined) continue;
      assert.equal(dependency.specifier, EFFECT_VERSION);
      assert.equal(dependency.version.split('(')[0], EFFECT_VERSION);
      assert.doesNotMatch(dependency.version, /patch_hash=/u);
    }
  }
});
