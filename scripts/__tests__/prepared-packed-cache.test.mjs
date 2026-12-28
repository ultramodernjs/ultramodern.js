import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildInputs,
  restoreBuild,
  restorePackedManifest,
  snapshotBuild,
  verifyCurrentPreparedBuild,
} from '../ci/prepared-build-cache.mjs';
import { packFiles } from '../ultramodern-artifacts/reconstruct.mjs';

const environment = { CI: 'true' };
const toolchain = { pnpm: '12.11.2' };
const generatedTracked = [
  'packages/runtime/plugin-runtime/static/modern-inline.js',
  'packages/runtime/plugin-runtime/static/modern-run-router-data-fn.js',
  'packages/runtime/plugin-runtime/static/modern-run-window-fn.js',
];
/** @type {Array<'packages' | 'sidecars'>} */
const groups = ['packages', 'sidecars'];
/** @param {string | Buffer} bytes */
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** @param {string} name */
function packageArchive(name, version = '1.0.0') {
  const bytes = Buffer.from(JSON.stringify({ name, version }));
  return packFiles(new Map([['package.json', { bytes, mode: 0o644 }]]));
}

/** @param {import('node:test').TestContext} t */
function fixture(t, { generated = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepared-packed-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  /** @param {string} file @param {string | Buffer} contents */
  const write = (file, contents) => {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, contents);
    return destination;
  };
  write('packages/example/src/index.ts', 'export const value = 1;');
  write(
    'packages/example/package.json',
    JSON.stringify({ name: '@modern-js/example', version: '1.0.0' }),
  );
  if (generated) {
    for (const file of generatedTracked)
      write(file, 'tracked generator source');
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  const inputs = () => buildInputs(root, environment, toolchain);
  return { root, write, inputs };
}

/** @param {ReturnType<typeof fixture>} workspace */
function prepare(workspace) {
  const { root, write, inputs } = workspace;
  const baseline = inputs();
  write('.ci-build-cache/inputs.json', JSON.stringify(baseline));
  write('packages/example/dist/index.js', 'compiled');
  const packageBytes = packageArchive('@modern-js/example');
  const sidecarBytes = packageArchive('@bleedingdev/example');
  const manifest = {
    packages: {
      '@modern-js/example': {
        tarball: write('.ci-build-cache/packed/example.tgz', packageBytes),
        version: '1.0.0',
        integrity: digest(packageBytes),
      },
    },
    sidecars: {
      '@bleedingdev/example': {
        tarball: write('.ci-build-cache/packed/sidecar.tgz', sidecarBytes),
        version: '1.0.0',
        integrity: digest(sidecarBytes),
      },
    },
    allowBuilds: { esbuild: true, example: false },
  };
  const manifestPath = write(
    '.ci-build-cache/packed/packages.json',
    JSON.stringify(manifest),
  );
  return { baseline, manifest, manifestPath, root, write };
}

test('packed snapshots relocate with complete metadata and verified tarballs', t => {
  const source = prepare(fixture(t));
  // Package versions can be inferred from tracked source, unlike sidecars.
  const { integrity, tarball } = source.manifest.packages['@modern-js/example'];
  fs.writeFileSync(
    source.manifestPath,
    JSON.stringify({
      ...source.manifest,
      packages: { '@modern-js/example': { integrity, tarball } },
    }),
  );
  snapshotBuild(source.root + path.sep, source.baseline, source.manifestPath);
  const root = fixture(t).root + path.sep;
  const { key } = buildInputs(root, environment, toolchain);
  fs.rmSync(path.join(source.root, '.ci-build-cache/packed'), {
    recursive: true,
  });
  fs.cpSync(
    path.join(source.root, '.ci-build-cache'),
    path.join(root, '.ci-build-cache'),
    { recursive: true },
  );
  restoreBuild(root, key);
  const relocatedPath = restorePackedManifest(root, key);
  const relocated = JSON.parse(fs.readFileSync(relocatedPath, 'utf8'));
  for (const group of groups) {
    for (const [name, expected] of Object.entries(source.manifest[group])) {
      const actual = relocated[group][name];
      assert.equal(actual.version, '1.0.0');
      assert.equal(actual.integrity, expected.integrity);
      assert.ok(path.isAbsolute(actual.tarball));
      assert.ok(actual.tarball.startsWith(root));
      assert.equal(digest(fs.readFileSync(actual.tarball)), expected.integrity);
    }
  }
  assert.deepEqual(relocated.allowBuilds, source.manifest.allowBuilds);
  assert.equal(verifyCurrentPreparedBuild(root, environment, toolchain), 1);
});

/** @param {Record<string, unknown>} manifest @param {string} property */
function withoutProperty(manifest, property) {
  return Object.fromEntries(
    Object.entries(manifest).filter(([key]) => key !== property),
  );
}

for (const property of ['packages', 'sidecars', 'allowBuilds']) {
  test(`snapshot and restore require ${property} metadata`, t => {
    const prepared = prepare(fixture(t));
    const manifest =
      property === 'sidecars'
        ? { ...prepared.manifest, sidecars: {} }
        : prepared.manifest;
    fs.writeFileSync(prepared.manifestPath, JSON.stringify(manifest));
    const snapshot = snapshotBuild(
      prepared.root,
      prepared.baseline,
      prepared.manifestPath,
    );
    if (property === 'sidecars') {
      const restored = restorePackedManifest(
        prepared.root,
        prepared.baseline.key,
      );
      assert.deepEqual(
        JSON.parse(fs.readFileSync(restored, 'utf8')).sidecars,
        {},
      );
    }
    fs.writeFileSync(
      prepared.manifestPath,
      JSON.stringify(withoutProperty(manifest, property)),
    );
    assert.throws(
      () =>
        snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath),
      /Packed prerequisite manifest is incomplete/u,
    );
    assert.ok(snapshot.packed);
    const packed = {
      archives: snapshot.packed.archives,
      manifest: withoutProperty(snapshot.packed.manifest, property),
    };
    prepared.write(
      '.ci-build-cache/snapshot/manifest.json',
      JSON.stringify({
        ...snapshot,
        packed: { ...packed, digest: digest(JSON.stringify(packed)) },
      }),
    );
    fs.rmSync(path.join(prepared.root, 'packages/example/dist'), {
      recursive: true,
    });
    assert.throws(
      () => restoreBuild(prepared.root, prepared.baseline.key),
      /Packed cache manifest is invalid/u,
    );
    assert.equal(
      fs.existsSync(path.join(prepared.root, 'packages/example/dist/index.js')),
      false,
    );
  });
}

for (const mutation of ['corrupt', 'missing']) {
  test(`${mutation} packed archive rejects restore before any output copy`, t => {
    const prepared = prepare(fixture(t));
    const snapshot = snapshotBuild(
      prepared.root,
      prepared.baseline,
      prepared.manifestPath,
    );
    fs.rmSync(path.join(prepared.root, 'packages/example/dist'), {
      recursive: true,
    });
    assert.ok(snapshot.packed);
    const entry = snapshot.packed.manifest.packages['@modern-js/example'];
    assert.ok(entry);
    const archive = path.join(
      prepared.root,
      '.ci-build-cache/snapshot/packed',
      entry.tarball,
    );
    if (mutation === 'corrupt') fs.writeFileSync(archive, 'corrupted gzip');
    else fs.unlinkSync(archive);
    assert.throws(() => restoreBuild(prepared.root, prepared.baseline.key));
    assert.equal(
      fs.existsSync(path.join(prepared.root, 'packages/example/dist/index.js')),
      false,
    );
  });
}

test('restore rejects false packed metadata before installing outputs', t => {
  const { root, baseline, manifestPath, write } = prepare(fixture(t));
  const snapshot = snapshotBuild(root, baseline, manifestPath);
  assert.ok(snapshot.packed);
  write(
    '.ci-build-cache/snapshot/manifest.json',
    JSON.stringify({ ...snapshot, packed: false }),
  );
  const dist = path.join(root, 'packages/example/dist');
  fs.rmSync(dist, { recursive: true });
  assert.throws(
    () => restoreBuild(root, baseline.key),
    /Packed cache manifest is invalid/u,
  );
  assert.equal(fs.existsSync(dist), false);
});

test('packed metadata mutation rejects restore before any output copy', t => {
  const prepared = prepare(fixture(t));
  const snapshot = snapshotBuild(
    prepared.root,
    prepared.baseline,
    prepared.manifestPath,
  );
  assert.ok(snapshot.packed);
  snapshot.packed.manifest.allowBuilds = {
    ...prepared.manifest.allowBuilds,
    esbuild: false,
  };
  prepared.write(
    '.ci-build-cache/snapshot/manifest.json',
    JSON.stringify(snapshot),
  );
  fs.rmSync(path.join(prepared.root, 'packages/example/dist'), {
    recursive: true,
  });
  assert.throws(() => restoreBuild(prepared.root, prepared.baseline.key));
  assert.equal(
    fs.existsSync(path.join(prepared.root, 'packages/example/dist/index.js')),
    false,
  );
});

test('snapshot rejects archives outside the preparation directory', t => {
  const prepared = prepare(fixture(t));
  const entry = prepared.manifest.packages['@modern-js/example'];
  entry.tarball = prepared.write(
    'outside.tgz',
    packageArchive('@modern-js/example'),
  );
  prepared.write(
    '.ci-build-cache/packed/packages.json',
    JSON.stringify(prepared.manifest),
  );
  assert.throws(() =>
    snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath),
  );
});

test('snapshot rejects tarball symlinks', {
  skip: process.platform === 'win32',
}, t => {
  const prepared = prepare(fixture(t));
  const entry = prepared.manifest.packages['@modern-js/example'];
  const target = prepared.write(
    'outside.tgz',
    packageArchive('@modern-js/example'),
  );
  fs.unlinkSync(entry.tarball);
  fs.symlinkSync(target, entry.tarball);
  assert.throws(() =>
    snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath),
  );
});

test('snapshot rejects archive paths through a descendant directory symlink', {
  skip: process.platform === 'win32',
}, t => {
  const prepared = prepare(fixture(t));
  const target = prepared.write(
    '.ci-build-cache/packed/real/example.tgz',
    packageArchive('@modern-js/example'),
  );
  const link = path.join(prepared.root, '.ci-build-cache/packed/link');
  fs.symlinkSync(path.dirname(target), link);
  prepared.manifest.packages['@modern-js/example'].tarball = path.join(
    link,
    'example.tgz',
  );
  prepared.write(
    '.ci-build-cache/packed/packages.json',
    JSON.stringify(prepared.manifest),
  );
  assert.throws(() =>
    snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath),
  );
});

test('snapshot accepts a preparation path through an ancestor symlink', {
  skip: process.platform === 'win32',
}, t => {
  const prepared = prepare(fixture(t));
  const alias = `${prepared.root}-alias`;
  fs.symlinkSync(prepared.root, alias);
  t.after(() => fs.unlinkSync(alias));
  for (const group of groups) {
    for (const entry of Object.values(prepared.manifest[group])) {
      entry.tarball = path.join(
        alias,
        path.relative(prepared.root, entry.tarball),
      );
    }
  }
  prepared.write(
    '.ci-build-cache/packed/packages.json',
    JSON.stringify(prepared.manifest),
  );
  snapshotBuild(
    prepared.root,
    prepared.baseline,
    path.join(alias, '.ci-build-cache/packed/packages.json'),
  );
});

/** @type {Array<['packages', '@modern-js/example', string, string] | ['sidecars', '@bleedingdev/example', string, string]>} */
const identities = [
  ['packages', '@modern-js/example', '@modern-js/wrong', '1.0.0'],
  ['packages', '@modern-js/example', '@modern-js/example', '2.0.0'],
  ['sidecars', '@bleedingdev/example', '@bleedingdev/example', '2.0.0'],
];
for (const [group, name, archiveName, version] of identities) {
  test(`snapshot rejects archive identity ${archiveName}@${version}`, t => {
    const prepared = prepare(fixture(t));
    const entry =
      group === 'packages'
        ? prepared.manifest.packages[name]
        : prepared.manifest.sidecars[name];
    const bytes = packageArchive(archiveName, version);
    fs.writeFileSync(entry.tarball, bytes);
    entry.integrity = digest(bytes);
    fs.writeFileSync(prepared.manifestPath, JSON.stringify(prepared.manifest));
    assert.throws(
      () =>
        snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath),
      /identity mismatch/u,
    );
  });
}

test('snapshot rejects matching archive metadata for a different tracked source version', t => {
  const prepared = prepare(fixture(t));
  const entry = prepared.manifest.packages['@modern-js/example'];
  const bytes = packageArchive('@modern-js/example', '2.0.0');
  fs.writeFileSync(entry.tarball, bytes);
  entry.version = '2.0.0';
  entry.integrity = digest(bytes);
  prepared.write(
    '.ci-build-cache/packed/packages.json',
    JSON.stringify(prepared.manifest),
  );
  assert.throws(() =>
    snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath),
  );
});

test('prepared verification rejects output changes and stale source or toolchain', t => {
  const prepared = prepare(fixture(t));
  snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath);
  assert.equal(
    verifyCurrentPreparedBuild(prepared.root, environment, toolchain),
    1,
  );
  prepared.write('packages/example/dist/index.js', 'changed compiled output');
  assert.throws(() =>
    verifyCurrentPreparedBuild(prepared.root, environment, toolchain),
  );
  assert.throws(() =>
    restorePackedManifest(prepared.root, prepared.baseline.key),
  );
  restoreBuild(prepared.root, prepared.baseline.key);
  prepared.write('packages/example/src/index.ts', 'changed source');
  assert.throws(() =>
    verifyCurrentPreparedBuild(prepared.root, environment, toolchain),
  );
  prepared.write('packages/example/src/index.ts', 'export const value = 1;');
  assert.throws(() =>
    verifyCurrentPreparedBuild(prepared.root, environment, { pnpm: '12.8.2' }),
  );
  assert.throws(() =>
    verifyCurrentPreparedBuild(
      prepared.root,
      { CI: 'true', SKIP_DTS: 'true' },
      toolchain,
    ),
  );
});

test('prepared verification checks current output permissions', {
  skip: process.platform === 'win32',
}, t => {
  const prepared = prepare(fixture(t));
  snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath);
  const output = path.join(prepared.root, 'packages/example/dist/index.js');
  fs.chmodSync(output, (fs.statSync(output).mode & 0o777) ^ 0o100);
  assert.throws(() =>
    verifyCurrentPreparedBuild(prepared.root, environment, toolchain),
  );
});

test('restore rejects a dangling output symlink before copying earlier outputs', {
  skip: process.platform === 'win32',
}, t => {
  const prepared = prepare(fixture(t));
  prepared.write('packages/example/dist/z.js', 'later output');
  snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath);
  fs.rmSync(path.join(prepared.root, 'packages/example/dist'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(prepared.root, 'packages/example/dist'));
  const external = fs.mkdtempSync(
    path.join(os.tmpdir(), 'prepared-packed-external-'),
  );
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  const target = path.join(external, 'not-created.js');
  fs.symlinkSync(
    target,
    path.join(prepared.root, 'packages/example/dist/z.js'),
  );
  assert.throws(() => restoreBuild(prepared.root, prepared.baseline.key));
  assert.equal(fs.existsSync(target), false);
  assert.equal(
    fs.existsSync(path.join(prepared.root, 'packages/example/dist/index.js')),
    false,
  );
});

test('restore rejects a dangling packed-manifest symlink before copying outputs', {
  skip: process.platform === 'win32',
}, t => {
  const prepared = prepare(fixture(t));
  snapshotBuild(prepared.root, prepared.baseline, prepared.manifestPath);
  const restoredPath = restorePackedManifest(
    prepared.root,
    prepared.baseline.key,
  );
  fs.unlinkSync(restoredPath);
  fs.rmSync(path.join(prepared.root, 'packages/example/dist'), {
    recursive: true,
  });
  const external = fs.mkdtempSync(
    path.join(os.tmpdir(), 'prepared-packed-external-'),
  );
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  const target = path.join(external, 'not-created.json');
  fs.symlinkSync(target, restoredPath);
  assert.throws(() => restoreBuild(prepared.root, prepared.baseline.key));
  assert.equal(fs.existsSync(target), false);
  assert.equal(
    fs.existsSync(path.join(prepared.root, 'packages/example/dist/index.js')),
    false,
  );
});

test('only manifested generated static changes can satisfy prepared verification', t => {
  const prepared = prepare(fixture(t, { generated: true }));
  const { root, baseline, manifestPath, write } = prepared;
  snapshotBuild(root, baseline, manifestPath);
  for (const file of generatedTracked) {
    write(file, 'generated build output');
    assert.throws(
      () => verifyCurrentPreparedBuild(root, environment, toolchain),
      /input changed/u,
    );
    snapshotBuild(root, baseline, manifestPath);
    verifyCurrentPreparedBuild(root, environment, toolchain);
  }
});
