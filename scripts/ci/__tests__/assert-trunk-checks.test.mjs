import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isMap, isSeq, parseDocument } from 'yaml';
import { inspectPush, requiredJobs } from '../assert-trunk-checks.mjs';

const sha = 'a'.repeat(40);
function fixture() {
  /** @type {import('../assert-trunk-checks.mjs').WorkflowRun[]} */
  const runs = Object.keys(requiredJobs).map((file, id) => ({
    id: id + 1,
    path: `.github/workflows/${file}`,
    head_sha: sha,
    head_branch: 'main-ultramodern',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
  }));
  const jobs = Object.values(requiredJobs).map(names =>
    names.map(name => ({
      name,
      head_sha: sha,
      conclusion: 'success',
    })),
  );
  return {
    runs,
    jobs,
    /** @param {string} path */
    api: async path => {
      if (path.startsWith('/actions/runs?')) {
        const query = new URLSearchParams(path.split('?')[1]);
        assert.equal(query.get('head_sha'), sha);
        assert.equal(query.get('event'), 'push');
        assert.equal(query.get('branch'), 'main-ultramodern');
        return { workflow_runs: runs, total_count: runs.length };
      }
      const match =
        /^\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/.exec(path);
      assert.ok(match);
      const runJobs = jobs[Number(match[1]) - 1];
      assert.ok(runJobs);
      return { jobs: runJobs, total_count: runJobs.length };
    },
  };
}

test('qualifies all exact push jobs and agrees with the branch protection check list', async () => {
  const rules = parseDocument(
    readFileSync(
      new URL('../../../.github/workflows/branch-ruleset.yml', import.meta.url),
      'utf8',
    ),
  );
  assert.deepEqual(rules.errors, []);
  const steps = rules.getIn(['jobs', 'main-ultramodern-ruleset', 'steps']);
  assert.ok(isSeq(steps));
  const checks = steps.items
    .filter(isMap)
    .map(step => step.getIn(['env', 'REQUIRED_CHECKS']))
    .filter(value => value !== undefined);
  assert.equal(checks.length, 1);
  assert.ok(typeof checks[0] === 'string');
  const names = checks[0].trim().split('\n');
  assert.deepEqual(Object.values(requiredJobs).flat().sort(), names.sort());
  assert.deepEqual(await inspectPush(fixture().api, sha), []);
});

test('does not substitute manual, PR, wrong-SHA, or unrelated workflow results', async () => {
  const { runs, api } = fixture();
  assert.ok(runs[0]);
  assert.ok(runs[1]);
  assert.ok(runs[2]);
  assert.ok(runs[3]);
  runs[0].event = 'workflow_dispatch';
  runs[1].event = 'pull_request';
  runs[2].head_sha = 'b'.repeat(40);
  runs[3].path = '.github/workflows/unrelated.yml';
  assert.deepEqual(
    await inspectPush(api, sha),
    Object.keys(requiredJobs).slice(0, 4),
  );
});

test('rejects failed or skipped checks and waits for a new attempt', async () => {
  const { runs, jobs, api } = fixture();
  assert.ok(runs[0]);
  assert.ok(jobs[0]?.[0]);
  runs[0].conclusion = 'failure';
  await assert.rejects(inspectPush(api, sha), /concluded failure/);
  runs[0].conclusion = 'success';
  jobs[0][0].conclusion = 'skipped';
  await assert.rejects(
    inspectPush(api, sha),
    /did not record exactly one successful/,
  );
  runs[0].status = 'in_progress';
  assert.deepEqual(await inspectPush(api, sha), ['boundary-anti-patterns.yml']);
});

test('an older successful run cannot stand in for the newest push run', async () => {
  const { runs, api } = fixture();
  assert.ok(runs[0]);
  runs.push({ ...runs[0], id: 100, status: 'queued', conclusion: null });
  assert.deepEqual(await inspectPush(api, sha), ['boundary-anti-patterns.yml']);
});
