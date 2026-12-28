// PR and merge-queue caches cannot be reused by other runs. A
// pull_request_target writer could instead overwrite the base branch scope.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as yaml from 'js-yaml';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
  assert.ok(isMapping(value), 'Expected a YAML mapping');
  return value;
}

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const workflowsDir = path.join(repoRoot, '.github/workflows');
const seedWorkflow = 'ci-cache.yml';

function loadWorkflows() {
  return fs
    .readdirSync(workflowsDir)
    .filter(file => /\.ya?ml$/u.test(file))
    .map(file => ({
      file,
      workflow: yaml.load(
        fs.readFileSync(path.join(workflowsDir, file), 'utf8'),
      ),
    }));
}

/** @param {unknown} value */
function optionalText(value) {
  assert.ok(value === undefined || typeof value === 'string');
  return value;
}

/** @param {unknown} value */
function readSteps(value) {
  assert.ok(Array.isArray(value));
  return value.map(item => {
    const step = mapping(item);
    return {
      name: optionalText(step['name']),
      id: optionalText(step['id']),
      uses: optionalText(step['uses']),
      run: optionalText(step['run']),
      if: optionalText(step['if']),
      with: mapping(step['with'] ?? {}),
      'continue-on-error': step['continue-on-error'],
    };
  });
}

/** @param {unknown} workflow */
function steps(workflow) {
  return Object.entries(mapping(mapping(workflow)['jobs'])).flatMap(
    ([job, value]) => {
      const definition = mapping(value);
      const condition = optionalText(definition['if']) ?? '';
      return readSteps(definition['steps'] ?? []).map(step => ({
        condition,
        job,
        step,
        uses: step.uses ?? '',
      }));
    },
  );
}

const workflows = loadWorkflows();
const seed = workflows.find(({ file }) => file === seedWorkflow)?.workflow;
assert.ok(isMapping(seed), `Missing ${seedWorkflow}`);
/** @typedef {ReturnType<typeof readSteps>[number]} Step */
/** @param {string} file @param {string} job @param {Step} step */
const where = (file, job, step) => `${file}:${job}:${step.name ?? step.uses}`;
/** @param {string} step @param {string} name */
const output = (step, name) => `\${{ steps.${step}.outputs.${name} }}`;

/** @param {{step: Step, uses: string}} entry */
function savesCache({ step, uses }) {
  if (/^actions\/cache(\/save)?@/u.test(uses)) {
    return true;
  }
  if (uses.startsWith('jdx/mise-action@')) {
    return String(step.with['cache_save']) !== 'false';
  }
  return false;
}

// `github.ref == 'refs/heads/main-ultramodern'`, or the publish workflow's
// `github.ref == format('refs/heads/{0}', ... || 'main-ultramodern')`.
/** @param {string} condition */
const pinnedToMain = condition =>
  /github\.ref == (?:'refs\/heads\/main-ultramodern'|format\('refs\/heads\/\{0\}', vars\.\w+ \|\| 'main-ultramodern'\))/u.test(
    condition,
  );

// The two exact event guards allowed instead of the default-branch pin. Both
// name every event they admit, so neither can admit `pull_request`,
// `pull_request_target` or `merge_group` by omission. `schedule` appears only
// in the second because refreshing an entry inside GitHub's 7-day eviction
// window is the one reason a timer needs to write at all.
const durableRefEvents = new Set([
  "github.event_name == 'push' || github.event_name == 'workflow_dispatch'",
  "github.event_name == 'push' || github.event_name == 'workflow_dispatch' || github.event_name == 'schedule'",
]);

/** @param {string} condition */
const mayWriteCache = condition =>
  pinnedToMain(condition) || durableRefEvents.has(condition.trim());

test('only a default-branch pin or a durable-ref event guard saves caches', () => {
  for (const { file, workflow } of workflows) {
    for (const entry of steps(workflow)) {
      if (!savesCache(entry)) {
        continue;
      }
      assert.ok(
        mayWriteCache(entry.condition) || mayWriteCache(entry.step.if ?? ''),
        `${where(file, entry.job, entry.step)} can save a cache on a ref that is discarded when the run ends; restore only (actions/cache/restore, mise cache_save: false) and let ${seedWorkflow} seed the key, or guard the write on a durable ref`,
      );
    }
  }
});

test('setup-node never owns the pnpm store cache', () => {
  for (const { file, workflow } of workflows) {
    for (const { job, step, uses } of steps(workflow)) {
      if (uses.startsWith('actions/setup-node@')) {
        assert.equal(
          step.with['cache'],
          undefined,
          `${where(file, job, step)} caches the pnpm store under its own key on every ref; restore pnpm-store-* instead`,
        );
      }
    }
  }
});

test(`${seedWorkflow} seeds on main-ultramodern the keys other jobs restore`, () => {
  assert.deepEqual(Object.keys(mapping(seed['on'])).sort(), [
    'push',
    'schedule',
    'workflow_dispatch',
  ]);
  assert.deepEqual(mapping(mapping(seed['on'])['push'])['branches'], [
    'main-ultramodern',
  ]);

  const saved = new Set(
    steps(seed)
      .filter(({ uses }) => uses.startsWith('actions/cache/save@'))
      .map(({ step }) => step.with['key']),
  );
  const restored = workflows
    .filter(({ file }) => file !== seedWorkflow)
    .flatMap(({ file, workflow }) =>
      steps(workflow)
        .filter(({ uses }) => uses.startsWith('actions/cache/restore@'))
        .map(({ job, step }) => ({
          at: where(file, job, step),
          key: optionalText(step.with['key']),
        })),
    )
    .filter(({ key }) => /pnpm-store|browser-runtime/u.test(key ?? ''));
  assert.ok(restored.length > 0);
  for (const { at, key } of restored) {
    assert.ok(
      saved.has(key),
      `${at} restores ${key}, which ${seedWorkflow} never saves`,
    );
  }
});

// Saving an immutable key that already exists neither replaces it nor
// refreshes its last access, so a quiet week let GitHub evict the seeds.
test(`${seedWorkflow} restores each key before saving it only on a miss`, () => {
  const seedSteps = steps(seed);
  const saves = seedSteps.filter(({ uses }) =>
    uses.startsWith('actions/cache/save@'),
  );
  assert.ok(saves.length > 0);
  for (const save of saves) {
    const restore = seedSteps
      .slice(0, seedSteps.indexOf(save))
      .find(
        ({ step, uses }) =>
          (uses.startsWith('actions/cache/restore@') &&
            step.with['key'] === save.step.with['key']) ||
          (uses === './.github/actions/restore-pnpm-verification' &&
            save.step.with['key'] === `\${{ steps.${step.id}.outputs.key }}`),
      );
    const at = where(seedWorkflow, save.job, save.step);
    assert.ok(restore?.step.id, `${at} saves a key no earlier step restores`);
    assert.ok(
      save.step.if
        ?.split(/\s+&&\s+/u)
        .includes(`steps.${restore.step.id}.outputs.cache-hit != 'true'`),
      `${at} must save only when ${restore.step.id} missed`,
    );
  }
});

test('verification workflow declares exact restore and a trusted writer after frozen install', () => {
  const action = yaml.load(
    fs.readFileSync(
      path.join(
        repoRoot,
        '.github/actions/restore-pnpm-verification/action.yml',
      ),
      'utf8',
    ),
  );
  const actionSteps = readSteps(mapping(mapping(action)['runs'])['steps']);
  const outputs = mapping(mapping(action)['outputs']);
  const restore = actionSteps.find(step =>
    step.uses?.startsWith('actions/cache/restore@'),
  );
  assert.ok(restore);
  assert.equal(restore.with['restore-keys'], undefined);
  assert.equal(restore.with['path'], output('identity', 'path'));
  assert.equal(restore.with['key'], output('identity', 'key'));
  assert.equal(mapping(outputs['path'])['value'], output('identity', 'path'));
  assert.equal(mapping(outputs['key'])['value'], output('identity', 'key'));
  assert.equal(
    mapping(outputs['cache-hit'])['value'],
    output('restore', 'cache-hit'),
  );
  assert.ok(
    actionSteps.every(step => !savesCache({ step, uses: step.uses ?? '' })),
  );
  const entries = steps(seed);
  const install = entries.findIndex(
    ({ step }) => step.run === 'pnpm install --frozen-lockfile',
  );
  const guard = entries.findIndex(({ step }) =>
    step.run?.includes('pnpm-verification-cache.mjs seed'),
  );
  const save = entries.findIndex(
    ({ step, uses }) =>
      uses.startsWith('actions/cache/save@') &&
      step.with['key'] === output('pnpm-verification', 'key'),
  );
  assert.ok(install >= 0 && guard > install && save > guard);
  for (const index of [install, guard, save]) {
    const entry = entries[index];
    assert.ok(entry);
    assert.ok(pinnedToMain(entry.condition));
    if (index !== install) {
      const condition = entry.step.if;
      assert.ok(condition !== undefined);
      assert.doesNotMatch(condition, /\|\|/u);
      assert.ok(
        condition
          .split(/\s+&&\s+/u)
          .includes("github.ref == 'refs/heads/main-ultramodern'"),
      );
    }
    assert.equal(entry.step['continue-on-error'], undefined);
    assert.doesNotMatch(entry.step.if ?? '', /always\(|failure\(/u);
  }
  assert.equal(
    entries[save]?.step.with['path'],
    output('pnpm-verification', 'path'),
  );
  assert.ok(
    workflows.every(({ workflow }) =>
      steps(workflow).every(
        ({ step }) => step.run?.includes('--trust-lockfile') !== true,
      ),
    ),
  );
});
