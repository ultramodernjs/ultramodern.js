import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as yaml from 'js-yaml';
import { evaluateJobSchedule } from '../github-job-condition.mjs';
import { listTrackedFiles } from '../static-import-closure.mjs';
import {
  repoRoot,
  validateRenovateConfigObject,
  validateRepository,
  validateTractorBaselinePin,
  validateWorkflowContent as validateWorkflow,
} from '../validate-github-workflows.mjs';

/**
 * @typedef {Record<string, unknown>} Fields
 * @typedef {Fields & {name?: unknown, run?: string, uses?: string, if?: unknown, env?: Fields, with?: Fields}} Step
 * @typedef {Fields & {steps?: Step[], if?: unknown, needs?: unknown, uses?: unknown, environment?: unknown, permissions?: Fields, env?: Fields}} Job
 * @typedef {Fields & {jobs: Record<string, Job>, on?: unknown, env?: Fields, permissions?: Fields, concurrency?: unknown}} Workflow
 * @typedef {(workflow: Workflow) => void} Mutation
 * @typedef {(object: Fields) => void} FieldMutation
 * @typedef {[string, FieldMutation, boolean?]} FieldCase
 * @typedef {string | {result: string, outputs?: Fields}} Outcome
 */

/**
 * @param {unknown} value
 * @returns {asserts value is Fields}
 */
function assertFields(value) {
  assert.ok(
    value !== null && typeof value === 'object' && !Array.isArray(value),
  );
}

/** @param {unknown} value */
function fields(value) {
  assertFields(value);
  return value;
}

/** @param {Fields} object */
function assertSettings(object) {
  for (const key of ['env', 'permissions']) {
    if (object[key] !== undefined) assertFields(object[key]);
  }
}

/**
 * @param {unknown} value
 * @returns {asserts value is Workflow}
 */
function assertWorkflow(value) {
  assertFields(value);
  assertFields(value['jobs']);
  assertSettings(value);
  for (const job of Object.values(value['jobs'])) {
    assertFields(job);
    assertSettings(job);
    const steps = job['steps'];
    if (steps === undefined) continue;
    assert.ok(Array.isArray(steps));
    for (const step of steps) {
      assertFields(step);
      for (const key of ['run', 'uses']) {
        if (step[key] !== undefined) assert.equal(typeof step[key], 'string');
      }
      for (const key of ['env', 'with']) {
        if (step[key] !== undefined) assertFields(step[key]);
      }
    }
  }
}

/** @param {string} source */
function parseWorkflow(source) {
  const workflow = yaml.load(source);
  assertWorkflow(workflow);
  return workflow;
}

/**
 * @template T
 * @param {T | undefined} value
 */
function present(value) {
  assert.ok(value !== undefined);
  return value;
}

/** @param {unknown} value */
function strings(value) {
  assert.ok(Array.isArray(value));
  return value.map(text);
}

/** @typedef {Fields & {include: Fields[]}} Matrix */
/**
 * @param {Fields} matrix
 * @returns {asserts matrix is Matrix}
 */
function assertMatrix(matrix) {
  assert.ok(Array.isArray(matrix['include']));
  for (const entry of matrix['include']) assertFields(entry);
}

/** @param {Workflow} workflow */
function integrationMatrix(workflow) {
  const job = present(workflow.jobs['integration']);
  const matrix = fields(fields(job['strategy'])['matrix']);
  assertMatrix(matrix);
  return matrix;
}

/** @param {Workflow} workflow */
function inputsOf(workflow, event = 'workflow_dispatch') {
  return fields(fields(fields(workflow.on)[event])['inputs']);
}

/** @param {Job} job */
function stepsOf(job) {
  assert.ok(job.steps);
  return job.steps;
}

/** @param {unknown} value */
function text(value) {
  assert.ok(typeof value === 'string');
  return value;
}

// These tests mutate workflow YAML, never repository membership, so every
// validation shares one tracked-file snapshot.
const trackedFiles = listTrackedFiles(repoRoot);
/**
 * @param {string} relativePath
 * @param {string} content
 * @param {Parameters<typeof validateWorkflow>[2]} [options]
 */
const validateWorkflowContent = (relativePath, content, options) =>
  validateWorkflow(relativePath, content, { trackedFiles, ...options });

const compliantWorkflow = `name: Example
on:
  push:
permissions:
  contents: read
jobs:
  example:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@9f698171ed81b15d1823a05fc7211befd50c8ae0 # v6.0.3
      - name: Run
        run: echo ok
`;

test('rejects malformed job and step containers before traversing a workflow', () => {
  for (const jobs of [
    '[]',
    '{example: null}',
    '{example: {steps: 1}}',
    '{example: {steps: [null]}}',
  ]) {
    const yamlSource = `on: push\npermissions: {}\njobs: ${jobs}\n`;
    assert.deepEqual(validateWorkflowContent('example.yml', yamlSource), [
      'example.yml must contain valid workflow YAML: expected a jobs mapping with a list of mappings for each declared steps field',
    ]);
  }
});

const docsWorkflowPath = '.github/workflows/docs-pages.yml';
const readDocsWorkflow = () =>
  parseWorkflow(fs.readFileSync(path.join(repoRoot, docsWorkflowPath), 'utf8'));
test('Docs Pages builds from installed dependencies', () => {
  assert.deepEqual(
    validateWorkflowContent(docsWorkflowPath, yaml.dump(readDocsWorkflow())),
    [],
  );
});

test('workflow validation needs only the installed YAML package, not build outputs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-validator-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'scripts', 'security');
  fs.mkdirSync(scripts, { recursive: true });
  for (const file of [
    'validate-github-workflows.mjs',
    'github-job-condition.mjs',
    'static-import-closure.mjs',
  ]) {
    fs.copyFileSync(
      new URL(`../${file}`, import.meta.url),
      path.join(scripts, file),
    );
  }
  fs.cpSync(
    new URL('.', import.meta.resolve('js-yaml/package.json')),
    path.join(root, 'node_modules', 'js-yaml'),
    { recursive: true },
  );
  const probe = `
    import assert from 'node:assert/strict';
    import { validateWorkflowContent } from './scripts/security/validate-github-workflows.mjs';
    const validate = source => validateWorkflowContent('.github/workflows/example.yml', source);
    const workflow = ${JSON.stringify(compliantWorkflow)};
    assert.deepEqual(validate(workflow), []);
    assert.ok(validate(workflow.replace('  push:', '  pull_request_target:')).some(
      error => error.includes('pull_request_target'),
    ));
  `;
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', probe],
    { cwd: root, encoding: 'utf8' },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('Renovate permits immediate updates while retaining supply-chain checks', () => {
  for (const relativePath of [
    '.github/renovate.json',
    'packages/toolkit/ultramodern-create/template-workspace/.github/renovate.json',
  ]) {
    const config = JSON.parse(
      fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'),
    );
    assert.deepEqual(validateRenovateConfigObject(relativePath, config), []);
    const withoutDigestPinning = {
      ...config,
      extends: config.extends.filter(
        /** @param {unknown} preset */ preset =>
          preset !== 'helpers:pinGitHubActionDigests',
      ),
    };
    assert.match(
      validateRenovateConfigObject(relativePath, withoutDigestPinning).join(
        '\n',
      ),
      /must pin GitHub Action digests/,
    );
  }
});

test('accepted-tarball dry-run validation installs the frozen publication CLI first', () => {
  const workflow = parseWorkflow(
    fs.readFileSync(
      new URL(
        '../../../.github/workflows/publish-bleedingdev.yml',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const job = present(workflow.jobs['validate-release']);
  const steps = stepsOf(job);
  const validateIndex = steps.findIndex(step =>
    step.run?.includes(
      'scripts/ultramodern-publish/prepare-bleedingdev-packages.mjs',
    ),
  );
  const installIndex = steps.findIndex(step =>
    step.run?.includes('--filter modern-js-monorepo'),
  );
  assert.ok(installIndex >= 0 && installIndex < validateIndex);
  const install = present(steps[installIndex]);
  assert.equal(
    install.run,
    'mise exec -- pnpm install --frozen-lockfile --ignore-scripts --prod --filter modern-js-monorepo --package-import-method=clone-or-copy',
  );
  assert.equal(install.if, undefined);
  assert.notEqual(install['continue-on-error'], true);
  assert.ok(
    steps
      .slice(0, installIndex)
      .some(step => step.uses?.startsWith('jdx/mise-action@')),
  );
  assert.ok(
    text(present(steps[validateIndex]).run).includes('--publish-existing'),
  );
  assert.ok(text(present(steps[validateIndex]).run).includes('--dry-run'));
  assert.equal(job.environment, undefined);
  assert.equal(job.permissions?.['id-token'], undefined);
});

test('the published cohort is awaited once, after the frozen publication CLI, before any published acceptance', () => {
  /**
   * @param {string} name
   */
  const read = name =>
    parseWorkflow(
      fs.readFileSync(
        new URL(`../../../.github/workflows/${name}.yml`, import.meta.url),
        'utf8',
      ),
    );
  const acceptance = read('accept-bleedingdev-release');
  const steps = stepsOf(present(acceptance.jobs['verify-publication']));
  const verifyIndex = steps.findIndex(step =>
    step.run?.includes('accept-published-release.mjs verify-registry'),
  );
  const installIndex = steps.findIndex(step =>
    step.run?.includes('--filter modern-js-monorepo'),
  );
  assert.ok(installIndex >= 0 && installIndex < verifyIndex);
  assert.equal(
    present(steps[installIndex]).run,
    'mise exec -- pnpm install --frozen-lockfile --ignore-scripts --prod --filter modern-js-monorepo --package-import-method=clone-or-copy',
  );
  assert.equal(present(steps[installIndex]).if, undefined);
  for (const job of ['accept-published', 'tractor-downstream'])
    assert.deepEqual(
      [present(acceptance.jobs[job]).needs].flat(),
      ['verify-publication'],
      job,
    );
  // No other job waits on npm: the publish job ends at the last upload and
  // the Tractor callee reads the cohort verify-publication handed off.
  const tractor = read('ultramodern-tractor-downstream');
  assert.equal(
    inputsOf(tractor, 'workflow_call')['wait_for_registry_cohort'],
    undefined,
  );
  for (const workflow of [tractor, read('publish-bleedingdev'), acceptance])
    for (const job of Object.values(workflow.jobs))
      for (const step of job.steps ?? [])
        assert.doesNotMatch(
          String(step.run ?? ''),
          /wait-for-registry-cohort|Await the registry cohort/u,
        );
  const rootPackage = JSON.parse(
    fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
  );
  assert.ok(rootPackage.dependencies.semver);
});

/**
 * @param {string} expression
 */
const githubExpression = expression => ['${{', expression, '}}'].join(' ');

const publishWorkflowPath = '.github/workflows/publish-bleedingdev.yml';
const readPublishWorkflow = () =>
  parseWorkflow(
    fs.readFileSync(
      new URL(`../../../${publishWorkflowPath}`, import.meta.url),
      'utf8',
    ),
  );
const cohortJobs = [
  'accept-release',
  'integration',
  'prepare-release',
  'publish',
  'qualify-source',
  'qualify-source-compute',
  'reconcile-sidecars',
  'record-publish-outcome',
  'rehearse-tractor',
  'select-integration-evidence',
  'start-release-acceptance',
  'validate-release',
];
// The selector's decision is an output, so its result carries outputs.
const integrationRun = { result: 'success', outputs: { decision: 'run' } };
const integrationReuse = { result: 'success', outputs: { decision: 'reuse' } };
// reconcile-sidecars decides whether the sidecar publisher has work.
const sidecarsPublish = { result: 'success', outputs: { decision: 'publish' } };
const sidecarsReuse = { result: 'success', outputs: { decision: 'reuse' } };
/**
 * @param {Outcome | null | undefined} value
 */
const resultOf = value =>
  value !== null && typeof value === 'object' ? value.result : value;
// Jobs that run only in a cohort dry run.
const dryCohortJobs = ['record-publish-outcome', 'validate-release'];
const sidecarJobs = ['prepare-sidecars', 'qualify-sidecars'];
const oidcJobs = ['publish', 'publish-sidecars'];
/**
 * @param {Workflow} workflow
 * @param {string} mode
 */
const publicationResults = (workflow, mode, dryRun = false) => {
  /** @type {Record<string, Outcome>} */
  const results = Object.fromEntries(
    Object.keys(workflow.jobs).map(jobId => [jobId, 'skipped']),
  );
  results['publish-security'] = 'success';
  for (const jobId of mode === 'cohort' ? cohortJobs : sidecarJobs) {
    results[jobId] = 'success';
  }
  if (mode === 'cohort') {
    for (const jobId of dryCohortJobs) {
      results[jobId] = dryRun ? 'success' : 'skipped';
    }
    if (dryRun) {
      for (const jobId of ['publish', 'start-release-acceptance']) {
        results[jobId] = 'skipped';
      }
    }
    results['select-integration-evidence'] = integrationRun;
    results['reconcile-sidecars'] = sidecarsPublish;
  }
  results['publish-sidecars'] = dryRun ? 'skipped' : 'success';
  return results;
};
/**
 * @param {string} mode
 */
const publicationContext = (mode, dryRun = false) => ({
  github: {
    actor: 'BleedingDev',
    triggering_actor: 'BleedingDev',
    repository_owner: 'ultramodernjs',
    ref: 'refs/heads/main-ultramodern',
    run_id: '42',
  },
  inputs: {
    mode,
    sidecar_profile: 'parser',
    dry_run: dryRun,
    recovery_run_id: '',
    recovery_run_attempt: '',
    recovery_qualification_attempt: '',
  },
  vars: {},
});
/**
 * @param {string} label
 * @param {Mutation} mutate
 * @param {RegExp} pattern
 */
const assertPublishMutationRejected = (label, mutate, pattern) => {
  const workflow = readPublishWorkflow();
  const original = structuredClone(workflow);
  mutate(workflow);
  assert.notDeepEqual(workflow, original, `${label} must change the workflow`);
  const errors = validateWorkflowContent(
    publishWorkflowPath,
    yaml.dump(workflow),
  );
  assert.ok(
    errors.some(error => pattern.test(error)),
    `${label}: ${errors.join('\n') || 'mutation was accepted'}`,
  );
};

test('accepted-tarball publication authenticates artifact-source reads with the job token', () => {
  const workflow = readPublishWorkflow();
  const publish = stepsOf(present(workflow.jobs['publish'])).find(step =>
    step.run?.includes('--publish-existing'),
  );
  assert.ok(publish);
  assert.equal(
    fields(publish.env)['GH_TOKEN'],
    githubExpression('github.token'),
  );
});

for (const token of [
  undefined,
  '',
  githubExpression('secrets.UNRELATED_TOKEN'),
])
  test(`release validator rejects publication artifact authentication token ${String(token)}`, () => {
    assertPublishMutationRejected(
      `publication token ${String(token)}`,
      workflow => {
        const publish = stepsOf(present(workflow.jobs['publish'])).find(step =>
          step.run?.includes('--publish-existing'),
        );
        assert.ok(publish);
        if (token === undefined) delete fields(publish.env)['GH_TOKEN'];
        else fields(publish.env)['GH_TOKEN'] = token;
      },
      /publish must authenticate artifact-source reads with the job token/,
    );
  });

test('source-cohort reuse is rejected before compiler and integration work starts', () => {
  const workflow = readPublishWorkflow();
  const early = stepsOf(present(workflow.jobs['publish-security'])).find(step =>
    step.run?.includes('workflow.mjs reject-published-source'),
  );
  assert.ok(early, 'source-cohort guard must run in publish-security');
  assert.equal(
    early.if,
    "inputs.mode == 'cohort' && inputs.recovery_run_id == ''",
  );
  assert.equal(early['continue-on-error'], undefined);
  assert.equal(
    fields(early.env)['PUBLISH_VERSION'],
    githubExpression('inputs.version'),
  );
  for (const job of ['select-integration-evidence', 'prepare-release'])
    assert.deepEqual(
      present(workflow.jobs[job]).needs,
      ['publish-security'],
      job,
    );
  assert.deepEqual(present(workflow.jobs['integration']).needs, [
    'publish-security',
    'select-integration-evidence',
  ]);
  assert.ok(
    stepsOf(present(workflow.jobs['prepare-release'])).some(step =>
      step.run?.includes('workflow.mjs reject-published-source'),
    ),
    'keep the bundle-time recheck too',
  );
});

for (const mutation of ['removed', 'ignored', 'wrong mode', 'wrong version'])
  test(`release validator rejects ${mutation} early source-cohort guard`, () => {
    assertPublishMutationRejected(
      mutation,
      workflow => {
        const steps = stepsOf(present(workflow.jobs['publish-security']));
        const index = steps.findIndex(step =>
          step.run?.includes('workflow.mjs reject-published-source'),
        );
        assert.ok(index >= 0);
        if (mutation === 'removed') steps.splice(index, 1);
        else if (mutation === 'ignored')
          present(steps[index])['continue-on-error'] = true;
        else if (mutation === 'wrong mode')
          present(steps[index]).if = "inputs.mode == 'sidecars'";
        else
          fields(present(steps[index]).env)['PUBLISH_VERSION'] =
            '3.11.3-ultramodern.4';
      },
      /publish-security must reject an already published source cohort/,
    );
  });

const workflowRunCheckoutWorkflow = ({
  branchPolicy = '    branches:\n      - main-ultramodern\n',
  ref = githubExpression('github.event.workflow_run.head_sha'),
  permissions = '  contents: read\n  actions: read\n',
  checkoutJobIf = 'github.event.workflow_run.head_repository.full_name == github.repository',
} = {}) => `name: Workflow Run Example
on:
  workflow_run:
    workflows:
      - Build
${branchPolicy}permissions:
${permissions}jobs:
  example:
${checkoutJobIf !== '' ? `    if: ${checkoutJobIf}\n` : ''}    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@9f698171ed81b15d1823a05fc7211befd50c8ae0 # v6.0.3
        with:
          ref: ${ref}
`;

/** @param {{condition?: string | null}} [options] */
const workflowRunWithCloudflareSecretJob = ({
  condition = "github.event_name == 'workflow_dispatch' && inputs.deploy_cloudflare == 'true'",
} = {}) => `${workflowRunCheckoutWorkflow()}
  cloudflare:
    runs-on: ubuntu-latest
${condition !== null && condition !== '' ? `    if: ${condition}\n` : ''}    env:
      CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
    steps:
      - run: echo deploy
`;

test('compliant workflow produces no errors', () => {
  assert.deepEqual(
    validateWorkflowContent('.github/workflows/example.yml', compliantWorkflow),
    [],
  );
});

test('floating action tags are flagged in every workflow, not just sensitive ones', () => {
  const content = compliantWorkflow.replace(
    'actions/checkout@9f698171ed81b15d1823a05fc7211befd50c8ae0 # v6.0.3',
    'jdx/mise-action@v3',
  );
  const errors = validateWorkflowContent(
    '.github/workflows/example.yml',
    content,
  );
  assert.ok(
    errors.some(error =>
      /must pin jdx\/mise-action@v3 to a full commit SHA/.test(error),
    ),
  );
});

test('local composite actions are exempt from SHA pinning', () => {
  const content = compliantWorkflow.replace(
    'actions/checkout@9f698171ed81b15d1823a05fc7211befd50c8ae0 # v6.0.3',
    './.github/actions/local@main',
  );
  assert.deepEqual(
    validateWorkflowContent('.github/workflows/example.yml', content),
    [],
  );
});

test('missing top-level permissions block is flagged', () => {
  const content = compliantWorkflow.replace(
    'permissions:\n  contents: read\n',
    '',
  );
  const errors = validateWorkflowContent(
    '.github/workflows/example.yml',
    content,
  );
  assert.ok(
    errors.some(error =>
      /must declare a top-level permissions block/.test(error),
    ),
  );
});

test('pull_request_target is rejected', () => {
  const content = compliantWorkflow.replace(
    'on:\n  push:',
    'on:\n  pull_request_target:',
  );
  const errors = validateWorkflowContent(
    '.github/workflows/example.yml',
    content,
  );
  assert.ok(
    errors.some(error => /must not use pull_request_target/.test(error)),
  );
});

test('workflow_run may checkout its exact head SHA from literal restricted branches', () => {
  assert.deepEqual(
    validateWorkflowContent(
      '.github/workflows/workflow-run-example.yml',
      workflowRunCheckoutWorkflow(),
    ),
    [],
  );
});

test('workflow_run mutable and pull request refs remain rejected', () => {
  for (const ref of [
    'main-ultramodern',
    githubExpression('github.event.workflow_run.head_branch'),
    githubExpression('github.event.pull_request.head.sha'),
  ]) {
    const errors = validateWorkflowContent(
      '.github/workflows/workflow-run-example.yml',
      workflowRunCheckoutWorkflow({ ref }),
    );
    assert.ok(
      errors.some(error =>
        error.includes('must not checkout untrusted event refs'),
      ),
    );
  }
});

test('workflow_run treats secret guard removal and OR broadening as reachable', () => {
  for (const condition of [
    null,
    "github.event_name == 'workflow_dispatch' || github.event_name == 'workflow_run'",
    'github.event_name == inputs.expected_event',
  ]) {
    const errors = validateWorkflowContent(
      '.github/workflows/workflow-run-secret-guard.yml',
      workflowRunWithCloudflareSecretJob({ condition }),
    );
    assert.ok(errors.some(error => error.includes('must not expose secrets')));
    assert.ok(
      errors.some(error =>
        error.includes('must not checkout untrusted event refs'),
      ),
    );
  }
});

test('npm token references are rejected', () => {
  const content = compliantWorkflow.replace(
    'run: echo ok',
    'run: echo "$NPM_TOKEN"',
  );
  const errors = validateWorkflowContent(
    '.github/workflows/example.yml',
    content,
  );
  assert.ok(errors.some(error => /npm token/.test(error)));
});

test('dispatch input interpolation inside a run block scalar is flagged', () => {
  const content = compliantWorkflow.replace(
    'run: echo ok',
    `run: |
          node tool.mjs \\
            --package "\${{ github.event.inputs.create_package }}"`,
  );
  const errors = validateWorkflowContent(
    '.github/workflows/example.yml',
    content,
  );
  assert.ok(
    errors.some(error =>
      /must not interpolate workflow inputs into run blocks/.test(error),
    ),
  );
});

test('inputs routed through env and non-input expressions in run are fine', () => {
  const content = `name: Example
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  example:
    runs-on: ubuntu-latest
    steps:
      - name: Safe
        env:
          CREATE_PACKAGE_INPUT: \${{ github.event.inputs.create_package }}
        run: |
          echo "$CREATE_PACKAGE_INPUT"
          echo "\${{ matrix.command }}"
          echo "\${{ steps.pnpm-store.outputs.path }}"
`;
  assert.deepEqual(
    validateWorkflowContent('.github/workflows/example.yml', content),
    [],
  );
});

test('allowlist entries suppress only the matching error', () => {
  const content = compliantWorkflow
    .replace(
      'actions/checkout@9f698171ed81b15d1823a05fc7211befd50c8ae0 # v6.0.3',
      'jdx/mise-action@v3',
    )
    .replace('permissions:\n  contents: read\n', '');
  const errors = validateWorkflowContent(
    '.github/workflows/example.yml',
    content,
    {
      allowlist: [
        {
          file: '.github/workflows/example.yml',
          rule: 'sha-pinned-actions',
          match: 'jdx/mise-action@v3',
          reason: 'test fixture',
        },
      ],
    },
  );
  assert.ok(errors.every(error => !/full commit SHA/.test(error)));
  assert.ok(
    errors.some(error =>
      /must declare a top-level permissions block/.test(error),
    ),
  );
});

test('the Tractor baseline pin file must hold one immutable commit SHA', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tractor-pin-'));
  try {
    const pinPath = path.join(
      rootDir,
      'scripts/ultramodern-publish/tractor-baseline-revision',
    );
    assert.equal(validateTractorBaselinePin(rootDir).length, 1);
    fs.mkdirSync(path.dirname(pinPath), { recursive: true });
    for (const invalid of [
      'main\n',
      `${'a'.repeat(40)}`,
      `${'A'.repeat(40)}\n`,
    ]) {
      fs.writeFileSync(pinPath, invalid);
      assert.equal(validateTractorBaselinePin(rootDir).length, 1, invalid);
    }
    fs.writeFileSync(pinPath, `${'a'.repeat(40)}\n`);
    assert.deepEqual(validateTractorBaselinePin(rootDir), []);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('the real repository tree passes the validator end to end', () => {
  assert.deepEqual(validateRepository(), []);
});

test('release jobs reject inline programs and a Tractor baseline pinned in workflow YAML', () => {
  const workflowPath = '.github/workflows/publish-bleedingdev.yml';
  const content = fs.readFileSync(
    new URL(
      '../../../.github/workflows/publish-bleedingdev.yml',
      import.meta.url,
    ),
    'utf8',
  );
  // Regression: 3.9.0-ultramodern.24 lost its release record because the
  // post-publish Tractor pin advance edited this workflow mid-run, and GitHub
  // refuses GITHUB_TOKEN a tag whose commit's workflows differ from the
  // default branch.
  const workflowPinned = content.replace(
    '      mode: source\n',
    `      mode: source\n      tractor_ref: ${'0'.repeat(40)}\n`,
  );
  assert.notEqual(workflowPinned, content);
  assert.ok(
    validateWorkflowContent(workflowPath, workflowPinned).some(error =>
      error.includes(
        'job rehearse-tractor must call ultramodern-tractor-downstream.yml without a tractor_ref',
      ),
    ),
  );
  const acceptancePath = '.github/workflows/accept-bleedingdev-release.yml';
  const acceptance = fs.readFileSync(
    new URL(`../../../${acceptancePath}`, import.meta.url),
    'utf8',
  );
  assert.deepEqual(validateWorkflowContent(acceptancePath, acceptance), []);
  const acceptancePinned = acceptance.replace(
    '      mode: published\n',
    `      mode: published\n      tractor_ref: ${'0'.repeat(40)}\n`,
  );
  assert.notEqual(acceptancePinned, acceptance);
  assert.ok(
    validateWorkflowContent(acceptancePath, acceptancePinned).some(error =>
      error.includes(
        'job tractor-downstream must call ultramodern-tractor-downstream.yml in published mode without a tractor_ref',
      ),
    ),
  );
  for (const inline of [
    'node -e "require(\'unreviewed\')"',
    "node <<'NODE'",
    'node --input-type=module --eval "await import(\'unreviewed\')"',
  ]) {
    const mutated = content.replace(
      'node scripts/ultramodern-publish/workflow.mjs create-published-identity',
      inline,
    );
    assert.ok(
      validateWorkflowContent(workflowPath, mutated).some(error =>
        error.includes('fixed Node script entrypoints'),
      ),
      inline,
    );
  }
});

test('release gates keep their fail-fast needs edges', () => {
  const workflowPath = '.github/workflows/publish-bleedingdev.yml';
  const content = fs.readFileSync(
    new URL(`../../../${workflowPath}`, import.meta.url),
    'utf8',
  );
  /**
   * @param {string} source
   */
  const edgeErrors = source =>
    validateWorkflowContent(workflowPath, source).filter(
      error =>
        error.includes('must need') || error.includes('--check-registry'),
    );
  assert.deepEqual(edgeErrors(content), []);
  // A job's key, name, runner, timeout and needs, up to its condition.
  /**
   * @param {string} jobId
   */
  const jobHead = jobId => {
    const start = content.indexOf(`\n  ${jobId}:\n`);
    return content.slice(start, content.indexOf('    if: >-\n', start));
  };
  for (const [
    edge,
    job,
    need,
  ] of /** @satisfies {[string,string,string][]} */ ([
    [
      '      - qualify-source\n      - reconcile-sidecars\n      - accept-release\n      # A dry run is green only when the Tractor rehearsal is.\n',
      'validate-release',
      'reconcile-sidecars',
    ],
    [
      '      - qualify-source\n      - reconcile-sidecars\n      - accept-release\n      # Nothing reaches npm',
      'publish-sidecars',
      'reconcile-sidecars',
    ],
    [jobHead('prepare-release'), 'prepare-release', 'publish-security'],
    [
      jobHead('qualify-source-compute'),
      'qualify-source-compute',
      'publish-security',
    ],
    [
      '      - prepare-release\n    steps:',
      'reconcile-sidecars',
      'prepare-release',
    ],
    [
      '      - accept-release\n      # A dry run is green only when the Tractor rehearsal is.\n      - rehearse-tractor\n',
      'validate-release',
      'rehearse-tractor',
    ],
  ])) {
    assert.equal(content.split(edge).length, 2, edge);
    const kept = edge.replace(`      - ${need}\n`, '');
    assert.deepEqual(edgeErrors(content.replace(edge, kept)), [
      `${workflowPath} job ${job} must need ${need} so a registry or rehearsal failure stops the release before the expensive jobs finish`,
    ]);
  }
  const check =
    'run: node scripts/ultramodern-publish/publish-sidecars.mjs --check-registry';
  assert.ok(content.includes(check));
  assert.equal(
    edgeErrors(content.replace(check, 'run: echo skipped')).length,
    1,
  );
});

test('release qualification needs integration on its own commit', () => {
  assertPublishMutationRejected(
    'source qualification loses its own integration prerequisite',
    workflow => {
      const job = present(workflow.jobs['qualify-source']);
      assert.ok(strings(job.needs).includes('integration'));
      job.needs = strings(job.needs).filter(need => need !== 'integration');
    },
    /must need an integration job/u,
  );
  assertPublishMutationRejected(
    'source qualification calls a different suite',
    workflow => {
      assert.equal(
        present(workflow.jobs['integration']).uses,
        './.github/workflows/integration-test.yml',
      );
      present(workflow.jobs['integration']).uses =
        './.github/workflows/ut-Linux.yml';
    },
    /must need an integration job/u,
  );
});

test('release qualification overlaps integration and issues no receipt before both pass', () => {
  const workflowPath = '.github/workflows/publish-bleedingdev.yml';
  const content = fs.readFileSync(
    new URL(`../../../${workflowPath}`, import.meta.url),
    'utf8',
  );
  const workflow = parseWorkflow(content);
  const results = {
    ...Object.fromEntries(
      Object.keys(workflow.jobs).map(jobId => [jobId, 'success']),
    ),
    'select-integration-evidence': integrationRun,
    'reconcile-sidecars': sidecarsPublish,
  };
  const context = {
    github: {
      actor: 'BleedingDev',
      triggering_actor: 'BleedingDev',
      repository_owner: 'ultramodernjs',
      ref: 'refs/heads/main-ultramodern',
    },
    inputs: { mode: 'cohort', dry_run: false, recovery_run_id: '' },
    vars: {},
  };
  /**
   * @param {string} jobId
   */
  const schedules = (jobId, overrides = {}, inputs = context.inputs) =>
    evaluateJobSchedule({
      workflow,
      jobId,
      results: { ...results, ...overrides },
      context: { ...context, inputs },
    });
  assert.deepEqual(present(workflow.jobs['qualify-source-compute']).needs, [
    'publish-security',
  ]);
  assert.deepEqual(present(workflow.jobs['qualify-source']).needs, [
    'integration',
    'qualify-source-compute',
    'select-integration-evidence',
  ]);
  const reused = {
    'select-integration-evidence': integrationReuse,
    integration: 'skipped',
  };
  for (const jobId of ['qualify-source', 'publish', 'publish-sidecars']) {
    assert.equal(schedules(jobId), true, jobId);
    assert.equal(schedules(jobId, reused), true, `${jobId} reuses`);
    for (const result of ['success', 'failure', 'cancelled'])
      assert.equal(
        schedules(jobId, { ...reused, integration: result }),
        false,
        `${jobId} rejects a reuse decision with integration ${result}`,
      );
    for (const result of ['failure', 'cancelled', 'skipped'])
      assert.equal(
        schedules(jobId, {
          ...reused,
          'select-integration-evidence': {
            result,
            outputs: { decision: 'reuse' },
          },
        }),
        false,
        `${jobId} rejects a reuse decision from a ${result} selector`,
      );
    for (const selected of [
      'success',
      { result: 'success' },
      { result: 'success', outputs: { decision: 'skip' } },
    ])
      assert.equal(
        schedules(jobId, {
          integration: 'skipped',
          'select-integration-evidence': selected,
        }),
        false,
        `${jobId} rejects a skipped integration without a reuse decision`,
      );
  }
  assert.equal(schedules('integration'), true);
  assert.equal(schedules('integration', reused), false);
  assert.equal(
    schedules('integration', { 'select-integration-evidence': 'success' }),
    false,
  );
  for (const prerequisite of ['integration', 'qualify-source-compute']) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(
        schedules('qualify-source-compute', { [prerequisite]: result }),
        true,
        `compute remains independent of ${prerequisite} ${result}`,
      );
      for (const jobId of ['qualify-source', 'publish', 'publish-sidecars']) {
        assert.equal(
          schedules(jobId, { [prerequisite]: result }),
          false,
          `${jobId} rejects ${prerequisite} ${result}`,
        );
      }
    }
  }
  for (const result of ['failure', 'cancelled', 'skipped']) {
    for (const jobId of ['publish', 'publish-sidecars']) {
      assert.equal(schedules(jobId, { 'qualify-source': result }), false);
    }
  }
  assert.equal(
    schedules(
      'qualify-source',
      {},
      {
        mode: 'cohort',
        dry_run: true,
        recovery_run_id: '',
      },
    ),
    true,
    'dry runs still qualify',
  );
  assert.equal(
    schedules(
      'qualify-source',
      {},
      {
        mode: 'cohort',
        dry_run: false,
        recovery_run_id: '77',
      },
    ),
    true,
    'recovery still qualifies its current publication tooling',
  );
});

const modePrerequisites = {
  cohort: [
    'publish-security',
    'select-integration-evidence',
    'integration',
    'qualify-source-compute',
    'qualify-source',
    'reconcile-sidecars',
    'accept-release',
    'rehearse-tractor',
  ],
  sidecars: ['publish-security', 'prepare-sidecars', 'qualify-sidecars'],
};
const requiredPublicationNeeds = {
  'qualify-sidecars': ['publish-security', 'prepare-sidecars'],
  'publish-sidecars': [...modePrerequisites.cohort, ...sidecarJobs],
  publish: [...modePrerequisites.cohort, 'publish-sidecars'],
  'start-release-acceptance': ['publish', 'accept-release'],
};
const identityGuards = [
  "github.actor == 'BleedingDev'",
  "github.triggering_actor == 'BleedingDev'",
  "github.ref == format('refs/heads/{0}', vars.BLEEDINGDEV_PUBLISH_BRANCH || 'main-ultramodern')",
];
/**
 * @param {Workflow} workflow
 * @param {string} mode
 */
const publicationSchedules = (workflow, mode, dryRun = false) => {
  const defaults = {
    workflow,
    results: publicationResults(workflow, mode, dryRun),
    context: publicationContext(mode, dryRun),
  };
  return (/** @type {string} */ jobId, overrides = {}) =>
    evaluateJobSchedule({ ...defaults, jobId, ...overrides });
};
/**
 * @param {Workflow} workflow
 * @param {string} jobId
 * @param {string} name
 */
const publishStep = (workflow, jobId, name) => {
  const step = stepsOf(present(workflow.jobs[jobId])).find(
    candidate => candidate.name === name,
  );
  assert.ok(step, jobId + ': ' + name);
  return step;
};
/**
 * @param {string} field
 * @param {unknown} value
 */
const setField = (field, value) => /** @param {Fields} object */ object => {
  object[field] = value;
};
/**
 * @param {string} field
 */
const removeField = field => /** @param {Fields} object */ object => {
  delete object[field];
};
/**
 * @param {string} expression
 */
const replaceGuard =
  (expression, replacement = 'true') =>
  /** @param {Job} job */
  job => {
    assert.ok(text(job.if).includes(expression), expression);
    job.if = text(job.if).replace(expression, replacement);
  };
/**
 * @param {string} jobId
 * @param {string} label
 * @param {(job: Job) => void} mutate
 * @param {RegExp} [pattern]
 */
const assertJobMutationRejected = (jobId, label, mutate, pattern) =>
  assertPublishMutationRejected(
    jobId + ': ' + label,
    workflow => mutate(present(workflow.jobs[jobId])),
    pattern ?? new RegExp(jobId + '|mode|publication', 'u'),
  );
/**
 * @param {string} jobId
 * @param {string} name
 * @param {string} label
 * @param {(step: Step) => void} mutate
 */
const assertStepMutationRejected = (jobId, name, label, mutate) =>
  assertPublishMutationRejected(
    name + ': ' + label,
    workflow => mutate(publishStep(workflow, jobId, name)),
    /sidecar|qualification|artifact|cohort|mode|publication/iu,
  );

test('publication modes run their selected path with the inactive path skipped', () => {
  const workflow = readPublishWorkflow();
  for (const mode of ['cohort', 'sidecars']) {
    for (const dryRun of [false, true]) {
      const results = publicationResults(workflow, mode, dryRun);
      const schedules = publicationSchedules(workflow, mode, dryRun);
      for (const jobId of Object.keys(workflow.jobs)) {
        assert.equal(
          schedules(jobId),
          resultOf(results[jobId]) === 'success',
          [mode, dryRun ? 'dry' : 'live', jobId].join(' '),
        );
      }
    }
  }
});

test('a cancelled dispatch cannot schedule publication or qualification with successful prerequisites', () => {
  const workflow = readPublishWorkflow();
  for (const mode of ['cohort', 'sidecars']) {
    for (const dryRun of [false, true]) {
      const schedules = publicationSchedules(workflow, mode, dryRun);
      for (const jobId of Object.keys(workflow.jobs)) {
        assert.equal(
          schedules(jobId, { cancelled: true }),
          false,
          [mode, dryRun ? 'dry' : 'live', jobId, 'cancelled dispatch'].join(
            ' ',
          ),
        );
      }
    }
  }
});

test('each active publication gate rejects unsuccessful or absent required results', () => {
  const workflow = readPublishWorkflow();
  const outcomeNeeds = [
    'publish-security',
    'accept-release',
    'rehearse-tractor',
  ];
  /** @type {[string, boolean, string, string[]][]} */
  const requirements = [
    [
      'cohort',
      false,
      'qualify-source',
      ['select-integration-evidence', 'integration', 'qualify-source-compute'],
    ],
    [
      'sidecars',
      false,
      'qualify-sidecars',
      requiredPublicationNeeds['qualify-sidecars'],
    ],
    ['cohort', false, 'publish-sidecars', modePrerequisites.cohort],
    ['sidecars', false, 'publish-sidecars', modePrerequisites.sidecars],
    ['cohort', false, 'publish', requiredPublicationNeeds.publish],
    [
      'cohort',
      false,
      'start-release-acceptance',
      requiredPublicationNeeds['start-release-acceptance'],
    ],
    [
      'cohort',
      true,
      'record-publish-outcome',
      [...outcomeNeeds, 'validate-release'],
    ],
    [
      'cohort',
      true,
      'validate-release',
      [
        'qualify-source',
        'reconcile-sidecars',
        'accept-release',
        'rehearse-tractor',
      ],
    ],
  ];
  for (const [mode, dryRun, jobId, required] of requirements) {
    const schedules = publicationSchedules(workflow, mode, dryRun);
    assert.equal(
      schedules(jobId),
      true,
      [mode, jobId, 'successful prerequisites'].join(' '),
    );
    for (const prerequisite of required) {
      for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
        const results = publicationResults(workflow, mode, dryRun);
        if (result === undefined) delete results[prerequisite];
        // A job that failed after writing its outputs still exposes them.
        else if (typeof results[prerequisite] === 'object')
          results[prerequisite] = { ...results[prerequisite], result };
        else results[prerequisite] = result;
        assert.equal(
          schedules(jobId, { results }),
          false,
          [mode, jobId, prerequisite, result ?? 'missing'].join(' '),
        );
      }
    }
  }
});

test('the sidecar publisher runs only on a publish decision and publish accepts its skip only on reuse', () => {
  const workflow = readPublishWorkflow();
  const schedules = publicationSchedules(workflow, 'cohort');
  /**
   * @param {string} decision
   */
  const decided = (decision, result = 'success') => ({
    result,
    outputs: { decision },
  });
  /**
   * @param {Outcome} sidecars
   * @param {Outcome} reconcile
   */
  const withResults = (sidecars, reconcile) => ({
    results: {
      ...publicationResults(workflow, 'cohort'),
      'publish-sidecars': sidecars,
      'reconcile-sidecars': reconcile,
    },
  });
  assert.equal(
    schedules('publish-sidecars', withResults('success', sidecarsPublish)),
    true,
  );
  for (const reconcile of [
    sidecarsReuse,
    { result: 'success' },
    decided('skip'),
    'success',
  ])
    assert.equal(
      schedules('publish-sidecars', withResults('success', reconcile)),
      false,
      `publisher must not run on ${JSON.stringify(reconcile)}`,
    );
  // Sidecars mode has no reconcile-sidecars and keeps its own clause.
  assert.equal(
    publicationSchedules(workflow, 'sidecars')('publish-sidecars'),
    true,
  );

  assert.equal(
    schedules('publish', withResults('success', sidecarsPublish)),
    true,
  );
  assert.equal(
    schedules('publish', withResults('skipped', sidecarsReuse)),
    true,
  );
  for (const [sidecars, reconcile] of /** @satisfies {[Outcome,Outcome][]} */ ([
    ['skipped', sidecarsPublish],
    ['skipped', { result: 'success' }],
    ['skipped', decided('skip')],
    ['skipped', 'success'],
    ['success', sidecarsReuse],
    ['success', { result: 'success' }],
    ['failure', sidecarsPublish],
    ['failure', sidecarsReuse],
    ['cancelled', sidecarsPublish],
    ['cancelled', sidecarsReuse],
    ['skipped', decided('reuse', 'failure')],
    ['skipped', decided('reuse', 'cancelled')],
    ['skipped', decided('reuse', 'skipped')],
    ['success', decided('publish', 'failure')],
  ]))
    assert.equal(
      schedules('publish', withResults(sidecars, reconcile)),
      false,
      `publish must refuse publish-sidecars ${sidecars} with ${JSON.stringify(reconcile)}`,
    );
  // The run continues to npm acceptance only through publish itself.
  const handoff = withResults('skipped', sidecarsReuse);
  assert.equal(schedules('start-release-acceptance', handoff), true);
  assert.equal(
    schedules('start-release-acceptance', {
      results: { ...handoff.results, publish: 'skipped' },
    }),
    false,
  );
});

for (const [
  label,
  mutate,
  pattern,
] of /** @satisfies {[string,Mutation,RegExp][]} */ ([
  [
    'sidecar publisher without the decision',
    workflow => {
      const job = present(workflow.jobs['publish-sidecars']);
      const clause =
        " && needs.reconcile-sidecars.outputs.decision == 'publish'";
      assert.ok(text(job.if).includes(clause));
      job.if = text(job.if).replace(clause, '');
    },
    /publish-sidecars must run in cohort mode only when reconcile-sidecars decided publish/u,
  ],
  [
    'publish accepting any skipped sidecar publisher',
    workflow => {
      const job = present(workflow.jobs['publish']);
      const clause = " && needs.reconcile-sidecars.outputs.decision == 'reuse'";
      assert.ok(text(job.if).includes(clause));
      job.if = text(job.if).replace(clause, '');
    },
    /publish must require publish-sidecars to pass on a publish decision or to be skipped on a reuse decision/u,
  ],
  [
    'publish refusing every skipped sidecar publisher',
    workflow => {
      const job = present(workflow.jobs['publish']);
      const clause =
        "((needs.publish-sidecars.result == 'success' && needs.reconcile-sidecars.outputs.decision == 'publish') || (needs.publish-sidecars.result == 'skipped' && needs.reconcile-sidecars.outputs.decision == 'reuse'))";
      assert.ok(text(job.if).includes(clause));
      job.if = text(job.if).replace(
        clause,
        "needs.publish-sidecars.result == 'success'",
      );
    },
    /publish must require publish-sidecars to pass on a publish decision or to be skipped on a reuse decision/u,
  ],
  [
    'decision step renamed',
    workflow => {
      const step = stepsOf(present(workflow.jobs['reconcile-sidecars'])).find(
        candidate => candidate['id'] === 'reconcile',
      );
      assert.ok(step);
      step['id'] = 'reconciled';
    },
    /reconcile-sidecars must output only the decision/u,
  ],
  [
    'decision not written',
    workflow => {
      const step = stepsOf(present(workflow.jobs['reconcile-sidecars'])).find(
        candidate => candidate['id'] === 'reconcile',
      );
      assert.ok(step);
      step.run = text(step.run).replace('--github-output "$GITHUB_OUTPUT"', '');
    },
    /reconcile-sidecars must output only the decision/u,
  ],
  [
    'decision output from another step',
    workflow => {
      fields(present(workflow.jobs['reconcile-sidecars'])['outputs'])[
        'decision'
      ] = githubExpression('steps.other.outputs.decision');
    },
    /reconcile-sidecars must output only the decision/u,
  ],
  [
    'decision check that never fails',
    workflow => {
      const step = stepsOf(present(workflow.jobs['reconcile-sidecars'])).find(
        candidate => candidate.env?.['SIDECAR_DECISION'] !== undefined,
      );
      assert.ok(step);
      step.run = text(step.run).replace('*) exit 1 ;;', '*) ;;');
    },
    /reconcile-sidecars must output only the decision/u,
  ],
  [
    'decision without the attempt that read npm',
    workflow => {
      delete fields(present(workflow.jobs['reconcile-sidecars'])['outputs'])[
        'attempt'
      ];
    },
    /reconcile-sidecars must output only the decision .* and the attempt that read npm/u,
  ],
  [
    'publish without the sidecar re-read for an earlier attempt',
    workflow => {
      const steps = stepsOf(present(workflow.jobs['publish']));
      const at = steps.findIndex(step =>
        String(step.run).includes('$RUNNER_TEMP/sidecar-decision'),
      );
      assert.ok(at > 0);
      steps.splice(at, 1);
    },
    /publish must read the sidecars from npm again/u,
  ],
  [
    'sidecar re-read that runs only in the first attempt',
    workflow => {
      const step = stepsOf(present(workflow.jobs['publish'])).find(candidate =>
        String(candidate.run).includes('$RUNNER_TEMP/sidecar-decision'),
      );
      assert.ok(step);
      step.if = "github.run_attempt == '1'";
    },
    /publish must read the sidecars from npm again/u,
  ],
  [
    'sidecar re-read that accepts a publish decision',
    workflow => {
      const step = stepsOf(present(workflow.jobs['publish'])).find(candidate =>
        String(candidate.run).includes('$RUNNER_TEMP/sidecar-decision'),
      );
      assert.ok(step);
      step.run = text(step.run).replace(/\n\s*test .*\n?$/u, '\n');
    },
    /publish must read the sidecars from npm again/u,
  ],
  [
    'sidecar re-read after the cohort upload',
    workflow => {
      const steps = stepsOf(present(workflow.jobs['publish']));
      const at = steps.findIndex(step =>
        String(step.run).includes('$RUNNER_TEMP/sidecar-decision'),
      );
      const [reread] = steps.splice(at, 1);
      steps.splice(at + 1, 0, present(reread));
    },
    /publish must read the sidecars from npm again/u,
  ],
]))
  test(`release validator rejects a ${label}`, () => {
    assertPublishMutationRejected(label, mutate, pattern);
  });

test('publication guards reject the wrong identity, ref, mode, and dry-run type', () => {
  const workflow = readPublishWorkflow();
  for (const mode of ['cohort', 'sidecars']) {
    const context = publicationContext(mode);
    const schedules = publicationSchedules(workflow, mode);
    const activeJobs = [
      'publish-security',
      ...(mode === 'cohort'
        ? cohortJobs.filter(id => !dryCohortJobs.includes(id))
        : sidecarJobs),
      'publish-sidecars',
    ];
    for (const jobId of activeJobs) {
      for (const [field, value] of /** @satisfies {[string,unknown][]} */ ([
        ['actor', 'someone-else'],
        ['triggering_actor', 'someone-else'],
        ['ref', 'refs/pull/211/merge'],
        ['ref', 'refs/heads/unreviewed'],
      ])) {
        assert.equal(
          schedules(jobId, {
            context: {
              ...context,
              github: { ...context.github, [field]: value },
            },
          }),
          false,
          [mode, jobId, field, value].join(' '),
        );
      }
      const configuredBranch = {
        ...context,
        github: { ...context.github, ref: 'refs/heads/release-approved' },
        vars: { BLEEDINGDEV_PUBLISH_BRANCH: 'release-approved' },
      };
      assert.equal(
        schedules(jobId, { context: configuredBranch }),
        true,
        [mode, jobId, 'configured publication branch'].join(' '),
      );
      assert.equal(
        schedules(jobId, {
          context: { ...configuredBranch, github: context.github },
        }),
        false,
        [mode, jobId, 'default branch cannot replace configured branch'].join(
          ' ',
        ),
      );
    }
    for (const inputMode of [undefined, '', 'unknown', 'sidecars-invalid']) {
      for (const jobId of [...cohortJobs, ...sidecarJobs, 'publish-sidecars']) {
        assert.equal(
          schedules(jobId, {
            context: {
              ...context,
              inputs: { ...context.inputs, mode: inputMode },
            },
          }),
          false,
          [jobId, 'mode', inputMode ?? 'missing'].join(' '),
        );
      }
    }
    // Expression comparisons ignore case; the input-validation job rejects
    // uppercase modes before any downstream publication job can run.
    for (const jobId of [...oidcJobs, 'record-publish-outcome']) {
      assert.equal(
        schedules(jobId, {
          context: {
            ...context,
            inputs: { ...context.inputs, mode: mode.toUpperCase() },
          },
          results: {
            ...publicationResults(workflow, mode),
            'publish-security': 'failure',
          },
        }),
        false,
        [jobId, 'invalid uppercase mode cannot pass input validation'].join(
          ' ',
        ),
      );
    }
    for (const dryRun of [true, undefined, 'false', 'true']) {
      for (const jobId of [...oidcJobs, 'start-release-acceptance']) {
        assert.equal(
          schedules(jobId, {
            context: {
              ...context,
              inputs: { ...context.inputs, dry_run: dryRun },
            },
          }),
          false,
          [mode, jobId, 'dry_run', String(dryRun)].join(' '),
        );
      }
    }
  }
});

test('cohort outcomes require the exact inactive publication or validation skips', () => {
  const workflow = readPublishWorkflow();
  for (const [dryRun, inactive] of /** @satisfies {[boolean,string[]][]} */ ([
    [false, ['validate-release']],
    [true, ['publish-sidecars', 'publish']],
  ])) {
    const schedules = publicationSchedules(workflow, 'cohort', dryRun);
    for (const jobId of inactive) {
      for (const result of ['success', 'failure', 'cancelled', undefined]) {
        const results = publicationResults(workflow, 'cohort', dryRun);
        if (result === undefined) delete results[jobId];
        else results[jobId] = result;
        assert.equal(
          schedules('record-publish-outcome', { results }),
          false,
          [dryRun ? 'dry' : 'live', jobId, result ?? 'missing'].join(' '),
        );
      }
    }
  }
});

test('successful inactive jobs cannot authorize the other publication mode', () => {
  const workflow = readPublishWorkflow();
  const allSuccessful = Object.fromEntries(
    Object.keys(workflow.jobs).map(id => [id, 'success']),
  );
  for (const dryRun of [false, true]) {
    for (const [mode, inactive] of /** @satisfies {[string,string[]][]} */ ([
      ['sidecars', cohortJobs],
      ['cohort', sidecarJobs],
    ])) {
      const schedules = publicationSchedules(workflow, mode, dryRun);
      for (const jobId of inactive) {
        const results =
          jobId === 'record-publish-outcome'
            ? {
                ...allSuccessful,
                'validate-release': dryRun ? 'success' : 'skipped',
                'publish-sidecars': dryRun ? 'skipped' : 'success',
                publish: dryRun ? 'skipped' : 'success',
              }
            : allSuccessful;
        assert.equal(
          schedules(jobId, { results }),
          false,
          [mode, jobId, 'forged successful inactive jobs'].join(' '),
        );
      }
    }
  }
  for (const [mode, failedGate] of /** @satisfies {[string,string][]} */ ([
    ['cohort', 'accept-release'],
    ['cohort', 'rehearse-tractor'],
    ['sidecars', 'prepare-sidecars'],
    ['sidecars', 'qualify-sidecars'],
  ])) {
    assert.equal(
      publicationSchedules(workflow, mode)('publish-sidecars', {
        results: { ...allSuccessful, [failedGate]: 'failure' },
      }),
      false,
      [mode, failedGate, 'cannot fall back to inactive successful branch'].join(
        ' ',
      ),
    );
  }
});

test('release validator rejects changes to the explicit publication mode contract', () => {
  const {
    required,
    type,
    options,
    default: defaultMode,
  } = fields(inputsOf(readPublishWorkflow())['mode']);
  assert.deepEqual(
    { required, type, options, defaultMode },
    {
      required: true,
      type: 'choice',
      options: ['cohort', 'sidecars'],
      defaultMode: 'cohort',
    },
  );
  /** @type {[string, string, FieldMutation, boolean?][]} */
  const mutations = [
    ['mode', 'missing mode', removeField('mode'), true],
    ['mode', 'optional mode', setField('required', false)],
    ['mode', 'unrestricted mode', setField('type', 'string')],
    ['mode', 'sidecar default', setField('default', 'sidecars')],
    ['mode', 'unknown default', setField('default', 'other')],
    ['mode', 'missing cohort option', setField('options', ['sidecars'])],
    ['mode', 'missing sidecar option', setField('options', ['cohort'])],
    [
      'mode',
      'unknown option',
      setField('options', ['cohort', 'sidecars', 'unqualified']),
    ],
    [
      'mode',
      'duplicated option',
      setField('options', ['cohort', 'sidecars', 'cohort']),
    ],
    [
      'version',
      'sidecars require a cohort version',
      setField('required', true),
    ],
    [
      'version',
      'sidecars default to a cohort version',
      setField('default', '3.8.3-ultramodern.1'),
    ],
  ];
  for (const [input, label, mutate, root] of mutations) {
    assertPublishMutationRejected(
      label,
      candidate => {
        const inputs = inputsOf(candidate);
        mutate(root === true ? inputs : fields(inputs[input]));
      },
      /mode|publication/iu,
    );
  }
});

test('release validator keeps publication input validation bound to dispatch values', () => {
  const jobId = 'publish-security';
  const name = 'Validate publish inputs';
  for (const field of [
    'PUBLISH_MODE',
    'SIDECAR_PROFILE',
    'PUBLISH_VERSION',
    'RECOVERY_RUN_ID',
    'RECOVERY_RUN_ATTEMPT',
    'RECOVERY_QUALIFICATION_ATTEMPT',
  ]) {
    assertStepMutationRejected(
      jobId,
      name,
      'preflight ignores ' + field,
      step => {
        fields(step.env)[field] = '';
      },
    );
  }
  for (const expression of [
    '[[ -z "$PUBLISH_VERSION" && -z "$RECOVERY_RUN_ID" && -z "$RECOVERY_RUN_ATTEMPT" && -z "$RECOVERY_QUALIFICATION_ATTEMPT" ]]',
    '*) exit 1 ;;',
  ]) {
    assertStepMutationRejected(
      jobId,
      name,
      'preflight removes ' + expression,
      step => {
        assert.ok(text(step.run).includes(expression));
        step.run = text(step.run).replace(expression, 'true');
      },
    );
  }
});

test('release validator requires the closed sidecar profile choice and parser default', () => {
  const input = fields(inputsOf(readPublishWorkflow())['sidecar_profile']);
  const options = ['parser', 'mf-sdk', 'tanstack-redact', 'mf-cohort'];
  assert.deepEqual(
    {
      required: input['required'],
      type: input['type'],
      options: input['options'],
      default: input['default'],
    },
    { required: true, type: 'choice', options, default: 'parser' },
  );
  /** @type {FieldCase[]} */
  const mutations = [
    ['missing profile', removeField('sidecar_profile'), true],
    ['optional profile', setField('required', false)],
    ['unrestricted profile', setField('type', 'string')],
    ...options.map(
      /** @returns {FieldCase} */ option => [
        `missing ${option} option`,
        setField(
          'options',
          options.filter(candidate => candidate !== option),
        ),
      ],
    ),
    ...[...options.slice(1), 'other'].map(
      /** @returns {FieldCase} */ value => [
        `${value} default`,
        setField('default', value),
      ],
    ),
    ['unknown option', setField('options', [...options, 'other'])],
    ['duplicate option', setField('options', [...options, 'parser'])],
  ];
  for (const [label, mutate, root] of mutations) {
    assertPublishMutationRejected(
      label,
      workflow => {
        const inputs = inputsOf(workflow);
        mutate(root === true ? inputs : fields(inputs['sidecar_profile']));
      },
      /sidecar profile.*choice with parser default/u,
    );
  }
});

test('release validator binds every sidecar consumer to the dispatched profile', () => {
  const field = 'BLEEDINGDEV_SIDECAR_PROFILE';
  for (const value of [undefined, '', 'parser', 'mf-sdk', 'other']) {
    assertPublishMutationRejected(
      'global profile binding ' + String(value),
      workflow => {
        if (value === undefined) delete fields(workflow.env)[field];
        else fields(workflow.env)[field] = value;
      },
      /bind the sidecar profile to dispatch/u,
    );
  }
  for (const jobId of [...sidecarJobs, 'publish-sidecars']) {
    for (const value of [
      '',
      'parser',
      'mf-sdk',
      githubExpression('inputs.mode'),
    ]) {
      assertJobMutationRejected(
        jobId,
        'overrides dispatched profile with ' + value,
        job => {
          job.env = { ...job.env, [field]: value };
        },
        /bind the sidecar profile to dispatch/u,
      );
    }
  }
  for (const [jobId, name] of /** @satisfies {[string,string][]} */ ([
    ['prepare-sidecars', 'Prepare the exact authenticated sidecar tarballs'],
    ['qualify-sidecars', 'Qualify the exact sidecar artifact'],
    [
      'qualify-sidecars',
      'Reconcile qualified sidecars without publication authority',
    ],
    [
      'publish-sidecars',
      'Verify independently qualified sidecar bytes and receipt',
    ],
    ['publish-sidecars', 'Publish independently qualified sidecars'],
  ])) {
    for (const value of [
      '',
      'parser',
      'mf-sdk',
      githubExpression('inputs.mode'),
    ]) {
      assertStepMutationRejected(
        jobId,
        name,
        'overrides dispatched profile',
        step => {
          step.env = { ...step.env, [field]: value };
        },
      );
    }
  }
});

test('release validator accepts matching profile overrides and inherited profile bindings', () => {
  const workflow = readPublishWorkflow();
  const field = 'BLEEDINGDEV_SIDECAR_PROFILE';
  const expression = githubExpression('inputs.sidecar_profile');
  for (const jobId of [...sidecarJobs, 'publish-sidecars']) {
    const job = present(workflow.jobs[jobId]);
    job.env = { ...job.env, [field]: expression };
    for (const step of stepsOf(job)) {
      if (step.env !== undefined && Object.hasOwn(step.env, field))
        delete fields(step.env)[field];
    }
  }
  assert.deepEqual(
    validateWorkflowContent(publishWorkflowPath, yaml.dump(workflow)),
    [],
  );
});

test('every dispatchable sidecar profile passes the actual publish input shell guard', () => {
  const workflow = parseWorkflow(fs.readFileSync(publishWorkflowPath, 'utf8'));
  const step = stepsOf(present(workflow.jobs['publish-security'])).find(
    item => item.name === 'Validate publish inputs',
  );
  /**
   * @param {string} profile
   */
  const guard = profile => {
    const result = spawnSync('bash', ['-e', '-c', text(present(step).run)], {
      env: {
        PATH: process.env['PATH'],
        PUBLISH_MODE: 'sidecars',
        SIDECAR_PROFILE: profile,
      },
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    return result;
  };
  for (const profile of strings(
    fields(inputsOf(workflow)['sidecar_profile'])['options'],
  )) {
    const result = guard(profile);
    assert.equal(result.status, 0, `${profile}: ${result.stderr}`);
  }
  assert.equal(guard('unreviewed-profile').status, 1);
});

test('release validator rejects SDK cohort inputs and unknown sidecar profiles', () => {
  const parserGuard = '[[ "$SIDECAR_PROFILE" == parser ]]';
  const sidecarGuard =
    '[[ "$SIDECAR_PROFILE" == parser || "$SIDECAR_PROFILE" == mf-sdk || "$SIDECAR_PROFILE" == tanstack-redact || "$SIDECAR_PROFILE" == mf-cohort ]] || exit 1';
  for (const [
    label,
    guard,
    replacement,
  ] of /** @satisfies {[string,string,string][]} */ ([
    ['SDK in cohort mode', parserGuard, sidecarGuard],
    ['unguarded cohort profile', parserGuard, 'true'],
    ['unguarded sidecar profile', sidecarGuard, 'true'],
    ['unknown sidecar profile', sidecarGuard, '[[ -n "$SIDECAR_PROFILE" ]]'],
  ])) {
    assertStepMutationRejected(
      'publish-security',
      'Validate publish inputs',
      label,
      step => {
        assert.ok(text(step.run).includes(guard));
        step.run = text(step.run).replace(guard, replacement);
      },
    );
  }
  assertStepMutationRejected(
    'publish-security',
    'Validate publish inputs',
    'conditionally skips input validation',
    setField('if', "inputs.sidecar_profile == 'parser'"),
  );
});

test('release validator requires preparation to pass the dispatched profile explicitly', () => {
  const argument = '--profile "$BLEEDINGDEV_SIDECAR_PROFILE"';
  for (const replacement of [
    '',
    '--profile parser',
    '--profile mf-sdk',
    '--profile "$PUBLISH_MODE"',
  ]) {
    assertStepMutationRejected(
      'prepare-sidecars',
      'Prepare the exact authenticated sidecar tarballs',
      'changes the selected profile argument',
      step => {
        assert.ok(text(step.run).includes(argument));
        step.run = text(step.run).replace(argument, replacement);
      },
    );
  }
});

test('release validator requires candidate separation and every selected probe test before qualification', () => {
  const name = 'Test sidecar artifact and qualification contracts';
  for (const file of [
    'scripts/ultramodern-publish/__tests__/packed-mf-sdk-probe.test.js',
    'scripts/ultramodern-publish/__tests__/packed-redact-probe.test.js',
    'scripts/ultramodern-publish/__tests__/candidate-set-separation.test.js',
    'scripts/ultramodern-publish/__tests__/mf-cohort-profile.test.js',
    'scripts/ultramodern-publish/__tests__/packed-mf-cohort-probe.test.js',
  ]) {
    assertStepMutationRejected(
      'qualify-sidecars',
      name,
      `omits ${path.basename(file)}`,
      step => {
        assert.ok(text(step.run).includes(file));
        step.run = text(step.run).replace(file, '');
      },
    );
  }
  assertStepMutationRejected(
    'qualify-sidecars',
    name,
    'runs SDK probes only in parser mode',
    setField('if', "inputs.sidecar_profile == 'parser'"),
  );
  assertJobMutationRejected(
    'qualify-sidecars',
    'tests follow qualification',
    job => {
      const tests = stepsOf(job).find(step => step.name === name);
      const qualify = stepsOf(job).find(
        step => step.name === 'Qualify the exact sidecar artifact',
      );
      assert.ok(tests);
      assert.ok(qualify);
      stepsOf(job).splice(stepsOf(job).indexOf(tests), 1);
      stepsOf(job).splice(stepsOf(job).indexOf(qualify) + 1, 0, tests);
    },
  );
});

test('release validator binds registry preflights to the selected publication mode and profile', () => {
  const cohort = 'Check every sidecar name exists on npm';
  const sidecars = 'Check selected sidecar names exist on npm';
  for (const name of [cohort, sidecars]) {
    assertPublishMutationRejected(
      'missing registry preflight ' + name,
      workflow => {
        const job = present(workflow.jobs['publish-security']);
        assert.ok(stepsOf(job).some(step => step.name === name));
        job.steps = stepsOf(job).filter(step => step.name !== name);
      },
      /registry preflights/u,
    );
    for (const mutate of [
      removeField('if'),
      setField('if', "inputs.mode == 'cohort' || inputs.mode == 'sidecars'"),
    ]) {
      assertStepMutationRejected(
        'publish-security',
        name,
        'checks recipes for another publication mode',
        mutate,
      );
    }
  }
  for (const replacement of [
    '',
    '--profile parser',
    '--profile mf-sdk',
    '--profile "$PUBLISH_MODE"',
  ]) {
    assertStepMutationRejected(
      'publish-security',
      sidecars,
      'changes the dispatched registry profile',
      step => {
        const argument = '--profile "$BLEEDINGDEV_SIDECAR_PROFILE"';
        assert.ok(text(step.run).includes(argument));
        step.run = text(step.run).replace(argument, replacement);
      },
    );
  }
  assertStepMutationRejected(
    'publish-security',
    cohort,
    'narrows the cohort registry check to one profile',
    step => {
      step.run += ' --mode sidecars --profile parser';
    },
  );
  assertPublishMutationRejected(
    'extra registry preflight outside publish-security',
    workflow => {
      const step = stepsOf(present(workflow.jobs['publish-security'])).find(
        item => item.name === sidecars,
      );
      assert.ok(step);
      stepsOf(present(workflow.jobs['qualify-sidecars'])).push(
        structuredClone(step),
      );
    },
    /registry preflights/u,
  );
});

test('release validator rejects missing mode and identity guards', () => {
  for (const [mode, jobIds] of /** @satisfies {[string,string[]][]} */ ([
    ['cohort', cohortJobs],
    ['sidecars', sidecarJobs],
  ])) {
    for (const jobId of jobIds) {
      for (const expression of [
        "inputs.mode == '" + mode + "'",
        ...identityGuards,
      ]) {
        assertJobMutationRejected(
          jobId,
          'remove ' + expression,
          replaceGuard(expression),
        );
      }
      assertJobMutationRejected(jobId, 'has no job guard', removeField('if'));
    }
  }
  for (const expression of [
    'cancelled() == false',
    ...identityGuards,
    'inputs.dry_run == false',
    "inputs.mode == 'cohort'",
    "inputs.mode == 'sidecars'",
  ]) {
    assertJobMutationRejected(
      'publish-sidecars',
      'remove ' + expression,
      replaceGuard(expression),
    );
  }
  for (const jobId of [
    'publish-sidecars',
    'publish',
    'start-release-acceptance',
  ]) {
    assertJobMutationRejected(
      jobId,
      'loses status functions across inactive skipped ancestors',
      job => {
        replaceGuard('always()')(job);
        replaceGuard('cancelled() == false')(job);
      },
    );
  }
  for (const jobId of [
    'publish',
    'start-release-acceptance',
    'record-publish-outcome',
  ]) {
    assertJobMutationRejected(
      jobId,
      'loses its cancellation guard',
      replaceGuard('cancelled() == false'),
      /cancelled|cancellation/u,
    );
  }
});

test('release validator preserves sidecar qualification, Tractor, and publication order edges', () => {
  for (const [jobId, needs] of Object.entries(requiredPublicationNeeds)) {
    for (const need of needs) {
      assertJobMutationRejected(jobId, 'must retain ' + need, job => {
        assert.ok(strings(job.needs).includes(need));
        job.needs = strings(job.needs).filter(candidate => candidate !== need);
      });
      assertJobMutationRejected(
        jobId,
        'must require successful ' + need,
        job => {
          replaceGuard('needs.' + need + ".result == 'success'")(job);
          // Exercise an unsafe change instead of relying on implicit success.
          if (jobId === 'qualify-sidecars') job.if = 'always() && ' + job.if;
        },
      );
    }
  }
});

test('release validator confines sidecar preparation and qualification to read-only known jobs', () => {
  for (const scope of ['contents', 'id-token', 'actions', 'packages']) {
    for (const jobId of sidecarJobs) {
      assertJobMutationRejected(
        jobId,
        scope + ' write',
        setField('permissions', { [scope]: 'write' }),
        /permission|write|read-only/iu,
      );
    }
    assertPublishMutationRejected(
      'inherited ' + scope + ' write',
      workflow => {
        fields(workflow.permissions)[scope] = 'write';
      },
      /permission|write|read-only/iu,
    );
  }
  for (const jobId of sidecarJobs) {
    assertPublishMutationRejected(
      'missing ' + jobId,
      workflow => delete workflow.jobs[jobId],
      /closed|job graph|publication|sidecar/iu,
    );
  }
  assertPublishMutationRejected(
    'unknown read-only release job',
    workflow => {
      workflow.jobs['unqualified-sidecars'] = {
        'runs-on': 'ubuntu-24.04',
        permissions: { contents: 'read' },
        steps: [{ run: 'echo unqualified' }],
      };
    },
    /closed|job graph|unqualified-sidecars/iu,
  );
  for (const jobId of oidcJobs) {
    for (const [field, value] of /** @satisfies {[string,unknown][]} */ ([
      ['runs-on', 'self-hosted'],
      ['environment', 'unprotected'],
      [
        'permissions',
        { contents: 'read', 'id-token': 'write', packages: 'write' },
      ],
    ])) {
      assertJobMutationRejected(
        jobId,
        'invalid ' + field,
        setField(field, value),
        new RegExp(jobId + '.*hosted runner|OIDC|permissions', 'u'),
      );
    }
  }
});

test('release validator requires sidecar receipt checks and exact artifact identities', () => {
  const names = {
    prepare: 'Upload the immutable sidecar bundle',
    qualifyDownload: 'Download the exact sidecar bundle',
    qualify: 'Qualify the exact sidecar artifact',
    reconcile: 'Reconcile qualified sidecars without publication authority',
    receiptUpload: 'Upload the sidecar qualification receipt',
    publishDownload: 'Download independently qualified sidecar bundle',
    receiptDownload: 'Download sidecar qualification receipt',
    verify: 'Verify independently qualified sidecar bytes and receipt',
    publish: 'Publish independently qualified sidecars',
  };
  for (const [jobId, name] of /** @satisfies {[string,string][]} */ ([
    ['qualify-sidecars', names.qualify],
    ['qualify-sidecars', names.reconcile],
    ['qualify-sidecars', names.receiptUpload],
    ['publish-sidecars', names.verify],
    ['publish-sidecars', names.publish],
  ])) {
    assertStepMutationRejected(jobId, name, 'disabled', setField('if', false));
    assertJobMutationRejected(jobId, name + ' removed', job => {
      job.steps = stepsOf(job).filter(step => step.name !== name);
    });
  }
  for (const [jobId, name] of /** @satisfies {[string,string][]} */ ([
    ['qualify-sidecars', names.reconcile],
    ['publish-sidecars', names.verify],
    ['publish-sidecars', names.publish],
  ])) {
    assertStepMutationRejected(
      jobId,
      name,
      'omits the qualification receipt',
      step => {
        assert.ok(text(step.run).includes('--qualification'));
        step.run = text(step.run).replace(
          '--qualification',
          '--unverified-receipt',
        );
      },
    );
  }
  assertPublishMutationRejected(
    'preparation issues an early sidecar qualification receipt',
    workflow => {
      stepsOf(present(workflow.jobs['prepare-sidecars'])).push(
        structuredClone(
          publishStep(workflow, 'qualify-sidecars', names.qualify),
        ),
      );
    },
    /sidecar|qualification/iu,
  );
  for (const name of [
    'Test sidecar artifact and qualification contracts',
    names.qualify,
    names.reconcile,
  ]) {
    assertStepMutationRejected(
      'qualify-sidecars',
      name,
      'replaced with an echo',
      setField('run', 'echo skipped'),
    );
  }
  /** @type {[string, unknown][]} */
  const uploadMutations = [
    ['name', 'bleedingdev-sidecars-mutable'],
    ['path', '.modern/unverified'],
    ['if-no-files-found', 'warn'],
  ];
  /** @type {[string, unknown][]} */
  const downloadMutations = [
    ['name', 'bleedingdev-sidecars-latest'],
    ['path', '.modern/unverified'],
    ['repository', 'someone-else/ultramodern.js'],
    ['run-id', '41'],
    ['github-token', ''],
  ];
  for (const [
    jobId,
    name,
    mutations,
  ] of /** @satisfies {[string,string,[string,unknown][]][]} */ ([
    ['prepare-sidecars', names.prepare, uploadMutations],
    ['qualify-sidecars', names.receiptUpload, uploadMutations],
    ['qualify-sidecars', names.qualifyDownload, downloadMutations],
    ['publish-sidecars', names.publishDownload, downloadMutations],
    ['publish-sidecars', names.receiptDownload, downloadMutations],
  ])) {
    for (const [field, value] of mutations) {
      assertStepMutationRejected(jobId, name, 'invalid ' + field, step => {
        fields(step.with)[field] = value;
      });
    }
  }
  for (const name of [
    names.publishDownload,
    names.receiptDownload,
    names.verify,
    names.publish,
  ]) {
    assertStepMutationRejected(
      'publish-sidecars',
      name,
      'can run in cohort mode',
      setField('if', 'always()'),
    );
  }
  for (const name of [
    'Download accepted release bundle',
    'Download release acceptance receipt',
    'Verify exact release acceptance receipt',
    'Publish the staged sidecars in alias order',
  ]) {
    for (const condition of [
      undefined,
      'always()',
      "inputs.mode == 'sidecars'",
    ]) {
      assertStepMutationRejected(
        'publish-sidecars',
        name,
        'loses its cohort mode guard',
        condition === undefined ? removeField('if') : setField('if', condition),
      );
    }
  }
  assertPublishMutationRejected(
    'publication precedes verification',
    workflow => {
      const steps = stepsOf(present(workflow.jobs['publish-sidecars']));
      const publish = publishStep(workflow, 'publish-sidecars', names.publish);
      steps.splice(steps.indexOf(publish), 1);
      steps.splice(
        steps.indexOf(publishStep(workflow, 'publish-sidecars', names.verify)),
        0,
        publish,
      );
    },
    /sidecar|qualification|order/iu,
  );
});

test('sidecar bundle and receipt uploads must include hidden files', () => {
  for (const [jobId, name] of /** @satisfies {[string,string][]} */ ([
    ['prepare-sidecars', 'Upload the immutable sidecar bundle'],
    ['qualify-sidecars', 'Upload the sidecar qualification receipt'],
  ])) {
    assert.equal(
      fields(publishStep(readPublishWorkflow(), jobId, name).with)[
        'include-hidden-files'
      ],
      true,
    );
    for (const value of [undefined, false]) {
      assertStepMutationRejected(
        jobId,
        name,
        value === undefined
          ? 'omits hidden files option'
          : 'excludes hidden files',
        step => {
          if (value === undefined)
            delete fields(step.with)['include-hidden-files'];
          else fields(step.with)['include-hidden-files'] = value;
        },
      );
    }
  }
});

test('live publication modes share a non-cancelling lock and dry runs use independent locks', () => {
  const workflow = readPublishWorkflow();
  const group = text(fields(workflow.concurrency)['group']).replace(
    /^\s*\$\{\{\s*|\s*\}\}\s*$/gu,
    '',
  );
  assert.equal(fields(workflow.concurrency)['cancel-in-progress'], false);
  for (const mode of ['cohort', 'sidecars']) {
    for (const dryRun of [false, true]) {
      for (const runId of ['42', '43']) {
        const context = publicationContext(mode, dryRun);
        context.github.run_id = runId;
        const expected = dryRun
          ? 'publish-bleedingdev-dry-run-' + runId
          : 'publish-bleedingdev';
        const probe = {
          jobs: {
            group: { if: githubExpression(group + " == '" + expected + "'") },
          },
        };
        assert.equal(
          evaluateJobSchedule({ workflow: probe, jobId: 'group', context }),
          true,
          [mode, dryRun ? 'dry' : 'live', runId].join(' '),
        );
      }
    }
  }
  /** @type {FieldCase[]} */
  const mutations = [
    ['missing publication lock', removeField('concurrency'), true],
    ['cancels a live publication', setField('cancel-in-progress', true)],
    .../** @satisfies {[string, string][]} */ ([
      [
        'separate live mode locks',
        "format('publish-bleedingdev-{0}', inputs.mode)",
      ],
      [
        'each live run gets an independent lock',
        "format('publish-bleedingdev-{0}', github.run_id)",
      ],
      [
        'dry runs share each other lock',
        "inputs.dry_run == true && 'publish-bleedingdev-dry-run' || 'publish-bleedingdev'",
      ],
    ]).map(
      /** @returns {FieldCase} */ ([label, expression]) => [
        label,
        setField('group', githubExpression(expression)),
      ],
    ),
    ['dry runs share the live lock', setField('group', 'publish-bleedingdev')],
  ];
  for (const [label, mutate, root] of mutations) {
    assertPublishMutationRejected(
      label,
      candidate =>
        mutate(root === true ? candidate : fields(candidate.concurrency)),
      /concurrency|lock|cancel/iu,
    );
  }
});

test('reused integration evidence is accepted only through the one verified clause', () => {
  const clause =
    "needs.select-integration-evidence.result == 'success' && ((needs.integration.result == 'success' && needs.select-integration-evidence.outputs.decision == 'run') || (needs.integration.result == 'skipped' && needs.select-integration-evidence.outputs.decision == 'reuse'))";
  const workflow = readPublishWorkflow();
  for (const jobId of ['qualify-source', 'publish-sidecars', 'publish'])
    assert.equal(
      text(present(workflow.jobs[jobId]).if).split(clause).length,
      2,
      jobId,
    );
  for (const jobId of ['qualify-source', 'publish-sidecars', 'publish']) {
    assertJobMutationRejected(
      jobId,
      'reuse without a decision',
      replaceGuard(
        " && needs.select-integration-evidence.outputs.decision == 'reuse'",
        '',
      ),
      /integration evidence clause|reuse decision|failure, cancellation/u,
    );
    assertJobMutationRejected(
      jobId,
      'an extra skipped-integration path',
      replaceGuard(
        clause,
        `(${clause} || needs.integration.result == 'skipped')`,
      ),
      /integration evidence clause|reuse decision|failure, cancellation/u,
    );
  }
  assertJobMutationRejected(
    'integration',
    'runs regardless of the decision',
    replaceGuard(
      " && needs.select-integration-evidence.outputs.decision == 'run'",
      '',
    ),
    /integration must run exactly when/u,
  );
  assertJobMutationRejected(
    'select-integration-evidence',
    'a dispatcher-chosen run',
    job => {
      fields(present(stepsOf(job).at(-1)).env)['CANDIDATE'] =
        githubExpression('inputs.version');
    },
    /no dispatch input/u,
  );
  assertJobMutationRejected(
    'select-integration-evidence',
    'a different selector command',
    job => {
      present(stepsOf(job).at(-1)).run =
        'node scripts/ultramodern-publish/integration-evidence.mjs select --run 1';
    },
    /fixed integration-evidence.mjs select command/u,
  );
  assertJobMutationRejected(
    'select-integration-evidence',
    'job-level permissions',
    setField('permissions', {
      actions: 'read',
      contents: 'read',
      'pull-requests': 'write',
    }),
    /read-only permissions|must not grant/u,
  );
});

test('release validator rejects unsafe qualification splits and receipt shortcuts', () => {
  const workflowPath = '.github/workflows/publish-bleedingdev.yml';
  const content = fs.readFileSync(
    new URL(`../../../${workflowPath}`, import.meta.url),
    'utf8',
  );
  /** @param {string} source */
  const errors = source => validateWorkflowContent(workflowPath, source);
  const joinStart = content.indexOf('  qualify-source:\n');
  const joinEnd = content.indexOf('  prepare-release:\n', joinStart);
  const join = content.slice(joinStart, joinEnd);
  /**
   * @param {string} replacement
   */
  const mutateJoin = replacement =>
    content.slice(0, joinStart) + replacement + content.slice(joinEnd);
  assert.ok(joinStart > 0 && joinEnd > joinStart);
  for (const need of [
    'integration',
    'qualify-source-compute',
    'select-integration-evidence',
  ]) {
    assert.ok(
      errors(mutateJoin(join.replace(`      - ${need}\n`, ''))).some(error =>
        error.includes('must join integration'),
      ),
      need,
    );
  }
  const conditionStart = join.indexOf('    if: >-\n');
  const conditionEnd = join.indexOf('    steps:\n', conditionStart);
  const unsafeCondition = mutateJoin(
    join.slice(0, conditionStart) +
      '    if: always()\n' +
      join.slice(conditionEnd),
  );
  assert.ok(
    errors(unsafeCondition).some(error =>
      error.includes('failure, cancellation or any other skip'),
    ),
  );
  const movedCreate = content.replace(
    '  qualify-source-compute:\n',
    '  qualify-source-compute:\n    # No receipt authority in this job.\n',
  );
  const movedReceipt = movedCreate.replace(
    '      - name: Qualify the release publication tooling\n',
    `      - name: Unsafe early receipt
        if: inputs.recovery_run_id == ''
        run: node scripts/ultramodern-publish/source-qualification.mjs create
      - name: Qualify the release publication tooling
`,
  );
  assert.ok(
    errors(movedReceipt).some(error =>
      error.includes('receipts must be created and uploaded only'),
    ),
  );
  const receiptStep =
    "      - name: Record the qualified source commit\n        if: inputs.recovery_run_id == ''\n";
  assert.ok(content.includes(receiptStep));
  assert.ok(
    errors(
      content.replace(
        receiptStep,
        '      - name: Record the qualified source commit\n        if: always()\n',
      ),
    ).some(error =>
      error.includes('receipts must be created and uploaded only'),
    ),
  );
  for (const jobId of ['validate-release', 'publish', 'publish-sidecars']) {
    const begin = content.indexOf(`  ${jobId}:\n`);
    const next = content.slice(begin + 3).search(/\n {2}[\w-]+:\n/u);
    const end = next === -1 ? -1 : begin + 3 + next;
    const section = content.slice(begin, end === -1 ? undefined : end);
    assert.ok(section.includes('      - qualify-source\n'), jobId);
    const mutated = content.replace(
      section,
      section.replace('      - qualify-source\n', ''),
    );
    assert.ok(
      errors(mutated).some(error =>
        error.includes(`job ${jobId} must need qualify-source`),
      ),
      jobId,
    );
  }
});

test('integration gates pull requests with one job per suite', () => {
  const workflowPath = '.github/workflows/integration-test.yml';
  const content = fs.readFileSync(
    new URL(`../../../${workflowPath}`, import.meta.url),
    'utf8',
  );
  /**
   * @param {string} source
   */
  const gateErrors = source =>
    validateWorkflowContent(workflowPath, source).filter(
      error =>
        error.includes('must trigger on') ||
        error.includes('must not filter paths') ||
        error.includes('one suite per job') ||
        error.includes('has no step gated') ||
        error.includes('must schedule shards'),
    );
  assert.deepEqual(gateErrors(content), []);
  for (const trigger of ['pull_request', 'merge_group', 'workflow_call']) {
    const line = new RegExp(`^  ${trigger}:.*\n(?:    .*\n)*`, 'mu');
    assert.match(content, line, trigger);
    assert.deepEqual(gateErrors(content.replace(line, '')), [
      `${workflowPath} must trigger on ${trigger}: integration gates pull requests, the merge queue and the release`,
    ]);
  }
  const filteredPush = parseWorkflow(content);
  fields(fields(filteredPush.on)['push'])['paths-ignore'] = ['docs/**'];
  assert.deepEqual(gateErrors(yaml.dump(filteredPush)), [
    `${workflowPath} on.push must not filter paths: a required check has to report on every change`,
  ]);
  // A second suite chained in the same job runs only if the first passed.
  // Each mutation also leaves the rstest-adapter suite without its step.
  const adapterGate = "        if: matrix.suite == 'rstest-adapter'\n";
  assert.ok(content.includes(adapterGate));
  for (const mutated of [
    '',
    "        if: matrix.suite == 'framework'\n",
    "        if: matrix.suite == 'e2e'\n",
  ]) {
    const errors = gateErrors(content.replace(adapterGate, mutated));
    assert.equal(errors.length, 2, mutated);
    assert.ok(
      present(errors[0]).includes('step Test - Adapter Rstest must run one'),
    );
    assert.ok(
      present(errors[1]).includes('matrix suite rstest-adapter has no step'),
    );
  }
  // A suite whose step was deleted would be a green job that tests nothing.
  const utilsStart = content.indexOf(
    '      - name: Test - Published package surfaces',
  );
  const utilsCommand = '        run: pnpm run test:utils\n';
  const utilsStep = content.slice(
    utilsStart,
    content.indexOf(utilsCommand, utilsStart) + utilsCommand.length,
  );
  assert.match(utilsStep, /run: pnpm run test:utils\n$/u);
  assert.deepEqual(gateErrors(content.replace(utilsStep, '')), [
    `${workflowPath} job integration matrix suite utils has no step gated by if: matrix.suite == 'utils', so that job would pass without testing anything`,
  ]);
  // Removing any native shard must fail the completeness gate.
  const workflow = parseWorkflow(content);
  const matrix = integrationMatrix(workflow);
  matrix.include = matrix.include.filter(
    entry => !(entry['platform'] === 'Windows' && entry['shard'] === '2/6'),
  );
  const coverageErrors = validateWorkflowContent(
    workflowPath,
    yaml.dump(workflow),
  );
  assert.ok(
    coverageErrors.some(error =>
      error.includes('must schedule six core shards'),
    ),
    'Dropping a Windows shard must fail framework partition completeness.',
  );
  assert.ok(
    coverageErrors.some(error =>
      error.includes('must schedule exactly 19 jobs'),
    ),
    'Dropping a Windows shard must fail the complete integration job inventory.',
  );
});

/**
 * @param {Mutation} [mutate]
 */
const integrationPartitionErrors = mutate => {
  const workflowPath = '.github/workflows/integration-test.yml';
  const content = fs.readFileSync(
    new URL(`../../../${workflowPath}`, import.meta.url),
    'utf8',
  );
  const workflow = parseWorkflow(content);
  mutate?.(workflow);
  return validateWorkflowContent(workflowPath, yaml.dump(workflow)).filter(
    error =>
      error.includes('integration must schedule six core shards') ||
      error.includes('integration must schedule exactly 19 jobs') ||
      error.includes('integration must select each framework partition') ||
      error.includes(
        'integration concurrency must cancel only direct pull requests',
      ),
  );
};

test('integration include-only matrix runs every core, generator and side suite exactly once', () => {
  assert.deepEqual(integrationPartitionErrors(), []);
  const workflowPath = '.github/workflows/integration-test.yml';
  const workflow = parseWorkflow(
    fs.readFileSync(
      new URL(`../../../${workflowPath}`, import.meta.url),
      'utf8',
    ),
  );
  const matrix = integrationMatrix(workflow);
  assert.deepEqual(Object.keys(matrix), ['include']);
  /** @param {Fields} entry */
  const identity = entry =>
    JSON.stringify([
      entry['platform'],
      entry['suite'],
      entry['runner'],
      entry['framework_suite'] ?? null,
      Boolean(entry['shard']) ?? null,
    ]);
  const expected = [];
  for (const [platform, runner] of /** @satisfies {[string,string][]} */ ([
    [
      'Linux',
      githubExpression("vars.DEPOT_LINUX_RUNNER || 'depot-ubuntu-24.04-8'"),
    ],
    ['Windows', 'depot-windows-2025-16'],
  ])) {
    for (let shard = 1; shard <= 6; shard++) {
      expected.push({
        platform,
        runner,
        suite: 'framework',
        framework_suite: 'core',
        shard: `${shard}/6`,
      });
    }
    for (const fixture of ['workspace', 'bff']) {
      expected.push({
        platform,
        runner,
        suite: `framework-generator-${fixture}`,
        framework_suite: `generator-${fixture}`,
      });
    }
    expected.push({ platform, runner, suite: 'rstest-adapter' });
  }
  expected.push({
    platform: 'Linux',
    runner: githubExpression(
      "vars.DEPOT_LINUX_RUNNER || 'depot-ubuntu-24.04-8'",
    ),
    suite: 'utils',
  });
  assert.equal(matrix.include.length, 19);
  assert.deepEqual(
    matrix.include.map(identity).sort(),
    expected.map(identity).sort(),
  );
  assert.deepEqual(
    matrix.include
      .slice(0, 6)
      .map(entry => [entry['platform'], entry['shard']]),
    ['4/6', '3/6', '2/6', '1/6', '6/6', '5/6'].map(shard => ['Windows', shard]),
  );

  /** @param {(matrix: Matrix) => void} mutate */
  const matrixErrors = mutate =>
    integrationPartitionErrors(workflow =>
      mutate(integrationMatrix(workflow)),
    ).filter(
      error =>
        error.includes('must schedule six core shards') ||
        error.includes('must schedule exactly 19 jobs'),
    );
  for (const [index, entry] of matrix.include.entries()) {
    const label = `${entry['platform']} ${entry['suite']} ${Boolean(entry['shard']) ?? ''}`;
    assert.ok(
      matrixErrors(matrix => {
        matrix.include.splice(index, 1);
      }).length > 0,
      `${label} missing`,
    );
    assert.ok(
      matrixErrors(matrix => {
        matrix.include.push({ ...matrix.include[index] });
      }).length > 0,
      `${label} duplicate`,
    );
    for (const [field, value] of /** @satisfies {[string,string][]} */ ([
      [
        'runner',
        entry['platform'] === 'Linux'
          ? 'depot-windows-2025-16'
          : githubExpression(
              "vars.DEPOT_LINUX_RUNNER || 'depot-ubuntu-24.04-8'",
            ),
      ],
      ['platform', 'macOS'],
      ['framework_suite', 'full'],
      ['shard', Boolean(entry['shard']) ? '1/5' : '1/1'],
    ])) {
      assert.ok(
        matrixErrors(matrix => {
          present(matrix.include[index])[field] = value;
        }).length > 0,
        `${label} invalid ${field}`,
      );
    }
  }
  for (const extra of [
    {
      platform: 'Linux',
      runner: githubExpression(
        "vars.DEPOT_LINUX_RUNNER || 'depot-ubuntu-24.04-8'",
      ),
      suite: 'unrecognized',
    },
    {
      platform: 'Windows',
      runner: 'depot-windows-2025-16',
      suite: 'utils',
    },
    {
      platform: 'Linux',
      runner: githubExpression(
        "vars.DEPOT_LINUX_RUNNER || 'depot-ubuntu-24.04-8'",
      ),
      suite: 'framework',
      framework_suite: 'core',
      shard: '7/6',
    },
  ]) {
    assert.ok(
      matrixErrors(matrix => matrix.include.push(extra)).length > 0,
      `extra ${identity(extra)}`,
    );
  }
});

test('integration cancels earlier direct PR commits without cancelling callers or trusted runs', () => {
  const workflow = parseWorkflow(
    fs.readFileSync(
      new URL(
        '../../../.github/workflows/integration-test.yml',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  assert.equal(typeof fields(workflow.concurrency)['group'], 'string');
  assert.equal(
    typeof fields(workflow.concurrency)['cancel-in-progress'],
    'string',
  );
  const group = text(fields(workflow.concurrency)['group']).replace(
    /^\s*\$\{\{\s*|\s*\}\}\s*$/gu,
    '',
  );
  const github = {
    repository: 'BleedingDev/ultramodern.js',
    repository_id: '123',
    workflow: 'Integration Test',
    event_name: 'pull_request',
    ref: 'refs/pull/17/merge',
    workflow_ref:
      'BleedingDev/ultramodern.js/.github/workflows/integration-test.yml@refs/pull/17/merge',
    head_ref: 'speed-ci',
    sha: 'first-commit',
    run_id: '100',
    run_attempt: '1',
    event: {
      pull_request: {
        number: 17,
        head: { ref: 'speed-ci', repo: { full_name: 'first/ultramodern.js' } },
      },
    },
  };
  /**
   * @param {Fields} context
   * @param {string} expectedGroup
   * @param {boolean} cancel
   * @param {string} label
   */
  const assertConcurrency = (context, expectedGroup, cancel, label) => {
    const probe = {
      jobs: {
        cancel: { if: fields(workflow.concurrency)['cancel-in-progress'] },
        group: { if: githubExpression(`${group} == '${expectedGroup}'`) },
      },
    };
    assert.equal(
      evaluateJobSchedule({ workflow: probe, jobId: 'cancel', context }),
      cancel,
      `${label} cancellation`,
    );
    assert.equal(
      evaluateJobSchedule({ workflow: probe, jobId: 'group', context }),
      true,
      `${label} group`,
    );
  };
  assertConcurrency(
    { github },
    'integration-test-123-pr-17',
    true,
    'direct PR',
  );
  assertConcurrency(
    {
      github: {
        ...github,
        sha: 'second-commit',
        run_id: '101',
        run_attempt: '2',
      },
    },
    'integration-test-123-pr-17',
    true,
    'another commit on the same PR',
  );
  assertConcurrency(
    {
      github: {
        ...github,
        ref: 'refs/pull/18/merge',
        workflow_ref:
          'BleedingDev/ultramodern.js/.github/workflows/integration-test.yml@refs/pull/18/merge',
        event: {
          pull_request: {
            number: 18,
            head: {
              ref: 'speed-ci',
              repo: { full_name: 'second/ultramodern.js' },
            },
          },
        },
      },
    },
    'integration-test-123-pr-18',
    true,
    'different fork PR with the same branch name',
  );
  for (const eventName of ['workflow_dispatch', 'merge_group', 'push']) {
    for (const [runId, attempt] of /** @satisfies {[string,string][]} */ ([
      ['100', '1'],
      ['101', '1'],
      ['100', '2'],
    ])) {
      assertConcurrency(
        {
          github: {
            ...github,
            event_name: eventName,
            event: {},
            ref: 'refs/heads/main-ultramodern',
            workflow_ref:
              'BleedingDev/ultramodern.js/.github/workflows/integration-test.yml@refs/heads/main-ultramodern',
            run_id: runId,
            run_attempt: attempt,
          },
        },
        `integration-test-123-run-${runId}-attempt-${attempt}`,
        false,
        `${eventName} run ${runId} attempt ${attempt}`,
      );
    }
  }
  assertConcurrency(
    {
      github: {
        ...github,
        workflow_ref:
          'BleedingDev/ultramodern.js/.github/workflows/publish-bleedingdev.yml@refs/pull/17/merge',
      },
    },
    'integration-test-123-run-100-attempt-1',
    false,
    'PR-triggered release caller with the same workflow display name',
  );
});

test('integration validator rejects unsafe cancellation and shared trusted-run groups', () => {
  /**
   * @param {Mutation} [mutate]
   */
  const concurrencyErrors = mutate =>
    integrationPartitionErrors(mutate).filter(error =>
      error.includes(
        'integration concurrency must cancel only direct pull requests',
      ),
    );
  assert.deepEqual(concurrencyErrors(), []);
  for (const [label, mutate] of /** @satisfies {[string,Mutation][]} */ ([
    ['missing policy', workflow => delete workflow.concurrency],
    [
      'unconditional cancellation',
      workflow => {
        fields(workflow.concurrency)['cancel-in-progress'] = true;
      },
    ],
    [
      'PR event without caller guard',
      workflow => {
        fields(workflow.concurrency)['cancel-in-progress'] = githubExpression(
          "github.event_name == 'pull_request'",
        );
      },
    ],
    [
      'shared fork branch names',
      workflow => {
        fields(workflow.concurrency)['group'] = githubExpression(
          "format('integration-test-{0}-{1}', github.repository_id, github.head_ref)",
        );
      },
    ],
    [
      'trusted reruns share a group',
      workflow => {
        fields(workflow.concurrency)['group'] = text(
          fields(workflow.concurrency)['group'],
        ).replace(
          "format('run-{0}-attempt-{1}', github.run_id, github.run_attempt)",
          "format('run-{0}', github.run_id)",
        );
      },
    ],
  ])) {
    assert.ok(concurrencyErrors(mutate).length > 0, label);
  }
});

test('integration generator commands cannot override their partition or shard a fixture', () => {
  /**
   * @param {Mutation} [mutate]
   */
  const commandErrors = mutate =>
    integrationPartitionErrors(mutate).filter(error =>
      error.includes('must select each framework partition'),
    );
  assert.deepEqual(commandErrors(), []);
  assert.equal(
    commandErrors(workflow => {
      delete fields(present(workflow.jobs['integration']).env)[
        'MODERN_TEST_FRAMEWORK_SUITE'
      ];
    }).length,
    1,
  );
  assert.equal(
    commandErrors(workflow => {
      present(workflow.jobs['integration'])['continue-on-error'] = true;
    }).length,
    1,
  );
  assert.equal(
    commandErrors(workflow => {
      present(
        stepsOf(present(workflow.jobs['integration'])).find(
          step => step.if === "matrix.suite == 'framework'",
        ),
      )['continue-on-error'] = true;
    }).length,
    1,
  );
  for (const suite of ['generator-workspace', 'generator-bff']) {
    /**
     * @param {(step: Step) => void} mutate
     * @returns {Mutation}
     */
    const mutateStep = mutate => workflow => {
      const step = stepsOf(present(workflow.jobs['integration'])).find(
        step => step.if === `matrix.suite == 'framework-${suite}'`,
      );
      assert.ok(step, suite);
      mutate(step);
    };
    for (const mutate of /** @satisfies {((step: Step) => void)[]} */ ([
      step => {
        step.env = { MODERN_TEST_FRAMEWORK_SUITE: 'full' };
      },
      step => {
        step.run += ' --shard 1/2';
      },
      step => {
        step.run += ' --shard=1/2';
      },
      step => {
        step.run = `MODERN_TEST_FRAMEWORK_SUITE=core ${step.run}`;
      },
      step => {
        step['continue-on-error'] = true;
      },
      step => {
        step['continue-on-error'] = githubExpression('true');
      },
    ])) {
      assert.equal(commandErrors(mutateStep(mutate)).length, 1, suite);
    }
  }
});

test('release gates reject node:test filter flags', () => {
  const workflowPath = '.github/workflows/publish-bleedingdev.yml';
  const content = fs.readFileSync(
    new URL(`../../../${workflowPath}`, import.meta.url),
    'utf8',
  );
  const gate = 'mise exec -- pnpm run test:scripts:after-build';
  assert.ok(content.includes(gate));
  /**
   * @param {string} source
   */
  const filterErrors = source =>
    validateWorkflowContent(workflowPath, source).filter(error =>
      error.includes('must not filter node:test cases'),
    );

  assert.deepEqual(filterErrors(content), []);
  for (const filtered of [
    `NODE_OPTIONS='--test-skip-pattern=^flaky$' \\\n            ${gate}`,
    `${gate} -- --test-name-pattern=happy`,
    `${gate} -- --test-only`,
    `${gate} -- --test-shard=1/2`,
  ]) {
    assert.equal(
      filterErrors(content.replace(gate, () => filtered)).length,
      1,
      filtered,
    );
  }
  assert.deepEqual(
    filterErrors(content.replace(gate, `${gate} # --test-skip-pattern`)),
    [],
  );

  const envFiltered = compliantWorkflow.replace(
    '        run: echo ok',
    "        env:\n          NODE_OPTIONS: '--test-skip-pattern=slow'\n        run: node --test",
  );
  assert.equal(
    validateWorkflowContent(workflowPath, envFiltered, {
      sensitive: true,
    }).filter(error => error.includes('must not filter node:test cases'))
      .length,
    1,
  );
});

test('a later fixed test file cannot load an eager dependency before install', () => {
  const first = 'scripts/ci/__tests__/required-build-cache.test.mjs';
  const later = 'scripts/security/__tests__/github-job-condition.test.mjs';
  const command = 'node --test ' + first;
  /** @param {string} run */
  const validate = run =>
    validateWorkflowContent(
      '.github/workflows/later-test.yml',
      compliantWorkflow.replace(
        'run: echo ok',
        () => 'run: |\n          ' + run,
      ),
    );
  assert.deepEqual(validate(command), []);
  const errors = validate(command + ' \\\n          ' + later);
  assert.equal(errors.length, 1);
  const error = present(errors[0]);
  assert.ok(error.includes('job example runs ' + later));
  assert.ok(error.includes('before any dependency install'));
  assert.ok(error.includes('statically loads js-yaml via '));
});

test('release jobs and steps reject continue-on-error', () => {
  const workflowPath = '.github/workflows/publish-bleedingdev.yml';
  const content = fs.readFileSync(
    new URL(`../../../${workflowPath}`, import.meta.url),
    'utf8',
  );
  /**
   * @param {string} source
   */
  const masked = source =>
    validateWorkflowContent(workflowPath, source).filter(error =>
      error.includes('must not set continue-on-error'),
    );
  const jobHeader = '    name: Start the published release acceptance\n';
  const stepHeader =
    '      - name: Dispatch the published release acceptance\n';
  assert.ok(content.includes(jobHeader));
  assert.ok(content.includes(stepHeader));

  assert.deepEqual(masked(content), []);
  assert.equal(
    masked(
      content.replace(jobHeader, `${jobHeader}    continue-on-error: true\n`),
    ).length,
    1,
  );
  assert.equal(
    masked(
      content.replace(
        stepHeader,
        `${stepHeader}        continue-on-error: true\n`,
      ),
    ).length,
    1,
  );
});

test('cache paths must be normalized', () => {
  /**
   * @param {string} cachePath
   */
  const cacheWorkflow = cachePath => `name: Cache
on:
  push:
permissions:
  contents: read
jobs:
  example:
    runs-on: ubuntu-latest
    steps:
      - name: Restore browsers
        uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: ${cachePath}
          key: browsers
`;
  /**
   * @param {string} cachePath
   */
  const flagged = cachePath =>
    validateWorkflowContent(
      '.github/workflows/cache.yml',
      cacheWorkflow(cachePath),
    ).filter(error => error.includes('contains a .. or . segment'));

  assert.deepEqual(flagged('/home/runner/ms-playwright'), []);
  assert.deepEqual(flagged(githubExpression('steps.b.outputs.cache_path')), []);
  assert.equal(
    flagged(`${githubExpression('github.workspace')}/../ms-playwright`).length,
    1,
  );
  assert.equal(flagged('/home/runner/./ms-playwright').length, 1);
  assert.equal(flagged('/home/runner/..').length, 1);
  for (const leading of ['../ms-playwright', './cache', '..', '.']) {
    assert.equal(flagged(leading).length, 1, leading);
  }
  assert.deepEqual(flagged('.cache/ms-playwright'), []);
  assert.deepEqual(flagged('~/.cache/ms-playwright'), []);
});

test('workflow and job env reject the runner context', () => {
  const envWorkflow = ({ workflowEnv = '', jobEnv = '' }) => `name: Env
on:
  push:
permissions:
  contents: read
${workflowEnv}jobs:
  example:
    runs-on: ubuntu-latest
${jobEnv}    steps:
      - name: Run
        run: echo ok
`;
  /** @param {{workflowEnv?: string, jobEnv?: string}} options */
  const flagged = options =>
    validateWorkflowContent(
      '.github/workflows/env.yml',
      envWorkflow(options),
    ).filter(error => error.includes('reads the runner context'));

  assert.deepEqual(
    flagged({
      jobEnv: `    env:\n      BROWSERS: ${githubExpression('github.workspace')}/ms-playwright\n`,
    }),
    [],
  );
  assert.equal(
    flagged({
      jobEnv: `    env:\n      BROWSERS: ${githubExpression('runner.temp')}/ms-playwright\n`,
    }).length,
    1,
  );
  assert.equal(
    flagged({
      workflowEnv: `env:\n  BROWSERS: ${githubExpression('runner.temp')}\n`,
    }).length,
    1,
  );
});

test('workflows reject runtime skip-CI gates', () => {
  /**
   * @param {string} source
   */
  const skipErrors = source =>
    validateWorkflowContent('.github/workflows/example.yml', source).filter(
      error => error.includes('must not gate jobs on a runtime skip-CI diff'),
    );
  assert.deepEqual(skipErrors(compliantWorkflow), []);
  for (const gated of [
    '        run: echo "RESULT=$(node ./scripts/skipCI.js)" >> "$GITHUB_OUTPUT"',
    `        if: ${githubExpression("steps.skip-ci.outputs.RESULT != 'true'")}\n        run: echo ok`,
    '        run: git diff origin/main... --name-only',
    `        id: docs-only\n        run: echo "skip=$(git diff HEAD^ --name-only | grep -qv '^docs/' || echo true)" >> "$GITHUB_OUTPUT"\n      - name: Test\n        if: ${githubExpression("steps.docs-only.outputs.skip != 'true'")}\n        run: echo ok`,
    `        id: docs-only\n        run: git diff HEAD^ --name-only > changed.txt\n      - name: Test\n        if: ${githubExpression("steps['docs-only'].outputs.skip != 'true'")}\n        run: echo ok`,
    `        id: docs-only\n        run: git diff HEAD^ --name-only > changed.txt\n      - name: Test\n        if: ${githubExpression("steps['docs-only']['outputs'].skip != 'true'")}\n        run: echo ok`,
    `        id: filter\n        uses: dorny/paths-filter@de90cc6fb38fc0963ad72b210f1f284cd68cea36\n      - name: Test\n        if: ${githubExpression("steps.filter.outputs.src == 'true'")}\n        run: echo ok`,
  ]) {
    assert.equal(
      skipErrors(compliantWorkflow.replace('        run: echo ok', gated))
        .length,
      1,
      gated,
    );
  }
  assert.deepEqual(
    skipErrors(
      compliantWorkflow.replace(
        '        run: echo ok',
        '        run: git diff origin/main-ultramodern... --name-only',
      ),
    ),
    [],
  );
  assert.deepEqual(
    skipErrors(
      compliantWorkflow.replace(
        '        run: echo ok',
        `        id: inspect\n        run: git diff --name-only HEAD^\n      - name: Report\n        if: ${githubExpression("failure() && steps.inspect.outcome == 'failure'")}\n        run: echo ok`,
      ),
    ),
    [],
  );
});

test('trigger path filters must run an edit of the workflow itself', () => {
  /**
   * @param {string} source
   */
  const pathErrors = source =>
    validateWorkflowContent('.github/workflows/example.yml', source).filter(
      error =>
        error.includes('a workflow edit has to run the checks it changes'),
    );
  /**
   * @param {string} filter
   */
  const withFilter = filter =>
    compliantWorkflow.replace('  push:\n', `  push:\n${filter}`);
  for (const filter of [
    "    paths-ignore:\n      - 'docs/**'\n      - '**/*.md'\n      - '.changeset/**'\n",
    "    paths:\n      - 'packages/**'\n      - '.github/workflows/example.yml'\n",
    "    paths:\n      - '.github/**'\n",
    "    paths:\n      - '**'\n",
    "    paths:\n      - '*/workflows/*.yml'\n",
    "    paths:\n      - '!.github/**'\n      - '.github/workflows/example.yml'\n",
  ]) {
    assert.deepEqual(pathErrors(withFilter(filter)), [], filter);
  }
  for (const filter of [
    "    paths-ignore:\n      - '.github/**'\n",
    "    paths-ignore:\n      - '**/.github/**'\n",
    "    paths-ignore:\n      - '**/*.yml'\n",
    "    paths-ignore:\n      - '[.]github/**'\n",
    "    paths-ignore:\n      - '.githu?b/**'\n",
    "    paths:\n      - 'packages/**'\n",
    "    paths:\n      - '.github/**'\n      - '!.github/**'\n",
  ]) {
    assert.equal(pathErrors(withFilter(filter)).length, 1, filter);
  }
  assert.deepEqual(
    validateWorkflowContent(
      '.github/workflows/build+test.yml',
      withFilter("    paths:\n      - '.github/workflows/build\\+test.yml'\n"),
    ).filter(error =>
      error.includes('a workflow edit has to run the checks it changes'),
    ),
    [],
  );
});

test('only start-release-acceptance holds actions: write, and it only dispatches the published acceptance', () => {
  /** @param {string} relativePath */
  const read = relativePath =>
    fs.readFileSync(
      new URL(`../../../${relativePath}`, import.meta.url),
      'utf8',
    );
  const acceptancePath = '.github/workflows/accept-bleedingdev-release.yml';
  for (const [
    label,
    mutate,
    pattern,
  ] of /** @satisfies {[string,Mutation,RegExp][]} */ ([
    [
      'another release job holds actions: write',
      workflow => {
        present(workflow.jobs['validate-release']).permissions = {
          actions: 'write',
        };
      },
      /validate-release must not grant actions: write/u,
    ],
    [
      'the handoff gains contents',
      workflow => {
        fields(present(workflow.jobs['start-release-acceptance']).permissions)[
          'contents'
        ] = 'read';
      },
      /exactly actions: write and nothing else/u,
    ],
    [
      'the handoff dispatches another workflow',
      workflow => {
        const step = stepsOf(
          present(workflow.jobs['start-release-acceptance']),
        )[0];
        assert.ok(step);
        step.run = text(step.run).replace(
          'accept-bleedingdev-release.yml',
          'publish-bleedingdev.yml',
        );
      },
      /must check out nothing and run only/u,
    ],
    [
      'the handoff loses --repo',
      workflow => {
        const step = stepsOf(
          present(workflow.jobs['start-release-acceptance']),
        )[0];
        assert.ok(step);
        step.run = text(step.run).replace(' --repo "$GITHUB_REPOSITORY"', '');
      },
      /must check out nothing and run only/u,
    ],
    [
      'the handoff runs for a dry run',
      workflow => {
        replaceGuard('inputs.dry_run == false')(
          present(workflow.jobs['start-release-acceptance']),
        );
      },
      /start-release-acceptance must start exactly when/u,
    ],
  ]))
    assertPublishMutationRejected(label, mutate, pattern);

  const otherPath = '.github/workflows/lint-Linux.yml';
  const other = parseWorkflow(read(otherPath));
  const [jobId] = Object.keys(other.jobs);
  present(other.jobs[present(jobId)]).permissions = {
    actions: 'write',
    contents: 'read',
  };
  assert.ok(
    validateWorkflowContent(otherPath, yaml.dump(other)).some(error =>
      error.includes(`job ${jobId} must not grant actions: write`),
    ),
  );

  const acceptance = () => parseWorkflow(read(acceptancePath));
  assert.deepEqual(
    validateWorkflowContent(acceptancePath, yaml.dump(acceptance())),
    [],
  );
  for (const [
    label,
    mutate,
    pattern,
  ] of /** @satisfies {[string,Mutation,RegExp][]} */ ([
    [
      'joins the live-publication lock',
      workflow => {
        fields(workflow.concurrency)['group'] = 'publish-bleedingdev';
      },
      /own concurrency group/u,
    ],
    [
      'drops the actor guard',
      workflow => {
        present(workflow.jobs['verify-publication']).if = text(
          present(workflow.jobs['verify-publication']).if,
        ).replace(
          "(github.actor == 'BleedingDev' || github.actor == 'github-actions[bot]') &&",
          '',
        );
      },
      /verify-publication must run only/u,
    ],
    [
      'records the release before the outcome',
      workflow => {
        present(workflow.jobs['release-record']).needs = ['verify-publication'];
      },
      /release-record must need verify-publication, record-outcome/u,
    ],
    [
      'writes contents outside the release record',
      workflow => {
        present(workflow.jobs['record-outcome']).permissions = {
          contents: 'write',
        };
      },
      /record-outcome must not grant contents: write/u,
    ],
    [
      'skips the registry cohort',
      workflow => {
        present(workflow.jobs['verify-publication']).steps = stepsOf(
          present(workflow.jobs['verify-publication']),
        ).filter(step => step.run?.includes('verify-registry') !== true);
      },
      /verify the registry cohort exactly once/u,
    ],
  ])) {
    const workflow = acceptance();
    mutate(workflow);
    const errors = validateWorkflowContent(acceptancePath, yaml.dump(workflow));
    assert.ok(
      errors.some(error => pattern.test(error)),
      `${label}: ${errors.join('\n') || 'mutation was accepted'}`,
    );
  }
});
