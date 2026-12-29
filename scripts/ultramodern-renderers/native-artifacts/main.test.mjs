import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fixture } from './fixtures.test-support.mjs';
import { main } from './main.mjs';
import {
  manifestFilename,
  repository,
  repositoryId,
  sha256,
  workflow,
} from './protocol.mjs';

const { OWNED_TEMP_DIR: temp } = process.env;
/** @param {import('node:test').TestContext} t */
function control(t) {
  assert(temp, 'Use owned-temp-dir');
  const f = fixture();
  const root = fs.mkdtempSync(path.join(temp, 'native-main-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    GITHUB_REPOSITORY: repository,
    GITHUB_REPOSITORY_ID: String(repositoryId),
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main-ultramodern',
    GITHUB_ACTOR: 'BleedingDev',
    GITHUB_TRIGGERING_ACTOR: 'BleedingDev',
    GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/main-ultramodern`,
    GITHUB_SHA: f.producer.source,
    GITHUB_RUN_ID: String(f.producer.runId),
    GITHUB_RUN_ATTEMPT: String(f.producer.runAttempt),
    RUNNER_TEMP: root,
    GH_TOKEN: 'unit-not-real',
  };
  return { ...f, root, env };
}
test('produce cannot reconstruct or publish before actual owning source byte proofs pass', async t => {
  const f = control(t);
  /** @type {string[]} */
  const calls = [];
  const patchPath = path.join(f.root, 'unit.patch');
  fs.writeFileSync(patchPath, 'unit patch');
  /** @type {import('../../ultramodern-artifacts/reconstruct.mjs').Recipe} */
  const recipe = {
    packages: Object.fromEntries(
      Object.entries(f.manifest.packages).map(([name, item]) => [
        name,
        {
          upstream: item.upstream,
          patchPath,
          patchSha256: sha256(Buffer.from('unit patch')),
        },
      ]),
    ),
    async qualifySource(options) {
      calls.push('source');
      assert.equal(options.workDirectory, f.root);
      assert(!('GH_TOKEN' in options));
      return Object.fromEntries(
        Object.keys(f.manifest.packages).map(name => [
          name,
          {
            sourceArchiveBytes: Buffer.from('unit source'),
            builtPatchBytes: Buffer.from('unit patch'),
            licenseBytes: Buffer.from('unit control license'),
          },
        ]),
      );
    },
    async qualifyPacked() {
      calls.push('packed');
    },
  };
  const output = path.join(f.root, 'output');
  /** @type {NonNullable<Parameters<typeof main>[1]>['reconstructArtifacts']} */
  const reconstructArtifacts = async ({ directory }) => {
    calls.push('reconstruct');
    assert.equal(directory, output);
  };
  for (const env of [
    f.env,
    { ...f.env, NATIVE_OCTANE_CANDIDATE: 'octane-0.20.0' },
  ]) {
    await main(['produce', output], {
      env,
      recipeFactory: (...args) => {
        assert.deepEqual(args, []);
        return recipe;
      },
      reconstructArtifacts,
    });
    assert.deepEqual(calls, ['source', 'reconstruct']);
    calls.length = 0;
  }
  recipe.qualifySource = async () => {
    calls.push('tampered-source');
    return {};
  };
  await assert.rejects(
    main(['produce', output], {
      env: f.env,
      recipeFactory: () => recipe,
      reconstructArtifacts,
    }),
    /cohort/u,
  );
  assert.deepEqual(calls, ['tampered-source']);
});
test('qualification rejects substituted downloaded bytes before any owning suite can pass', async t => {
  const f = control(t);
  const directory = path.join(f.root, 'transport');
  fs.mkdirSync(directory);
  for (const [filename, bytes] of f.payloads)
    fs.writeFileSync(path.join(directory, filename), bytes);
  fs.writeFileSync(path.join(directory, 'octane-0.20.0.tgz'), 'substituted');
  await assert.rejects(
    main(['qualify', directory], {
      env: f.env,
      recipeFactory: () => assert.fail('must reject before qualification'),
    }),
    /payload integrity/u,
  );
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, manifestFilename), 'utf8'),
  );
  manifest.producer.runAttempt++;
  fs.writeFileSync(
    path.join(directory, manifestFilename),
    JSON.stringify(manifest),
  );
  await assert.rejects(
    main(['qualify', directory], { env: f.env }),
    /strictly equal|run/u,
  );
});

test('current Octane qualification rejects a historical manifest before running owning suites', async t => {
  const f = control(t);
  const directory = path.join(f.root, 'transport');
  fs.mkdirSync(directory);
  for (const [filename, bytes] of f.payloads)
    fs.writeFileSync(path.join(directory, filename), bytes);
  const historical = structuredClone(f.manifest);
  historical.packages.octane.version = '0.18.0';
  fs.writeFileSync(
    path.join(directory, manifestFilename),
    JSON.stringify(historical),
  );
  const recipeFactory = () => assert.fail('must reject before qualification');
  for (const env of [
    f.env,
    { ...f.env, NATIVE_OCTANE_CANDIDATE: 'octane-0.20.0' },
  ])
    await assert.rejects(
      main(['qualify', directory], { env, recipeFactory }),
      /version/u,
    );
});

for (const candidate of ['octane-0.18.0', 'octane-latest'])
  for (const command of ['produce', 'qualify'])
    test(`${command} rejects ${candidate} before reading inputs or running owning suites`, async t => {
      const f = control(t);
      await assert.rejects(
        main([command, path.join(f.root, 'missing')], {
          env: { ...f.env, NATIVE_OCTANE_CANDIDATE: candidate },
          recipeFactory: () => assert.fail('must reject before qualification'),
          reconstructArtifacts: () =>
            assert.fail('must reject before reconstruction'),
        }),
        /unknown Octane candidate/u,
      );
    });
