// Consumer: publish-bleedingdev.yml select-integration-evidence job.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  countIntegrationMatrixJobs,
  integrationWorkflowPath,
  renderOutputs,
  renderSummary,
  selectIntegrationEvidence,
} from '../integration-evidence.mjs';

const repository = 'ultramodernjs/ultramodern.js';
const publishSha = 'a'.repeat(40);
const mainParent = 'b'.repeat(40);
const prHead = 'c'.repeat(40);
const testedSha = 'd'.repeat(40);
const otherTested = 'e'.repeat(40);
const earlierHead = '9'.repeat(40);
const earlierTested = '8'.repeat(40);
const tree = '1'.repeat(40);
const otherTree = '2'.repeat(40);
const workflowId = 368482011;
const branch = 'ci/feature';
const runsPath = `/repos/${repository}/actions/workflows/${workflowId}/runs`;
const integrationNames = [
  ...['Windows', 'Linux'].flatMap(platform => [
    ...[1, 2, 3, 4, 5, 6].map(
      shard => `integration-${platform} (framework ${shard}/6)`,
    ),
    `integration-${platform} (framework-generator-workspace)`,
    `integration-${platform} (framework-generator-bff)`,
    `integration-${platform} (rstest-adapter)`,
  ]),
  'integration-Linux (utils)',
];
const context = {
  repository,
  runAttempt: '1',
  runId: '500',
  serverUrl: 'https://github.com',
  sha: publishSha,
};
const lockfileSha256 = 'f'.repeat(64);
/** @param {Record<string, unknown>} [overrides] */
const candidate = (overrides = {}) => ({
  id: 400,
  path: integrationWorkflowPath,
  workflow_id: workflowId,
  event: 'pull_request',
  status: 'completed',
  conclusion: 'success',
  run_attempt: 1,
  run_started_at: '2026-11-17T17:00:00Z',
  head_sha: prHead,
  head_branch: branch,
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  referenced_workflows: [
    {
      path: `${repository}/.github/workflows/verify-toolchain.yml@${testedSha}`,
      sha: testedSha,
      ref: 'refs/pull/326/merge',
    },
  ],
  ...overrides,
});
// A run of an earlier head of the same branch, testing `sha` at `ref`.
/** @param {number} id @param {string} sha @param {Record<string, unknown>} [overrides] */
const earlier = (id, sha, overrides = {}, ref = 'refs/pull/326/merge') =>
  candidate({
    id,
    head_sha: earlierHead,
    referenced_workflows: [
      {
        path: `${repository}/.github/workflows/verify-toolchain.yml@${sha}`,
        sha,
        ref,
      },
    ],
    ...overrides,
  });
const greenJobs = () => [
  {
    name: 'toolchain / Verify official Effect tsrs',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
  },
  ...integrationNames.map(name => ({
    name,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
  })),
];

// One page of a run listing, as GitHub pages it.
/** @param {string} pathname @param {unknown[]} runs */
const listingPage = (pathname, runs, totalCount = runs.length) => {
  const query = new URL(`https://api.github.test${pathname}`).searchParams;
  const size = Number(query.get('per_page') ?? 30);
  const page = Number(query.get('page') ?? 1);
  return {
    total_count: totalCount,
    workflow_runs: runs.slice((page - 1) * size, page * size),
  };
};

/**
 * GitHub payloads are untrusted; the selector must validate malformed samples.
 * @param {{
 *   runs?: unknown[], branchRuns?: unknown[], branchTotal?: number,
 *   jobs?: unknown[], commitTrees?: Record<string, string>, parents?: unknown[],
 *   cacheCount?: number, failing?: string | null, reusedRunId?: string
 * }} [options]
 */
function fixture({
  runs = [candidate()],
  branchRuns = runs,
  branchTotal = branchRuns.length,
  jobs = greenJobs(),
  commitTrees = {
    [testedSha]: tree,
    [otherTested]: otherTree,
    [earlierTested]: tree,
  },
  parents = [mainParent, prHead],
  cacheCount = 0,
  failing = null,
  reusedRunId = '400',
} = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @param {string} pathname */
  const api = async pathname => {
    calls.push(pathname);
    if (failing !== null && failing !== '' && pathname.includes(failing)) {
      throw new Error(`GET ${pathname} returned 502`);
    }
    if (pathname === `/repos/${repository}/git/commits/${publishSha}`) {
      return { tree: { sha: tree }, parents: parents.map(sha => ({ sha })) };
    }
    const commit = /\/git\/commits\/([0-9a-f]{40})$/u.exec(pathname)?.[1];
    if (commit !== undefined) return { tree: { sha: commitTrees[commit] } };
    if (
      pathname === `/repos/${repository}/actions/workflows/integration-test.yml`
    ) {
      return { id: workflowId, path: integrationWorkflowPath };
    }
    if (pathname.startsWith(`${runsPath}?head_sha=${prHead}&`)) {
      return listingPage(pathname, runs);
    }
    if (
      pathname.startsWith(
        `${runsPath}?event=pull_request&branch=${encodeURIComponent(branch)}&`,
      )
    ) {
      return listingPage(pathname, branchRuns, branchTotal);
    }
    if (
      pathname.startsWith(
        `/repos/${repository}/actions/runs/${reusedRunId}/attempts/1/jobs`,
      )
    ) {
      return { total_count: jobs.length, jobs };
    }
    if (pathname.startsWith(`/repos/${repository}/actions/caches?ref=`)) {
      assert.match(pathname, /ref=refs%2Fpull%2F326%2Fmerge/u);
      return { total_count: cacheCount, actions_caches: [] };
    }
    throw new Error(`unexpected ${pathname}`);
  };
  return { api, calls };
}

/** @param {ReturnType<typeof fixture>} setup */
const select = (setup, now = Date.parse('2026-11-17T18:00:00Z')) =>
  selectIntegrationEvidence({
    api: setup.api,
    context,
    expectedIntegrationJobs: integrationNames.length,
    lockfileSha256,
    now,
  });

/** @param {ReturnType<typeof fixture>} setup @param {RegExp} pattern */
const assertRun = async (setup, pattern) => {
  const selection = await select(setup);
  assert.equal(selection.decision, 'run');
  assert.equal(selection.evidence, null);
  assert.match(selection.reason, pattern);
};

test('the checked-out integration matrix has the 19 jobs the validator pins', () => {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../..',
  );
  const text = fs.readFileSync(
    path.join(root, integrationWorkflowPath),
    'utf8',
  );
  assert.equal(countIntegrationMatrixJobs(text), 19);
});

test('reuses a first-attempt green same-repo run on the identical tree', async () => {
  const setup = fixture();
  const selection = await select(setup);
  const reason =
    'pull request run 400 attempt 1 tested this exact tree, and no run of refs/pull/326/merge on it failed or was rerun';
  assert.deepEqual(selection, {
    decision: 'reuse',
    reason,
    evidence: {
      runId: '400',
      runAttempt: '1',
      testedCommit: testedSha,
      tree,
      url: `https://github.com/${repository}/actions/runs/400`,
      lockfileSha256,
    },
  });
  assert.equal(
    renderOutputs(selection),
    [
      'decision=reuse',
      `reason=${reason}`,
      'run_id=400',
      'run_attempt=1',
      `tested_commit=${testedSha}`,
      `tree=${tree}`,
      `url=https://github.com/${repository}/actions/runs/400`,
      `lockfile_sha256=${lockfileSha256}`,
    ].join('\n'),
  );
  assert.match(
    renderSummary(selection),
    /Integration reused from \[run 400\]/u,
  );
});

test('a publish commit without a pull request parent runs integration', async () => {
  await assertRun(
    fixture({ parents: [mainParent] }),
    /not a pull request merge commit/u,
  );
});

test('no run on the identical tree runs integration', async () => {
  await assertRun(
    fixture({
      runs: [
        candidate({
          referenced_workflows: [
            {
              path: `${repository}/.github/workflows/verify-toolchain.yml@${otherTested}`,
              sha: otherTested,
              ref: 'refs/pull/326/merge',
            },
          ],
        }),
      ],
    }),
    /tested tree/u,
  );
  await assertRun(
    fixture({ runs: [] }),
    /no Integration Test run tested pull request head/u,
  );
});

test('a run that does not record its tested commit runs integration', async () => {
  for (const referenced_workflows of [
    [],
    [
      {
        path: `other/repo/.github/workflows/verify-toolchain.yml@${testedSha}`,
        sha: testedSha,
        ref: 'refs/pull/326/merge',
      },
    ],
    [
      {
        path: `${repository}/.github/workflows/verify-toolchain.yml@${testedSha}`,
        sha: testedSha,
        ref: 'refs/heads/feature',
      },
    ],
  ]) {
    await assertRun(
      fixture({ runs: [candidate({ referenced_workflows })] }),
      /does not record which commit it tested/u,
    );
  }
});

test('a fork, push, or other-workflow run is never evidence', async () => {
  for (const overrides of [
    { head_repository: { full_name: 'someone/ultramodern.js' } },
    { repository: { full_name: 'someone/ultramodern.js' } },
    { event: 'workflow_dispatch' },
    { path: '.github/workflows/other.yml' },
    { workflow_id: 1 },
  ]) {
    await assertRun(
      fixture({ runs: [candidate(overrides)] }),
      /is not a pull_request run of this repository/u,
    );
  }
});

test('a red, unfinished or rerun sample on the same tree runs integration', async () => {
  await assertRun(
    fixture({ runs: [candidate({ conclusion: 'failure' })] }),
    /completed\/failure/u,
  );
  await assertRun(
    fixture({ runs: [candidate({ status: 'in_progress', conclusion: null })] }),
    /in_progress\/none/u,
  );
  await assertRun(
    fixture({ runs: [candidate({ run_attempt: 3 })] }),
    /went green on attempt 3; a rerun is not evidence/u,
  );
  // A green newer run does not hide an older red one on the same tree.
  await assertRun(
    fixture({
      runs: [candidate({ id: 401 }), candidate({ conclusion: 'failure' })],
    }),
    /run 400 on this tree is completed\/failure/u,
  );
});

test('a red or rerun sample under an earlier head of the pull request runs integration', async () => {
  // An empty or amended retrigger commit gives the same tree a new head.
  await assertRun(
    fixture({
      branchRuns: [
        candidate(),
        earlier(390, earlierTested, { conclusion: 'failure' }),
      ],
    }),
    /run 390 on this tree is completed\/failure/u,
  );
  await assertRun(
    fixture({
      branchRuns: [
        candidate(),
        earlier(390, earlierTested, { run_attempt: 2 }),
      ],
    }),
    /run 390 on this tree went green on attempt 2/u,
  );
  await assertRun(
    fixture({
      branchRuns: [
        candidate(),
        earlier(390, earlierTested, {
          status: 'completed',
          conclusion: 'cancelled',
        }),
      ],
    }),
    /run 390 on this tree is completed\/cancelled/u,
  );
  await assertRun(
    fixture({
      branchRuns: [
        candidate(),
        earlier(390, earlierTested, { referenced_workflows: [] }),
      ],
    }),
    /run 390 of branch ci\/feature does not record which commit it tested/u,
  );
});

test('earlier heads on another tree and other pull requests on the branch name are not samples', async () => {
  const setup = fixture({
    // An unavailable commit from another PR must not block reuse.
    failing: `/git/commits/${earlierTested}`,
    branchRuns: [
      candidate(),
      // An earlier head of this pull request that tested another tree.
      earlier(390, otherTested, { conclusion: 'failure' }),
      // An earlier pull request that used the same branch name.
      earlier(
        380,
        earlierTested,
        { conclusion: 'failure' },
        'refs/pull/300/merge',
      ),
    ],
  });
  const selection = await select(setup);
  assert.equal(selection.decision, 'reuse');
  assert.equal(selection.evidence.runId, '400');
});

test('the newest green run on the tree is reused, whichever head it ran on', async () => {
  const selection = await select(
    fixture({
      branchRuns: [candidate(), earlier(410, earlierTested)],
      reusedRunId: '410',
    }),
  );
  assert.equal(selection.decision, 'reuse');
  assert.equal(selection.evidence.runId, '410');
  assert.equal(selection.evidence.testedCommit, earlierTested);
});

test('head runs that name two pull requests run integration', async () => {
  await assertRun(
    fixture({
      runs: [candidate(), candidate({ id: 401, head_branch: 'other/branch' })],
    }),
    /do not name one pull request branch/u,
  );
});

test('the branch listing is read page by page and must be complete', async () => {
  const otherPullRequest = Array.from({ length: 150 }, (_, index) =>
    earlier(1000 + index, earlierTested, {}, 'refs/pull/300/merge'),
  );
  const setup = fixture({ branchRuns: [candidate(), ...otherPullRequest] });
  assert.equal((await select(setup)).decision, 'reuse');
  await assertRun(
    fixture({
      branchRuns: [
        candidate(),
        ...otherPullRequest,
        earlier(390, earlierTested, { conclusion: 'failure' }),
      ],
    }),
    /run 390 on this tree is completed\/failure/u,
  );
  await assertRun(
    fixture({ branchRuns: [candidate()], branchTotal: 2 }),
    /changed while they were listed/u,
  );
  await assertRun(
    fixture({
      branchRuns: Array.from({ length: 1000 }, (_, index) =>
        earlier(1000 + index, earlierTested, {}, 'refs/pull/300/merge'),
      ),
      branchTotal: 1001,
    }),
    /more than 1000 Integration Test runs to inspect/u,
  );
});

test('evidence older than 24 hours at decision time runs integration', async () => {
  // A re-run of a publish keeps its created_at; the age counts from now.
  const stale = await select(fixture(), Date.parse('2026-11-18T17:00:01Z'));
  assert.equal(stale.decision, 'run');
  assert.match(
    stale.reason,
    /started 24 h before this check; the limit is 24 h/u,
  );
  const fresh = await select(fixture(), Date.parse('2026-11-18T17:00:00Z'));
  assert.equal(fresh.decision, 'reuse');
  const future = await select(fixture(), Date.parse('2026-11-17T16:59:59Z'));
  assert.equal(future.decision, 'run');
});

test('a skipped, failed, missing or copied integration job runs integration', async () => {
  const jobs = greenJobs();
  await assertRun(
    fixture({
      jobs: jobs.map(job =>
        job.name === 'integration-Windows (framework 2/6)'
          ? { ...job, conclusion: 'skipped' }
          : job,
      ),
    }),
    /integration-Windows \(framework 2\/6\) of run 400 is skipped/u,
  );
  await assertRun(
    fixture({
      jobs: jobs.map(job =>
        job.name === 'integration-Linux (utils)'
          ? { ...job, conclusion: 'failure' }
          : job,
      ),
    }),
    /is failure/u,
  );
  await assertRun(
    fixture({
      jobs: jobs.filter(job => job.name !== 'integration-Linux (utils)'),
    }),
    /ran 18 of 19 integration jobs/u,
  );
  await assertRun(
    fixture({
      jobs: jobs.map(job =>
        job.name === 'toolchain / Verify official Effect tsrs'
          ? { ...job, conclusion: 'skipped' }
          : job,
      ),
    }),
    /toolchain .* is skipped/u,
  );
  await assertRun(
    fixture({
      jobs: jobs.map((job, index) =>
        index === 3 ? { ...job, run_attempt: 2 } : job,
      ),
    }),
    /did not complete on attempt 1/u,
  );
  await assertRun(
    fixture({
      jobs: [
        ...jobs,
        {
          name: 'smuggled',
          status: 'completed',
          conclusion: 'success',
          run_attempt: 1,
        },
      ],
    }),
    /unexpected job smuggled/u,
  );
});

test('a pull-request-scoped cache entry runs integration', async () => {
  await assertRun(fixture({ cacheCount: 1 }), /holds 1 cache entries/u);
});

test('an API error runs integration and never throws', async () => {
  for (const failing of [
    '/git/commits/',
    '/actions/workflows/',
    'branch=',
    '/attempts/1/jobs',
    '/actions/caches',
  ]) {
    await assertRun(fixture({ failing }), /the evidence check failed/u);
  }
});

test('an incomplete run context runs integration before any API call', async () => {
  const setup = fixture();
  const selection = await selectIntegrationEvidence({
    api: setup.api,
    context: { ...context, sha: 'HEAD' },
    expectedIntegrationJobs: 19,
    lockfileSha256,
  });
  assert.equal(selection.decision, 'run');
  assert.deepEqual(setup.calls, []);
});

test('an unknown earlier tree cannot rule out a failed sample', async () => {
  await assertRun(
    fixture({
      branchRuns: [
        candidate(),
        earlier(390, earlierTested, { conclusion: 'failure' }),
      ],
      commitTrees: { [testedSha]: tree },
    }),
    /commit tree is unknown/u,
  );
});

test('malformed run IDs and duplicate samples cannot establish a listing', async () => {
  await assertRun(
    fixture({ runs: [candidate({ id: '400' })] }),
    /invalid or duplicate/u,
  );
  await assertRun(
    fixture({
      branchRuns: [candidate({ conclusion: 'failure' }), candidate()],
      branchTotal: 1,
    }),
    /invalid or duplicate/u,
  );
});

test('array values cannot stand in for commit hashes or job names', async () => {
  await assertRun(
    fixture({ parents: [mainParent, [prHead]] }),
    /not a pull request merge commit/u,
  );
  await assertRun(
    fixture({ jobs: greenJobs().map(job => ({ ...job, name: [job.name] })) }),
    /invalid job/u,
  );
});
