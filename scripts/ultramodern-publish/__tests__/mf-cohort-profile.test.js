const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const test = require('node:test');
const recipes = () =>
  JSON.parse(
    fs.readFileSync(
      new URL(
        '../../ultramodern-supply/sidecar-candidates-20261116.json',
        `file://${__filename}`,
      ),
      'utf8',
    ),
  );

test('closed sidecar profiles reject incomplete, duplicate, or changed inputs', async () => {
  const {
    sidecarProfile,
    assertSidecarProfileDependencies,
    assertSidecarProfileRecipes,
  } = await import('../sidecar-profiles.mjs');
  const { readSidecarBundleInputs } = await import('../sidecar-bundle.mjs');
  const packages = readSidecarBundleInputs('mf-cohort');
  assertSidecarProfileDependencies('mf-cohort', packages);
  assertSidecarProfileRecipes('mf-cohort', recipes());
  for (const name of ['mf-sdk', 'tanstack-redact'])
    assertSidecarProfileDependencies(name, readSidecarBundleInputs(name));
  for (const bad of [
    packages.slice(1),
    [...packages, packages[0]],
    packages.map((p, index) => (index ? p : { ...p, version: '2.9.4' })),
  ]) {
    assert.throws(
      () => assertSidecarProfileDependencies('mf-cohort', bad),
      /closed profile/u,
    );
  }
  for (const change of [
    list => list.filter(recipe => recipe.id !== 'mf-runtime'),
    list => {
      list.find(recipe => recipe.id === 'mf-runtime').fork.version = '2.9.6';
      return list;
    },
    list => {
      list.find(recipe => recipe.id === 'mf-runtime').upstream.version =
        '2.9.2';
      return list;
    },
    list => {
      list.find(
        recipe => recipe.id === 'mf-runtime',
      ).manifestChanges.dependencies['@module-federation/sdk'] = '2.9.3';
      return list;
    },
    list => {
      list.find(
        recipe => recipe.id === 'mf-enhanced',
      ).manifestChanges.peerDependencies = { webpack: '^5.0.0' };
      return list;
    },
  ])
    assert.throws(
      () => assertSidecarProfileRecipes('mf-cohort', change(recipes())),
      /Closed mf-cohort/u,
    );
  assert.throws(
    () => sidecarProfile('mf-cohort-extra'),
    /Unknown sidecar profile/u,
  );
});

test('Modern.js config types activate the qualified recipe and preserve every canonical correction', async () => {
  const { sidecarProfileRecipes } = await import('../sidecar-profiles.mjs');
  const active = JSON.parse(
    fs.readFileSync(
      new URL('../../ultramodern-supply/sidecars.json', `file://${__filename}`),
      'utf8',
    ),
  );
  const selected = sidecarProfileRecipes('mf-cohort');
  const recipe = selected.find(item => item.id === 'mf-modern-js-v3');
  const original = active.find(item => item.id === recipe.id);
  assert.deepEqual(recipe, original);
  const readPatch = name =>
    fs.readFileSync(
      new URL(`../../../${name}`, `file://${__filename}`),
      'utf8',
    );
  const canonical = readPatch(
    'patches/@module-federation__modern-js-v3@2.9.3.patch',
  );
  const candidate = readPatch(recipe.patch.path);
  assert.equal(
    createHash('sha256').update(candidate).digest('hex'),
    recipe.patch.sha256,
  );
  assert.ok(candidate.startsWith(canonical));
});

test('MF qualification uses the framework locked Rspack compiler as a direct input', async () => {
  const { sidecarProfile } = await import('../sidecar-profiles.mjs');
  const profile = sidecarProfile('mf-cohort');
  const { parsePnpmLockfile } = await import(
    '../../lib/parse-pnpm-lockfile.mjs'
  );
  const lock = parsePnpmLockfile(
    fs.readFileSync(
      new URL('../../../pnpm-lock.yaml', `file://${__filename}`),
      'utf8',
    ),
  );
  const framework = lock.importers['packages/solutions/app-tools-extensions'];
  const rsbuildVersion = framework.devDependencies['@rsbuild/core'].version;
  const rsbuild = lock.snapshots[`@rsbuild/core@${rsbuildVersion}`];
  const rspackVersion = rsbuild.dependencies['@rspack/core'];
  const qualified = profile.qualificationDependencies['@rspack/core'];
  assert.equal(qualified, rspackVersion.split('(')[0]);
  assert(Object.hasOwn(lock.packages, `@rspack/core@${qualified}`));
  assert(Object.hasOwn(lock.snapshots, `@rspack/core@${rspackVersion}`));
});
