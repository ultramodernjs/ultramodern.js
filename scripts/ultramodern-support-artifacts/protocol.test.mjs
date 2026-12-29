import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildEnvironment } from '../ultramodern-dependencies/otel-corrections/portable.mjs';
import { currentProducer, main } from './main.mjs';
import { inputs, supportProtocol as p } from './protocol.mjs';
import { readRecipes, releaseRecipe } from './recipes.mjs';
import { validateRecipe, verifySourceQualification } from './reconstruct.mjs';

const source = 'a'.repeat(40);
const producer = {
  repository: p.repository,
  repositoryId: p.repositoryId,
  workflow: p.workflow,
  source,
  runId: 1,
  runAttempt: 1,
  tag: `support-artifacts-${source}-1-1`,
};
function manifest() {
  return {
    protocol: p.protocol,
    producer: { ...producer },
    packages: Object.fromEntries(
      Object.entries(p.cohort).map(([name, version]) => [
        name,
        {
          version,
          request: p.releaseUrl(producer, p.assetFilename(name, version)),
          integrity: p.integrity(Buffer.from(name)),
          upstream: structuredClone(inputs[name].upstream),
          patchSha256: inputs[name].patchSha256,
        },
      ]),
    ),
  };
}
/** @param {ReturnType<typeof manifest>} m @param {string} name */
function packageItem(m, name) {
  const item = m.packages[name];
  assert(item, name);
  return item;
}
const producerEnv = {
  GITHUB_REPOSITORY: p.repository,
  GITHUB_REPOSITORY_ID: String(p.repositoryId),
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: 'refs/heads/main-ultramodern',
  GITHUB_ACTOR: 'BleedingDev',
  GITHUB_TRIGGERING_ACTOR: 'BleedingDev',
  GITHUB_WORKFLOW_REF: `${p.repository}/${p.workflow}@refs/heads/main-ultramodern`,
  GITHUB_SHA: source,
  GITHUB_RUN_ID: '1',
  GITHUB_RUN_ATTEMPT: '1',
};
test('active v4 has six support identities and seven release assets', () => {
  const m = manifest();
  p.validateManifest(m);
  assert.equal(p.protocol, 'ultramodern.support-artifacts.v4');
  assert.deepEqual(Object.keys(m.packages).sort(), [
    '@effect/opentelemetry',
    '@rstest/core',
    '@tanstack/react-router',
    '@types/ioredis-mock',
    'ioredis-mock',
    'rsbuild-plugin-dts',
  ]);
  assert.deepEqual(Object.keys(inputs).sort(), Object.keys(m.packages).sort());
  assert.equal(Object.keys(m.packages).length + 1, 7);
  for (const [name, input] of Object.entries(inputs))
    assert.equal(p.cohort[name], input.version, name);
  assert.equal(p.manifestFilename, 'support-artifacts.json');
  assert.equal(
    p.descriptorFor(m).manifest.request,
    p.releaseUrl(producer, 'support-artifacts.json'),
  );
  const recipe = releaseRecipe();
  assert.deepEqual(
    Object.keys(recipe.packages).sort(),
    Object.keys(m.packages).sort(),
  );
  validateRecipe(recipe);
});
test('producer CLI binds the active v4 protocol and rejects retired v3', async t => {
  const ownedTempDir = process.env['OWNED_TEMP_DIR'];
  assert(ownedTempDir, 'Use owned-temp-dir');
  const root = fs.mkdtempSync(path.join(ownedTempDir, 'support-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  /** @param {ReturnType<typeof manifest>} m */
  const write = m =>
    fs.writeFileSync(
      path.join(root, 'support-artifacts.json'),
      JSON.stringify(m),
    );
  write({ ...manifest(), protocol: 'ultramodern.support-artifacts.v3' });
  await assert.rejects(
    main(['qualify', root], producerEnv),
    /support-artifacts\.v4/,
  );
  // A v4 manifest passes protocol validation and fails only on missing archives.
  write(manifest());
  await assert.rejects(
    main(['qualify', root], producerEnv),
    /Exact release payload set required/,
  );
});
test('native/support mixing and missing identities fail closed', () => {
  /** @type {((m:ReturnType<typeof manifest>)=>void)[]} */
  const mutations = [
    m => (m.protocol = 'ultramodern.native-artifacts.v1'),
    m => (m.protocol = 'ultramodern.support-artifacts.v1'),
    m => (m.protocol = 'ultramodern.support-artifacts.v2'),
    m => (m.protocol = 'ultramodern.support-artifacts.v3'),
    m => delete m.packages['@tanstack/react-router'],
    m => delete m.packages['rsbuild-plugin-dts'],
    m => (m.packages['octane'] = packageItem(m, '@tanstack/react-router')),
    m =>
      (m.packages['solid-js'] = {
        ...packageItem(m, '@tanstack/react-router'),
        version: '2.0.0-rc.22',
      }),
  ];
  for (const mutate of mutations) {
    const m = manifest();
    mutate(m);
    assert.throws(() => p.validateManifest(m));
  }
});
test('unknown fields and invented npm-source commit rejected', () => {
  /** @type {((m:ReturnType<typeof manifest>)=>void)[]} */
  const mutations = [
    m => Object.assign(m, { bypass: true }),
    m => Object.assign(m.producer, { skip: true }),
    m => (packageItem(m, '@effect/opentelemetry').upstream.commit = source),
    m => (packageItem(m, 'rsbuild-plugin-dts').upstream.commit = source),
    m =>
      (packageItem(m, 'rsbuild-plugin-dts').upstream.sourceArchiveIntegrity =
        packageItem(
          m,
          '@effect/opentelemetry',
        ).upstream.sourceArchiveIntegrity),
    m =>
      (packageItem(m, '@tanstack/react-router').upstream.licenseLocation =
        'source-only'),
    m =>
      (packageItem(m, '@tanstack/react-router').upstream.commit = 'b'.repeat(
        40,
      )),
    m =>
      (packageItem(
        m,
        '@tanstack/react-router',
      ).upstream.sourceArchiveIntegrity = packageItem(
        m,
        '@tanstack/react-router',
      ).upstream.integrity),
    m =>
      (packageItem(m, '@tanstack/react-router').upstream.licenseSha256 =
        'b'.repeat(64)),
  ];
  for (const mutate of mutations) {
    const m = manifest();
    mutate(m);
    assert.throws(() => p.validateManifest(m));
  }
});
test('immutable source provenance and exact canonical patch handoff', t => {
  assert.throws(() => {
    inputs['@tanstack/react-router'].upstream.commit = 'b'.repeat(40);
  });
  const recipe = {
    packages: readRecipes(),
    qualifySource: t.mock.fn(),
    qualifyPacked: t.mock.fn(),
  };
  validateRecipe(recipe);
  assert.throws(() => validateRecipe({ ...recipe, bypass: true }));
  assert.throws(() => validateRecipe({ ...recipe, qualifyPacked: undefined }));
  assert.throws(() => verifySourceQualification(recipe, {}));
  assert.throws(() =>
    verifySourceQualification(
      recipe,
      Object.fromEntries(
        Object.keys(p.cohort).map(name => [
          name,
          {
            sourceArchiveBytes: Buffer.from('wrong'),
            builtPatchBytes: Buffer.from('wrong'),
            licenseBytes: Buffer.from('wrong'),
          },
        ]),
      ),
    ),
  );
  assert.equal(recipe.qualifySource.mock.callCount(), 0);
  assert.equal(recipe.qualifyPacked.mock.callCount(), 0);
});
test('source/actor/workflow guards fail closed', () => {
  const env = producerEnv;
  assert.deepEqual(currentProducer(env), producer);
  for (const key of [
    'GITHUB_ACTOR',
    'GITHUB_TRIGGERING_ACTOR',
    'GITHUB_REPOSITORY',
    'GITHUB_REPOSITORY_ID',
    'GITHUB_REF',
    'GITHUB_WORKFLOW_REF',
    'GITHUB_EVENT_NAME',
  ])
    assert.throws(() => currentProducer({ ...env, [key]: 'untrusted' }));
});
test('owning command environment strips all credentials and policy controls', () => {
  assert.deepEqual(
    buildEnvironment({
      PATH: '/bin',
      HOME: '/home/user',
      GH_TOKEN: 'secret',
      GITHUB_TOKEN: 'secret',
      NPM_TOKEN: 'secret',
      NODE_OPTIONS: '--import=evil',
      PNPM_HOME: 'evil',
      npm_config_force: 'true',
      SUPPORT_SKIP_GATES: '1',
    }),
    { PATH: '/bin', HOME: '/home/user' },
  );
});
test('support receipt package versions and producer tag cannot drift', () => {
  const m = manifest();
  assert(m.packages['@rstest/core']);
  m.packages['@rstest/core'].version = '0.12.5';
  assert.throws(() => p.validateManifest(m));
  const dts = manifest();
  assert(dts.packages['rsbuild-plugin-dts']);
  dts.packages['rsbuild-plugin-dts'].version = '1.0.3';
  assert.throws(() => p.validateManifest(dts));
  const other = manifest();
  other.producer.tag = 'native-renderers-' + source + '-1-1';
  assert.throws(() => p.validateManifest(other));
});
