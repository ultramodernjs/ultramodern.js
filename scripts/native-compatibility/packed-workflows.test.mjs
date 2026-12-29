import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as yaml from 'js-yaml';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
  assert.ok(isMapping(value));
  return value;
}

/** @param {unknown} value */
function text(value) {
  assert.ok(typeof value === 'string');
  return value;
}

/** @param {unknown} job */
function steps(job) {
  const list = mapping(job)['steps'];
  assert.ok(Array.isArray(list));
  return list.map(mapping);
}

/** @param {string} name */
function readWorkflow(name) {
  const workflow = mapping(
    yaml.load(
      fs.readFileSync(
        new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
        'utf8',
      ),
    ),
  );
  return {
    jobs: mapping(workflow['jobs']),
    permissions: workflow['permissions'],
  };
}
const workflow = readWorkflow('native-compatibility');
const required = ['native-framework-contracts', 'pack-candidate'];

test('required native compatibility rejects every unsuccessful or missing consumer lane', () => {
  const aggregate = mapping(workflow.jobs['native-compatibility']);
  const needs = aggregate['needs'];
  assert.ok(Array.isArray(needs));
  const first = mapping(steps(aggregate)[0]);
  assert.equal(aggregate['name'], 'native-compatibility');
  assert.equal(aggregate['if'], 'always()');
  for (const name of required) assert.ok(needs.includes(name));
  /** @param {Record<string,{result:string}>} results */
  const run = results =>
    spawnSync('bash', ['-c', text(first['run'])], {
      env: { ...process.env, RESULTS: JSON.stringify(results) },
      encoding: 'utf8',
    });
  const success = Object.fromEntries(
    required.map(name => [name, { result: 'success' }]),
  );
  assert.equal(run(success).status, 0);
  for (const name of required) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(
        run({ ...success, [name]: { result } }).status,
        1,
        `${name}: ${result}`,
      );
    }
    const missing = { ...success };
    delete missing[name];
    assert.equal(run(missing).status, 1, `${name}: missing`);
  }
});

test('recovery cannot skip or ignore publication tooling failures', () => {
  const { jobs } = readWorkflow('publish-bleedingdev');
  const tooling = steps(jobs['qualify-source-compute']).find(
    step =>
      typeof step['run'] === 'string' &&
      /^\s*(?:mise exec -- )?pnpm (?:run )?test:publish-tooling\s*$/mu.test(
        step['run'],
      ),
  );
  assert.ok(tooling, 'the release must qualify its own publication tools');
  assert.equal(tooling['if'], undefined);
  const ignored = tooling['continue-on-error'];
  assert.ok(ignored === undefined || ignored === false);
});

test('ERP and Tractor qualify the same release bundle before publication', () => {
  const { jobs } = readWorkflow('publish-bleedingdev');
  const acceptance = mapping(mapping(jobs['accept-release'])['with']);
  const rehearsal = mapping(mapping(jobs['rehearse-tractor'])['with']);
  const needs = mapping(jobs['publish'])['needs'];
  assert.ok(Array.isArray(needs));
  const identity = [
    '${{',
    'needs.prepare-release.outputs.producer_artifact_identity',
    '}}',
  ].join(' ');
  assert.equal(acceptance['producer_artifact_identity'], identity);
  assert.equal(acceptance['required_renderer_features'], true);
  assert.equal(
    rehearsal['release_bundle_artifact'],
    `bleedingdev-release-bundle-${identity}`,
  );
  for (const gate of ['accept-release', 'rehearse-tractor'])
    assert.ok(needs.includes(gate));
});

test('retained Tractor adoption is owner-only and leaves reusable acceptance read-only', () => {
  const tractor = readWorkflow('ultramodern-tractor-downstream');
  const job = mapping(tractor.jobs['tractor-downstream']);
  const github = {
    event_name: 'workflow_dispatch',
    repository: 'ultramodernjs/ultramodern.js',
    actor: 'BleedingDev',
    triggering_actor: 'BleedingDev',
    ref: 'refs/heads/main-ultramodern',
  };
  /** @param {Partial<typeof github>} overrides */
  const allowed = (overrides, artifact = '') =>
    runInNewContext(text(job['if']), {
      github: { ...github, ...overrides },
      inputs: { release_bundle_artifact: artifact },
    });
  assert.equal(allowed({}), true);
  for (const overrides of [
    { actor: 'other' },
    { triggering_actor: 'other' },
    { ref: 'refs/heads/other' },
    { repository: 'other/repository' },
  ])
    assert.equal(allowed(overrides), false);
  assert.equal(allowed({ event_name: 'pull_request', actor: 'other' }), true);
  assert.equal(allowed({ actor: 'other' }, 'same-run-bundle'), true);
  assert.deepEqual(tractor.permissions, { actions: 'read', contents: 'read' });
  assert.equal(job['environment'], undefined);
  assert.equal(job['permissions'], undefined);
  for (const name of [
    'Retain the accepted Tractor source commit',
    'Upload the accepted Tractor source',
  ]) {
    const step = steps(job).find(step => step['name'] === name);
    assert.ok(step);
    /** @param {boolean} success @param {string} event @param {string} artifact */
    const retained = (success, event, artifact) =>
      runInNewContext(text(step['if']), {
        success: () => success,
        github: { ...github, event_name: event },
        inputs: { release_bundle_artifact: artifact },
      });
    assert.equal(retained(true, 'workflow_dispatch', ''), true);
    assert.equal(retained(false, 'workflow_dispatch', ''), false);
    assert.equal(retained(true, 'pull_request', ''), false);
    assert.equal(retained(true, 'workflow_dispatch', 'same-run-bundle'), false);
  }
});

test('retained Tractor adoption requires an accepted live publication and exact release inputs', () => {
  const job = readWorkflow('ultramodern-tractor-downstream').jobs[
    'tractor-downstream'
  ];
  const validate = steps(job).find(
    step =>
      step['name'] === 'Validate retained adoption inputs and publication run',
  );
  assert.ok(validate);
  const validationScript = text(validate['run']);
  const source = 'a'.repeat(40);
  const run = {
    conclusion: 'success',
    head_sha: source,
    head_branch: 'main-ultramodern',
    event: 'workflow_dispatch',
    path: '.github/workflows/publish-bleedingdev.yml',
    run_attempt: 2,
  };
  const jobs = {
    jobs: [
      { name: 'Publish accepted @bleedingdev tarballs', conclusion: 'success' },
    ],
  };
  // A green publish run proves only that npm accepted the tarballs.
  const acceptance = {
    workflow_runs: [
      {
        display_title: 'Accept published release from run 123',
        conclusion: 'success',
        head_branch: 'main-ultramodern',
        event: 'workflow_dispatch',
      },
    ],
  };
  const comparison = {
    status: 'identical',
    merge_base_commit: { sha: source },
  };
  const publishedJob = jobs.jobs[0];
  const acceptedRun = acceptance.workflow_runs[0];
  assert.ok(publishedJob);
  assert.ok(acceptedRun);
  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @param {Partial<typeof run>} [runOverrides]
   * @param {typeof jobs} [jobData]
   * @param {typeof acceptance} [acceptanceData]
   * @param {Partial<typeof comparison>} [comparisonData]
   */
  const execute = (
    env = {},
    runOverrides = {},
    jobData = jobs,
    acceptanceData = acceptance,
    comparisonData = comparison,
  ) =>
    spawnSync(
      'bash',
      [
        '-e',
        '-c',
        `gh() { if [ "\${GH_FAIL:-0}" = 1 ]; then return 1; fi; case "$2" in *"/compare/"*) printf '%s' "$COMPARISON_DATA";; *"/jobs?"*) printf '%s' "$JOB_DATA";; *"/accept-bleedingdev-release.yml/runs?"*) printf '%s' "$ACCEPTANCE_DATA";; *) printf '%s' "$RUN_DATA";; esac; }\n${validationScript}`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PRODUCER_RUN_ID: '123',
          PRODUCER_RUN_ATTEMPT: '2',
          EXPECTED_SOURCE: source,
          EXPECTED_VERSION: '3.11.3-ultramodern.2',
          GITHUB_REPOSITORY: 'ultramodernjs/ultramodern.js',
          RUN_DATA: JSON.stringify({ ...run, ...runOverrides }),
          JOB_DATA: JSON.stringify(jobData),
          ACCEPTANCE_DATA: JSON.stringify(acceptanceData),
          COMPARISON_DATA: JSON.stringify(comparisonData),
          ...env,
        },
      },
    );
  assert.equal(execute().status, 0);
  assert.equal(
    execute({}, { head_sha: 'b'.repeat(40) }, jobs, acceptance, {
      ...comparison,
      status: 'ahead',
    }).status,
    0,
    'recovery may publish the qualified source with newer descendant tooling',
  );
  for (const invalid of [
    { status: 'diverged', merge_base_commit: { sha: 'c'.repeat(40) } },
    { status: 'behind', merge_base_commit: { sha: 'b'.repeat(40) } },
    { status: 'ahead', merge_base_commit: { sha: 'c'.repeat(40) } },
    { status: 'identical' },
  ])
    assert.notEqual(
      execute({}, { head_sha: 'b'.repeat(40) }, jobs, acceptance, invalid)
        .status,
      0,
      JSON.stringify(invalid),
    );
  for (const patch of [
    { conclusion: 'failure' },
    { display_title: 'Accept published release from run 1234' },
    { head_branch: 'other' },
  ])
    assert.notEqual(
      execute({}, {}, jobs, {
        workflow_runs: [{ ...acceptedRun, ...patch }],
      }).status,
      0,
      JSON.stringify(patch),
    );
  assert.notEqual(execute({}, {}, jobs, { workflow_runs: [] }).status, 0);
  // A run that accepted the cohort in-run needs no separate acceptance.
  assert.equal(
    execute(
      {},
      {},
      {
        jobs: [
          ...jobs.jobs,
          {
            name: 'Accept the exact published registry cohort',
            conclusion: 'success',
          },
        ],
      },
      { workflow_runs: [] },
    ).status,
    0,
  );
  assert.notEqual(execute({ GH_FAIL: '1' }).status, 0);
  for (const env of [
    { PRODUCER_RUN_ID: 'invalid' },
    { PRODUCER_RUN_ATTEMPT: '0' },
    { EXPECTED_SOURCE: 'main' },
    { EXPECTED_VERSION: 'latest' },
  ])
    assert.notEqual(execute(env).status, 0, JSON.stringify(env));
  for (const overrides of [
    { conclusion: 'failure' },
    { head_sha: 'not-a-commit' },
    { event: 'pull_request' },
    { path: '.github/workflows/other.yml' },
    { head_branch: 'other' },
    { run_attempt: 1 },
  ])
    assert.notEqual(execute({}, overrides).status, 0);
  assert.notEqual(execute({}, {}, { jobs: [] }).status, 0);
  assert.notEqual(
    execute({}, {}, { jobs: [{ ...publishedJob, conclusion: 'skipped' }] })
      .status,
    0,
  );
});

test('Tractor rejects a retained bundle with a different source or version', t => {
  const job = readWorkflow('ultramodern-tractor-downstream').jobs[
    'tractor-downstream'
  ];
  const identity = steps(job).find(
    step => step['name'] === 'Verify retained adoption release identity',
  );
  const cwd = fs.mkdtempSync(
    path.join(
      process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(),
      'tractor-identity-',
    ),
  );
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const directory = path.join(cwd, '.modern/bleedingdev-publish');
  fs.mkdirSync(directory, { recursive: true });
  const commit = 'a'.repeat(40);
  const version = '3.11.3-ultramodern.2';
  fs.writeFileSync(
    path.join(directory, 'manifest.json'),
    JSON.stringify({ source: { commit }, release: { version } }),
  );
  assert.ok(identity);
  const script = text(identity['run']);
  /** @param {string} source @param {string} expected */
  const verify = (source, expected) =>
    spawnSync('bash', ['-e', '-c', script], {
      cwd,
      env: {
        ...process.env,
        EXPECTED_SOURCE: source,
        EXPECTED_VERSION: expected,
      },
    }).status;
  assert.equal(verify(commit, version), 0);
  assert.notEqual(verify('b'.repeat(40), version), 0);
  assert.notEqual(verify(commit, '3.11.3-ultramodern.3'), 0);
});

test('renderer evidence is required after execution, not when upstream failure skipped the feature step', () => {
  const job = readWorkflow('ultramodern-release-acceptance').jobs[
    'renderer-features'
  ];
  const execution = steps(job).find(
    step => step['name'] === 'Run exact-bundle installed renderer features',
  );
  const evidence = steps(job).find(
    step => step['name'] === 'Preserve renderer feature runtime evidence',
  );
  assert.ok(execution);
  assert.ok(evidence);
  const id = text(execution['id']);
  const options = mapping(evidence['with']);
  assert.equal(options['if-no-files-found'], 'error');
  assert.equal(options['include-hidden-files'], true);
  // GitHub treats hyphenated step ids as property names, not subtraction.
  const condition = text(evidence['if']).replaceAll(
    `steps.${id}`,
    `steps["${id}"]`,
  );
  for (const outcome of ['success', 'failure', 'cancelled', 'skipped']) {
    for (const required of [true, false]) {
      assert.equal(
        runInNewContext(condition, {
          always: () => true,
          inputs: { required_renderer_features: required },
          steps: { [id]: { outcome } },
        }),
        required && outcome !== 'skipped',
      );
    }
  }
});
