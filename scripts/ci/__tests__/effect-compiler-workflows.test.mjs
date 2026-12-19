import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as yaml from 'js-yaml';
import { evaluateJobSchedule } from '../../security/github-job-condition.mjs';

const read = name =>
  yaml.load(
    fs.readFileSync(
      new URL(`../../../.github/workflows/${name}.yml`, import.meta.url),
      'utf8',
    ),
  );
const integration = read('integration-test');
const native = read('native-compatibility');
const cache = read('ci-cache');
const expression = value => ['$' + '{{', value, '}}'].join(' ');
test('release compiler propagation runs in native CI after dependency installation', () => {
  const steps = read('ut-Linux').jobs['ut-linux'].steps;
  const staged = steps.findIndex(step => step.run?.includes('pnpm install'));
  const probe =
    'scripts/ultramodern-publish/__tests__/built-framework/compiler-propagation.test.mjs';
  const selected = steps.filter(step => step.run?.includes(probe));
  assert.equal(selected.length, 1);
  assert.equal(selected[0].if, undefined);
  assert.equal(selected[0]['continue-on-error'], undefined);
  assert(staged >= 0);
  assert(steps.indexOf(selected[0]) > staged);
});

test('default-branch builds seed prepared integrations', () => {
  assert.equal(cache.permissions.actions, 'read');
  assert.equal(
    cache.jobs.seed.if,
    "github.ref == 'refs/heads/main-ultramodern' || github.event_name == 'workflow_dispatch'",
  );
  const consumer = integration.jobs.integration.steps;
  const restore = consumer.findIndex(step => step.id === 'build-cache');
  const prepare = consumer.findIndex(step => step.name === 'Prepare');
  assert.ok(restore >= 0 && restore < prepare);
  assert.equal(
    consumer[prepare].if,
    "steps.build-cache.outputs.cache-hit != 'true'",
  );
  for (const name of [
    'Test - Framework',
    'Test - Framework workspace generator',
    'Test - Framework BFF generator',
  ])
    assert.equal(
      consumer.find(step => step.name === name).env
        .MODERN_TEST_PACKAGE_MANIFEST,
      expression('steps.build-cache.outputs.package-manifest'),
    );
});

test('Windows and macOS seeds restore installed files before revalidation', () => {
  const seed = cache.jobs.seed;
  const steps = seed.steps;
  const restore = steps.findIndex(
    step => step.name === 'Rebuild native installed dependency links',
  );
  const install = steps.findIndex(step => step.name === 'Install Dependencies');
  assert.ok(restore >= 0 && restore < install);
  assert.equal(
    steps.find(step => step.id === 'dependencies-snapshot').if,
    "(runner.os == 'Windows' || runner.os == 'macOS')",
  );
  assert.equal(
    steps[restore].if,
    "(runner.os == 'Windows' || runner.os == 'macOS') && steps.dependencies-snapshot.outputs.cache-hit == 'true'",
  );
  assert.equal(
    steps[restore].run,
    'node scripts/ci/dependency-snapshot.mjs restore',
  );
  assert.ok(!steps.some(step => step.run?.includes('verify-transport')));
});

test('only a direct PR native qualification cancels its superseded head', () => {
  const workflow = {
    jobs: { cancel: { if: native.concurrency['cancel-in-progress'] } },
  };
  const github = {
    repository: 'ultramodernjs/ultramodern.js',
    ref: 'refs/pull/312/merge',
    event_name: 'pull_request',
    workflow_ref:
      'ultramodernjs/ultramodern.js/.github/workflows/native-compatibility.yml@refs/pull/312/merge',
  };
  const evaluates = values =>
    evaluateJobSchedule({
      workflow,
      jobId: 'cancel',
      context: { github: { ...github, ...values } },
    });
  assert.equal(evaluates({}), true);
  for (const event_name of [
    'merge_group',
    'workflow_dispatch',
    'workflow_call',
  ])
    assert.equal(evaluates({ event_name }), false, event_name);
  assert.equal(
    evaluates({
      workflow_ref:
        'ultramodernjs/ultramodern.js/.github/workflows/publish-bleedingdev.yml@refs/pull/312/merge',
    }),
    false,
  );
});
