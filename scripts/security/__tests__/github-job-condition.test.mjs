import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as yaml from 'js-yaml';

import {
  evaluateJobSchedule,
  parseJobCondition,
} from '../github-job-condition.mjs';

/** @typedef {Record<string, unknown>} Mapping */

/**
 * @param {unknown} value
 * @returns {asserts value is Mapping}
 */
function assertMapping(value) {
  assert.ok(
    typeof value === 'object' && value !== null && !Array.isArray(value),
  );
}

/**
 * @param {unknown} values
 * @returns {asserts values is Mapping[]}
 */
function assertMappings(values) {
  assert.ok(Array.isArray(values));
  for (const value of values) assertMapping(value);
}

/** @param {string} name */
function readWorkflow(name) {
  const workflow = yaml.load(
    fs.readFileSync(
      new URL(`../../../.github/workflows/${name}.yml`, import.meta.url),
      'utf8',
    ),
  );
  assertMapping(workflow);
  assertMapping(workflow['jobs']);
  return { ...workflow, jobs: workflow['jobs'] };
}

const publishWorkflow = readWorkflow('publish-bleedingdev');
const acceptanceWorkflow = readWorkflow('accept-bleedingdev-release');

// start-release-acceptance runs in cohort mode, where the sidecar-mode jobs
// upstream of publish are skipped.
const handoff = 'start-release-acceptance';
const publishConditionWithoutAlways = `
  inputs.mode == 'cohort' &&
  needs.accept-release.result == 'success' &&
  needs.publish.result == 'success' &&
  github.actor == 'BleedingDev' &&
  github.triggering_actor == 'BleedingDev' &&
  github.ref == format('refs/heads/{0}', vars.BLEEDINGDEV_PUBLISH_BRANCH || 'main-ultramodern') &&
  inputs.dry_run == false
`;

const successfulContext = {
  github: {
    actor: 'bleedingdev',
    ref: 'refs/heads/main-ultramodern',
    repository_owner: 'ultramodernjs',
    triggering_actor: 'bleedingdev',
  },
  inputs: { mode: 'cohort', dry_run: false },
  vars: {},
};

const resultsWithSkippedAncestor = {
  'accept-release': 'success',
  integration: 'success',
  'prepare-release': 'success',
  'prepare-sidecars': 'skipped',
  publish: 'success',
  'publish-security': 'success',
  'publish-sidecars': 'success',
  'qualify-sidecars': 'skipped',
  'qualify-source': 'success',
  'qualify-source-compute': 'success',
  'reconcile-sidecars': 'success',
  'rehearse-tractor': 'success',
};

test('rejects conditions outside the restricted grammar', () => {
  assert.throws(() => parseJobCondition('!cancelled()'), SyntaxError);
  assert.throws(() => parseJobCondition('cancelled(true)'), SyntaxError);
  assert.throws(() => parseJobCondition('cancelled(false, true)'), SyntaxError);
  assert.throws(
    () => parseJobCondition("contains(github.ref, 'main')"),
    SyntaxError,
  );
  assert.throws(() => parseJobCondition("github.ref != 'main'"), SyntaxError);
  assert.throws(() => parseJobCondition("'unterminated"), SyntaxError);
});

test('native cancellation suppresses implicit success while always requires an explicit guard', () => {
  const workflow = {
    jobs: {
      implicit: {},
      always: { if: 'always()' },
      guarded: { if: 'always() && cancelled() == false' },
      cancelled: { if: 'cancelled()' },
    },
  };
  /** @type {[boolean, Record<keyof typeof workflow.jobs, boolean>][]} */
  const cases = [
    [false, { implicit: true, always: true, guarded: true, cancelled: false }],
    [true, { implicit: false, always: true, guarded: false, cancelled: true }],
  ];
  for (const [cancelled, expected] of cases) {
    for (const [jobId, scheduled] of Object.entries(expected)) {
      assert.equal(
        evaluateJobSchedule({ workflow, jobId, cancelled }),
        scheduled,
        jobId + ' cancelled=' + cancelled,
      );
    }
  }
  for (const cancelled of ['false', 'true', null]) {
    assert.equal(
      evaluateJobSchedule({ workflow, jobId: 'always', cancelled }),
      false,
      'invalid cancellation state ' + String(cancelled),
    );
  }
});

test('implicit success suppresses a job with a skipped transitive ancestor', () => {
  const withoutAlways = structuredClone(publishWorkflow);
  assertMapping(withoutAlways.jobs[handoff]);
  withoutAlways.jobs[handoff]['if'] = publishConditionWithoutAlways;

  assert.equal(
    evaluateJobSchedule({
      workflow: withoutAlways,
      jobId: handoff,
      results: resultsWithSkippedAncestor,
      context: successfulContext,
    }),
    false,
  );
});

test('always plus a successful direct need survives a skipped ancestor', () => {
  assert.equal(
    evaluateJobSchedule({
      workflow: publishWorkflow,
      jobId: handoff,
      results: resultsWithSkippedAncestor,
      context: successfulContext,
    }),
    true,
  );
});

test('the pinned maintainer guard ignores string case and rejects other actors', () => {
  /** @type {[string, string, boolean][]} */
  const cases = [
    ['BleedingDev', 'BleedingDev', true],
    ['BLEEDINGDEV', 'bleedingdev', true],
    ['ultramodernjs', 'ultramodernjs', false],
    ['someone-else', 'BleedingDev', false],
    ['BleedingDev', 'someone-else', false],
  ];
  for (const [actor, triggeringActor, expected] of cases) {
    assert.equal(
      evaluateJobSchedule({
        workflow: publishWorkflow,
        jobId: handoff,
        results: resultsWithSkippedAncestor,
        context: {
          ...successfulContext,
          github: {
            ...successfulContext.github,
            actor,
            triggering_actor: triggeringActor,
          },
        },
      }),
      expected,
      `${actor}/${triggeringActor}`,
    );
  }
});

test('dry runs and unsuccessful direct needs fail closed', () => {
  assert.equal(
    evaluateJobSchedule({
      workflow: publishWorkflow,
      jobId: handoff,
      results: resultsWithSkippedAncestor,
      context: {
        ...successfulContext,
        inputs: { mode: 'cohort', dry_run: true },
      },
    }),
    false,
  );

  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(
      evaluateJobSchedule({
        workflow: publishWorkflow,
        jobId: handoff,
        results: {
          ...resultsWithSkippedAncestor,
          publish: result,
        },
        context: successfulContext,
      }),
      false,
      result,
    );
  }
});

test('unknown references, missing results, and dependency cycles fail closed', () => {
  const unknownReference = structuredClone(publishWorkflow);
  assertMapping(unknownReference.jobs[handoff]);
  unknownReference.jobs[handoff]['if'] = 'always() && secrets.TOKEN';
  assert.equal(
    evaluateJobSchedule({
      workflow: unknownReference,
      jobId: handoff,
      results: resultsWithSkippedAncestor,
      context: successfulContext,
    }),
    false,
  );

  assert.equal(
    evaluateJobSchedule({
      workflow: {
        jobs: {
          dependency: {},
          target: { needs: 'dependency', if: 'true' },
        },
      },
      jobId: 'target',
      results: {},
      context: successfulContext,
    }),
    false,
  );

  const cyclic = {
    jobs: {
      first: { needs: 'second' },
      second: { needs: 'first' },
    },
  };
  assert.equal(
    evaluateJobSchedule({
      workflow: cyclic,
      jobId: 'first',
      results: resultsWithSkippedAncestor,
      context: successfulContext,
    }),
    false,
  );
});

test('direct need outputs are read from { result, outputs } and fail closed otherwise', () => {
  const workflow = {
    jobs: {
      select: {},
      other: {},
      target: {
        needs: ['select', 'other'],
        if: "always() && needs.select.result == 'success' && needs.select.outputs.decision == 'reuse'",
      },
      indirect: {
        needs: 'target',
        if: "always() && needs.select.outputs.decision == 'reuse'",
      },
    },
  };
  /**
   * @param {{
   *   select: 'success' | { result: 'success', outputs: { decision?: string | string[] } },
   *   target?: 'success'
   * }} results
   * @param {'target' | 'indirect'} [jobId]
   */
  const schedule = (results, jobId = 'target') =>
    evaluateJobSchedule({
      workflow,
      jobId,
      results,
      context: successfulContext,
    });
  assert.equal(
    schedule({ select: { result: 'success', outputs: { decision: 'reuse' } } }),
    true,
  );
  assert.equal(
    schedule({ select: { result: 'success', outputs: { decision: 'run' } } }),
    false,
  );
  // A bare result string, a missing output and a non-string output stay missing.
  assert.equal(schedule({ select: 'success' }), false);
  assert.equal(schedule({ select: { result: 'success', outputs: {} } }), false);
  assert.equal(
    schedule({
      select: { result: 'success', outputs: { decision: ['reuse'] } },
    }),
    false,
  );
  // Only direct needs expose outputs.
  assert.equal(
    schedule(
      {
        select: { result: 'success', outputs: { decision: 'reuse' } },
        target: 'success',
      },
      'indirect',
    ),
    false,
  );
  // An output is never a result, and a result path is never an output.
  workflow.jobs.target.if =
    "always() && needs.select.outputs.result == 'success'";
  assert.equal(
    schedule({ select: { result: 'success', outputs: { decision: 'reuse' } } }),
    false,
  );
  workflow.jobs.target.if = "always() && needs.select.outputs == 'reuse'";
  assert.equal(
    schedule({ select: { result: 'success', outputs: { decision: 'reuse' } } }),
    false,
  );
});

test('the release record fails the run instead of hiding behind continue-on-error', () => {
  for (const workflow of [publishWorkflow, acceptanceWorkflow]) {
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      assertMapping(job);
      assert.equal('continue-on-error' in job, false, jobId);
      const steps = job['steps'] ?? [];
      assertMappings(steps);
      for (const step of steps) {
        assert.equal(
          'continue-on-error' in step,
          false,
          `${jobId}: ${step['name']}`,
        );
      }
    }
  }
  const record = acceptanceWorkflow.jobs['release-record'];
  assertMapping(record);
  assertMappings(record['steps']);
  const recovery = record['steps'].find(step => step['if'] === 'failure()');
  assert.ok(typeof recovery?.['run'] === 'string');
  assert.match(recovery['run'], /gh run rerun \$GITHUB_RUN_ID --failed/u);

  const runbook = fs.readFileSync(
    new URL('../../ultramodern-publish/ROLLBACK-RUNBOOK.md', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(runbook, /non-blocking|continue-on-error|backfill/iu);
  assert.match(runbook, /gh run rerun <run-id> --failed/u);
});
