const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

/** @typedef {import('../sidecar-profiles.mjs').Candidate} Recipe */
/** @returns {Recipe[]} */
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
  const { assertSidecarProfileDependencies, assertSidecarProfileRecipes } =
    await import('../sidecar-profiles.mjs');
  const { readSidecarBundleInputs } = await import('../sidecar-bundle.mjs');
  const packages = readSidecarBundleInputs('mf-cohort');
  const [first] = packages;
  assert.ok(first);
  for (const bad of [
    packages.slice(1),
    [...packages, first],
    packages.map((p, index) => (index === 0 ? { ...p, version: '2.9.4' } : p)),
  ]) {
    assert.throws(
      () => assertSidecarProfileDependencies('mf-cohort', bad),
      /closed profile/u,
    );
  }
  /** @param {Recipe[]} list @param {string} id */
  function requiredRecipe(list, id) {
    const recipe = list.find(item => item.id === id);
    assert.ok(recipe, id);
    return recipe;
  }
  /** @type {Array<(list: Recipe[]) => Recipe[]>} */
  const changes = [
    list => list.filter(recipe => recipe.id !== 'mf-runtime'),
    list => {
      requiredRecipe(list, 'mf-runtime').fork.version = '2.9.6';
      return list;
    },
    list => {
      requiredRecipe(list, 'mf-runtime').upstream.version = '2.9.2';
      return list;
    },
    list => {
      const changes = requiredRecipe(list, 'mf-runtime').manifestChanges;
      assert.ok(changes?.dependencies);
      changes.dependencies['@module-federation/sdk'] = '2.9.3';
      return list;
    },
    list => {
      const changes = requiredRecipe(list, 'mf-enhanced').manifestChanges;
      assert.ok(changes);
      changes.peerDependencies = { webpack: '^5.0.0' };
      return list;
    },
  ];
  for (const change of changes)
    assert.throws(
      () => assertSidecarProfileRecipes('mf-cohort', change(recipes())),
      /Closed mf-cohort/u,
    );
});

test('Modern.js config types activate the qualified recipe and preserve every canonical correction', async () => {
  const { sidecarProfileRecipes } = await import('../sidecar-profiles.mjs');
  /** @type {import('../../ultramodern-supply/verify-sidecars.mjs').ArtifactRecipe[]} */
  const active = JSON.parse(
    fs.readFileSync(
      new URL('../../ultramodern-supply/sidecars.json', `file://${__filename}`),
      'utf8',
    ),
  );
  const selected = sidecarProfileRecipes('mf-cohort');
  const recipe = selected.find(item => item.id === 'mf-modern-js-v3');
  assert.ok(recipe?.patch);
  const original = active.find(item => item.id === recipe.id);
  assert.deepEqual(recipe, original);
  /** @param {string} name */
  const readPatch = name =>
    fs.readFileSync(
      new URL(`../../../${name}`, `file://${__filename}`),
      'utf8',
    );
  const canonical = readPatch(
    'patches/@module-federation__modern-js-v3@2.9.3.patch',
  );
  const candidate = readPatch(recipe.patch.path);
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
