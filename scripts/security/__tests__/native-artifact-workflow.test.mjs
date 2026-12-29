import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as yaml from 'js-yaml';
import { validateWorkflowContent } from '../validate-github-workflows.mjs';

const workflowPath = '.github/workflows/native-renderer-artifacts.yml';
/** @typedef {Record<string, unknown>} Mapping */
/** @typedef {Mapping & {uses?: string, run?: string}} Step */
/** @typedef {Mapping & {steps: Step[], permissions: Mapping}} Job */
/** @typedef {Mapping & {jobs: Record<string, Job> & {produce: Job & {if: string}, qualify: Job, release: Job}, permissions: Mapping, on: Mapping}} Workflow */

/** @param {unknown} value @returns {value is Mapping} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
  assert(isMapping(value));
  return value;
}

/** @param {string} path */
function load(path) {
  return mapping(
    yaml.load(
      fs.readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8'),
    ),
  );
}

/** @param {unknown} value @returns {asserts value is Step[]} */
function assertSteps(value) {
  assert(Array.isArray(value));
  for (const item of value) {
    const step = mapping(item);
    assert(step['uses'] === undefined || typeof step['uses'] === 'string');
    assert(step['run'] === undefined || typeof step['run'] === 'string');
  }
}

/** @param {Mapping} workflow @returns {asserts workflow is Workflow} */
function assertNative(workflow) {
  const jobs = mapping(workflow['jobs']);
  for (const job of Object.values(jobs)) {
    assert(isMapping(job));
    assertSteps(job['steps']);
    assert(isMapping(job['permissions']));
  }
  assert(typeof mapping(jobs['produce'])['if'] === 'string');
  assert(isMapping(jobs['qualify']) && isMapping(jobs['release']));
  assert(isMapping(workflow['on']) && isMapping(workflow['permissions']));
}

function read() {
  const workflow = load(workflowPath);
  assertNative(workflow);
  return workflow;
}

/** @param {Step[]} steps @param {string} prefix */
function action(steps, prefix) {
  const step = steps.find(item => item.uses?.startsWith(prefix) === true);
  assert(step !== undefined, prefix);
  return step;
}

/** @param {Step[]} steps */
function nativeCommand(steps) {
  const step = steps.find(
    item => item.run?.includes('native-artifacts/main.mjs') === true,
  );
  assert(step !== undefined && typeof step.run === 'string');
  return step;
}

/** @param {Job} job */
function lastStep(job) {
  const step = job.steps.at(-1);
  assert(step !== undefined);
  return step;
}

/** @param {Workflow} workflow @returns {unknown[]} */
function octaneOptions(workflow) {
  const dispatch = mapping(workflow.on['workflow_dispatch']);
  const candidate = mapping(mapping(dispatch['inputs'])['octane_candidate']);
  const options = candidate['options'];
  assert(Array.isArray(options));
  return options;
}

/** @param {Workflow} workflow */
const errors = workflow =>
  validateWorkflowContent(workflowPath, yaml.dump(workflow)).filter(error =>
    error.includes('native artifact workflow'),
  );

test('native archive release has the closed qualification graph and least privilege', () => {
  assert.deepEqual(errors(read()), []);
});

test('all native jobs select the owning Node without relying on root pins', () => {
  for (const job of Object.values(read().jobs)) {
    const setup = action(job.steps, 'actions/setup-node@');
    assert.deepEqual(setup['with'], { 'node-version': '26.15.1' });
  }
});

test('both independent build jobs bind each owner to its exact installed pnpm', () => {
  for (const id of ['produce', 'qualify']) {
    const job = read().jobs[id];
    assert(job !== undefined);
    const installer = action(job.steps, 'jdx/mise-action@');
    assert.equal(
      mapping(installer['with'])['install_args'],
      'node@26.15.1 pnpm@11.21.0 pnpm@12.31.0',
    );
    assert.equal(mapping(installer['with'])['cache_save'], false);
    const run = nativeCommand(job.steps).run;
    assert(typeof run === 'string');
    assert(
      run.includes(
        'NATIVE_ROUTER_PNPM="$(mise which pnpm --tool pnpm@11.21.0)"',
      ),
    );
    assert(
      run.includes(
        'NATIVE_RUNTIME_PNPM="$(mise which pnpm --tool pnpm@12.31.0)"',
      ),
    );
    assert(run.includes('mise exec node@26.15.1 -- node'));
  }
});

test('the required security job runs native controls in a cleaned operation-owned workspace', () => {
  for (const directory of ['.github', '.depot']) {
    const workflow = load(`${directory}/workflows/workflow-security.yml`);
    const jobSteps = mapping(mapping(workflow['jobs'])['workflow-security'])[
      'steps'
    ];
    assertSteps(jobSteps);
    const steps = jobSteps.filter(step =>
      String(step.run ?? '').includes('native-artifacts/*.test.mjs'),
    );
    const installer = action(jobSteps, 'jdx/mise-action@');
    assert.equal(mapping(installer['with'])['install_args'], 'node@26.15.1');
    assert.equal(steps.length, 1);
    assert(typeof steps[0]?.run === 'string');
    assert.equal(steps[0]['if'], undefined);
    assert.equal(steps[0]['continue-on-error'], undefined);
    assert.equal(
      steps[0].run.trim(),
      [
        'work="$(mktemp -d "$RUNNER_TEMP/native-controls.XXXXXX")"',
        'trap \'rm -rf "$work"\' EXIT',
        'OWNED_TEMP_DIR="$work" mise exec node@26.15.1 -- node --test scripts/ultramodern-renderers/native-artifacts/*.test.mjs',
      ].join('\n'),
    );
  }
});

/** @type {Record<string, (workflow: Workflow) => void>} */
const mutations = {
  'root Node pin': workflow => {
    action(workflow.jobs.release.steps, 'actions/setup-node@')['with'] = {
      'node-version-file': '.nvmrc',
    };
  },
  'wrong Node version': workflow => {
    action(workflow.jobs.produce.steps, 'actions/setup-node@')['with'] = {
      'node-version': '26.12.0',
    };
  },
  'another trigger': workflow => {
    workflow.on['pull_request'] = {};
  },
  'moving Octane input': workflow => {
    octaneOptions(workflow).push('latest');
  },
  'retired Octane input': workflow => {
    octaneOptions(workflow).push('octane-0.18.0');
  },
  'different publication cohort': workflow => {
    mapping(lastStep(workflow.jobs.release)['env'])['NATIVE_OCTANE_CANDIDATE'] =
      'octane-0.18.0';
  },
  'top-level write': workflow => {
    workflow.permissions['contents'] = 'write';
  },
  'additional job': workflow => {
    workflow.jobs['extra'] = structuredClone(workflow.jobs.produce);
  },
  'wrong repository': workflow => {
    workflow.jobs.produce.if = workflow.jobs.produce.if.replace(
      'ultramodernjs/ultramodern.js',
      'another/repository',
    );
  },
  'wrong branch': workflow => {
    workflow.jobs.produce.if = workflow.jobs.produce.if.replace(
      'main-ultramodern',
      'main',
    );
  },
  'unrestricted actor': workflow => {
    workflow.jobs.produce.if = 'true';
  },
  'missing source prerequisite': workflow => {
    delete workflow.jobs.qualify['needs'];
  },
  'missing qualification prerequisite': workflow => {
    workflow.jobs.release['needs'] = ['produce'];
  },
  'qualification writer': workflow => {
    workflow.jobs.qualify.permissions['contents'] = 'write';
  },
  'npm OIDC': workflow => {
    workflow.jobs.release.permissions['id-token'] = 'write';
  },
  'ignored failure': workflow => {
    workflow.jobs.qualify['continue-on-error'] = true;
  },
  'unconditional release': workflow => {
    workflow.jobs.release['if'] = 'always()';
  },
  'different publication command': workflow => {
    const step = lastStep(workflow.jobs.release);
    assert(typeof step.run === 'string');
    step.run += ' || true';
  },
  'skipped qualification command': workflow => {
    lastStep(workflow.jobs.qualify)['if'] = 'false';
  },
  'missing owning toolchain': workflow => {
    workflow.jobs.produce.steps = workflow.jobs.produce.steps.filter(
      step => step.uses?.startsWith('jdx/mise-action@') !== true,
    );
  },
  'root pnpm instead of owning toolchain': workflow => {
    mapping(action(workflow.jobs.qualify.steps, 'jdx/mise-action@')['with'])[
      'install_args'
    ] = 'node@26.15.1 pnpm@12.31.0';
  },
  'missing runtime toolchain': workflow => {
    mapping(action(workflow.jobs.produce.steps, 'jdx/mise-action@')['with'])[
      'install_args'
    ] = 'node@26.15.1 pnpm@11.21.0';
  },
  'swapped runtime binary': workflow => {
    const step = nativeCommand(workflow.jobs.qualify.steps);
    assert(typeof step.run === 'string');
    step.run = step.run.replace(
      'NATIVE_RUNTIME_PNPM="$(mise which pnpm --tool pnpm@12.31.0)"',
      'NATIVE_RUNTIME_PNPM="$(mise which pnpm --tool pnpm@11.21.0)"',
    );
  },
  'ignored toolchain installation': workflow => {
    action(workflow.jobs.produce.steps, 'jdx/mise-action@')[
      'continue-on-error'
    ] = true;
  },
  'mutable checkout': workflow => {
    mapping(action(workflow.jobs.produce.steps, 'actions/checkout@')['with'])[
      'ref'
    ] = 'main-ultramodern';
  },
  'persisted checkout credentials': workflow => {
    mapping(action(workflow.jobs.release.steps, 'actions/checkout@')['with'])[
      'persist-credentials'
    ] = true;
  },
};

for (const [label, mutate] of Object.entries(mutations))
  test(`rejects native archive ${label}`, () => {
    const workflow = read();
    mutate(workflow);
    assert(errors(workflow).length > 0);
  });
