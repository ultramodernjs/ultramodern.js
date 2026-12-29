import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as yaml from 'js-yaml';
import { validateWorkflowContent } from '../validate-github-workflows.mjs';

const workflowPath = '.github/workflows/support-artifacts.yml';
/** @typedef {Record<string, unknown>} Mapping */
/** @typedef {Mapping & {run?: string, uses?: string}} Step */
/** @typedef {Mapping & {steps: Step[]}} Job */
/** @typedef {(workflow: ReturnType<typeof read>) => void} Mutation */

/** @param {unknown} value @returns {value is Mapping} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
  assert(isMapping(value), 'Expected a workflow mapping');
  return value;
}

/** @param {unknown} value @returns {value is Step} */
function isStep(value) {
  return (
    isMapping(value) &&
    (value['run'] === undefined || typeof value['run'] === 'string') &&
    (value['uses'] === undefined || typeof value['uses'] === 'string')
  );
}

/** @param {unknown} value @returns {value is Job} */
function isJob(value) {
  return (
    isMapping(value) &&
    Array.isArray(value['steps']) &&
    value['steps'].every(isStep)
  );
}

/** @param {string} path */
function load(path) {
  const file = new URL(`../../../${path}`, import.meta.url);
  return mapping(yaml.load(fs.readFileSync(file, 'utf8')));
}

function read() {
  const workflow = load(workflowPath);
  const jobs = mapping(workflow['jobs']);
  const { produce, qualify, publish } = jobs;
  assert(isJob(produce) && isJob(qualify) && isJob(publish));
  return { workflow, jobs, produce, qualify, publish };
}

/** @param {Job} job @param {string} prefix */
function action(job, prefix) {
  const step = job.steps.find(step => step.uses?.startsWith(prefix) === true);
  assert.ok(step, prefix);
  return step;
}

/** @param {Step} step @returns {step is Step & {run: string}} */
function isCommand(step) {
  return typeof step.run === 'string';
}

/** @param {Job} job @param {string} command */
function commandStep(job, command) {
  const step = job.steps.find(step => step.run?.includes(command) === true);
  assert.ok(step, command);
  assert(isCommand(step));
  return step;
}

/** @param {Mapping} workflow */
const errors = workflow =>
  validateWorkflowContent(workflowPath, yaml.dump(workflow)).filter(error =>
    error.includes('support artifact workflow'),
  );

test('normal validation treats support publication as sensitive without filtering diagnostics', () => {
  /** @type {Mutation[]} */
  const mutations = [
    fixture => {
      for (const job of Object.values(fixture.jobs)) {
        assert(isMapping(job));
        if (job['steps'] === undefined) continue;
        assert(isJob(job));
        job.steps = job.steps.filter(
          step =>
            step.uses?.startsWith('step-security/harden-runner@') !== true,
        );
      }
    },
    fixture => {
      fixture.qualify.steps.push({
        run: 'node --test --test-name-pattern="safe-only" control.test.mjs',
      });
    },
  ];
  for (const mutate of mutations) {
    const fixture = read();
    mutate(fixture);
    const { workflow } = fixture;
    assert(
      validateWorkflowContent(workflowPath, yaml.dump(workflow)).length > 0,
      'Sensitive publication mutations must fail the complete validator',
    );
  }
});

test('support artifacts require independent qualification and a single writer', () => {
  assert.deepEqual(errors(read().workflow), []);
});

test('both security workflows execute the shared kernel and support controls', () => {
  for (const directory of ['.github', '.depot']) {
    const workflow = load(`${directory}/workflows/workflow-security.yml`);
    const job = mapping(workflow['jobs'])['workflow-security'];
    assert(isJob(job));
    const steps = job.steps.filter(step =>
      String(step.run ?? '').includes(
        'ultramodern-support-artifacts/*.test.mjs',
      ),
    );
    assert.equal(steps.length, 1);
    assert.ok(steps[0]);
    assert(typeof steps[0].run === 'string');
    assert.equal(steps[0]['if'], undefined);
    assert.equal(steps[0]['continue-on-error'], undefined);
    assert.equal(
      steps[0].run.trim(),
      [
        'work="$(mktemp -d "$RUNNER_TEMP/support-controls.XXXXXX")"',
        'trap \'rm -rf "$work"\' EXIT',
        'OWNED_TEMP_DIR="$work" mise exec node@26.15.1 -- node --test scripts/ultramodern-artifacts/*.test.mjs scripts/ultramodern-support-artifacts/*.test.mjs',
      ].join('\n'),
    );
  }
});

/** @param {ReturnType<typeof read>} fixture */
const publisher = fixture => commandStep(fixture.publish, 'main.mjs publish');

/** @type {Record<string, Mutation>} */
const mutations = {
  'missing qualification prerequisite': fixture => {
    delete fixture.qualify['needs'];
  },
  'missing exact trunk check': fixture => {
    const step = publisher(fixture);
    step.run = step.run.replace(
      'node scripts/ci/assert-trunk-checks.mjs\n',
      '',
    );
  },
  'fail-open trunk check': fixture => {
    const step = publisher(fixture);
    step.run = step.run.replace('set -euo pipefail\n', '');
  },
  'publication token exposed to the source build': fixture => {
    fixture.produce['env'] = structuredClone(publisher(fixture)['env']);
  },
  'publication token exposed to packed qualification': fixture => {
    action(fixture.qualify, 'actions/download-artifact@')['env'] =
      structuredClone(publisher(fixture)['env']);
  },
  'publication token also exposed to the job': fixture => {
    fixture.publish['env'] = structuredClone(publisher(fixture)['env']);
  },
  'publication token inherited instead of step-scoped': fixture => {
    fixture.publish['env'] = publisher(fixture)['env'];
    delete publisher(fixture)['env'];
  },
  'optional native manifest': fixture => {
    const dispatch = mapping(
      mapping(fixture.workflow['on'])['workflow_dispatch'],
    );
    mapping(mapping(dispatch['inputs'])['native_manifest'])['required'] = false;
  },
  'guessed native manifest': fixture => {
    mapping(commandStep(fixture.qualify, 'support-artifacts/main.mjs')['env'])[
      'NATIVE_MANIFEST_URL'
    ] = 'latest';
  },
  'missing core authentication': fixture => {
    const step = commandStep(fixture.qualify, 'support-artifacts/main.mjs');
    step.run = step.run
      .split('\n')
      .filter(line => !line.includes('SUPPORT_REACT_CORE_ARCHIVE'))
      .join('\n');
  },
  'core archive in producer': fixture => {
    fixture.produce['env'] = {
      SUPPORT_REACT_CORE_ARCHIVE: 'unreviewed.tgz',
    };
  },
  'automatic trigger': fixture => {
    mapping(fixture.workflow['on'])['push'] = {};
  },
  'top-level writer': fixture => {
    mapping(fixture.workflow['permissions'])['contents'] = 'write';
  },
  'unknown job': fixture => {
    fixture.jobs['extra'] = structuredClone(fixture.produce);
  },
  'unrestricted source actor': fixture => {
    fixture.produce['if'] = 'true';
  },
  'missing owning qualification': fixture => {
    fixture.publish['needs'] = ['produce'];
  },
  'unconditional publication': fixture => {
    fixture.publish['if'] = 'always()';
  },
  'qualification writer': fixture => {
    mapping(fixture.qualify['permissions'])['contents'] = 'write';
  },
  'ignored qualification': fixture => {
    fixture.qualify['continue-on-error'] = true;
  },
  'changed source checkout': fixture => {
    mapping(action(fixture.produce, 'actions/checkout@')['with'])['ref'] =
      'main-ultramodern';
  },
  'persisted checkout credential': fixture => {
    mapping(action(fixture.qualify, 'actions/checkout@')['with'])[
      'persist-credentials'
    ] = true;
  },
  'root Node fallback': fixture => {
    action(fixture.publish, 'actions/setup-node@')['with'] = {
      'node-version-file': '.nvmrc',
    };
  },
  'wrong pnpm toolchain': fixture => {
    mapping(action(fixture.produce, 'jdx/mise-action@')['with'])[
      'install_args'
    ] = 'node@26.15.1 pnpm@11.21.0';
  },
  'toolchain cache writer': fixture => {
    delete mapping(action(fixture.qualify, 'jdx/mise-action@')['with'])[
      'cache_save'
    ];
  },
  'skipped packed command': fixture => {
    commandStep(fixture.qualify, 'support-artifacts/main.mjs')['if'] = 'false';
  },
  'substituted qualification command': fixture => {
    commandStep(fixture.qualify, 'support-artifacts/main.mjs').run =
      'echo qualified';
  },
};
for (const [label, mutate] of Object.entries(mutations)) {
  test(`support workflow rejects ${label}`, () => {
    const fixture = read();
    mutate(fixture);
    assert(errors(fixture.workflow).length > 0);
  });
}
