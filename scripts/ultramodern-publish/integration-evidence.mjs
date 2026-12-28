#!/usr/bin/env node
// Consumer: publish-bleedingdev.yml select-integration-evidence job.
//
// The publish runs integration-test.yml on the commit it releases. When the
// pull request that produced that commit already ran the same suites on a
// byte-identical tree, the tree pins the workflow file, every script it runs,
// the lockfile and the tests, so a second run repeats ~10 minutes of Windows
// and Linux shards on the same source. It does not pin everything a run
// depends on: the generator and fresh-consumer suites install third-party
// packages from the registry without a release-age wait, and runner images
// and the clock move. Reuse therefore accepts a result at most 24 hours old
// instead of one taken at publish time; the Linux acceptance legs still
// install against the registry at publish time. This selector finds that
// earlier run and lets the publish skip its own integration only when all of
// the following are proven, cheapest first. Anything unproven, and any API or
// download error, decides `run`, so the publish runs integration exactly as
// before.
//
//  - The publish commit is a merge commit; its second parent is the merged
//    pull request head. The run is looked up by that head, never by an input:
//    a dispatcher cannot point the publish at a run of their choice.
//  - The tested commit is GitHub's own record of what the run checked out:
//    the one `referenced_workflows` entry for the local toolchain workflow at
//    refs/pull/N/merge. Its tree must equal the publish commit's tree.
//  - Every Integration Test run of that pull request on this tree, under any
//    of its heads, is a same-repository pull_request run of
//    integration-test.yml, completed, green, and on its first attempt. A run
//    that went green by rerun, or a red or unfinished sample on the same tree,
//    is not evidence: the publish takes its own. An empty or amended retrigger
//    commit gives the same tree a new head, so the pull request's runs are
//    listed by its branch, not only by the merged head.
//  - The newest of them started at most 24 hours before this check runs, so a
//    re-run of an old publish cannot reuse old evidence.
//  - Every job ran and passed: the full integration matrix (counted from the
//    checked-out integration-test.yml, identical by tree) and the official toolchain check.
//  - The pull request ref holds no cache entry now. PR jobs only restore
//    caches (ci-cache.yml is the one writer, on main-ultramodern). This is a
//    listing at publish time: an entry written by an earlier head's modified
//    workflow and deleted again before the publish is not seen. Such an entry
//    could only make the reused run test other build output; the published
//    bytes are built from the tree by prepare-release, never from a cache the
//    integration run restored.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const integrationWorkflowPath = '.github/workflows/integration-test.yml';
export const toolchainWorkflowFile = 'verify-toolchain.yml';
export const maxEvidenceAgeMs = 24 * 60 * 60 * 1000;
// A pull request branch with more runs than this is not inspected: integration
// runs instead.
const maxRunPages = 10;

const shaPattern = /^[0-9a-f]{40}$/u;
const idPattern = /^[1-9][0-9]*$/u;
const repositoryPattern = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const pullMergeRefPattern = /^refs\/pull\/([1-9][0-9]*)\/merge$/u;
const integrationJobPrefix = 'integration-';

class Unproven extends Error {}

/**
 * @typedef {{
 *   conclusion?: unknown,
 *   event?: unknown,
 *   full_name?: unknown,
 *   head_branch?: unknown,
 *   head_repository?: unknown,
 *   id?: unknown,
 *   jobs?: unknown,
 *   name?: unknown,
 *   parents?: unknown,
 *   path?: unknown,
 *   ref?: unknown,
 *   referenced_workflows?: unknown,
 *   repository?: unknown,
 *   run_attempt?: unknown,
 *   run_started_at?: unknown,
 *   sha?: unknown,
 *   status?: unknown,
 *   total_count?: unknown,
 *   tree?: unknown,
 *   workflow_id?: unknown,
 *   workflow_runs?: unknown,
 * }} Fields
 * @typedef {Fields & {id: number}} Run
 * @typedef {(pathname: string) => Promise<unknown>} GithubApi
 * @typedef {{repository: string | undefined, runAttempt: string | undefined, runId: string | undefined, sha: string | undefined, serverUrl: string}} PublishContext
 * @typedef {{runId: string, runAttempt: '1', testedCommit: string, tree: string, url: string, lockfileSha256: string}} Evidence
 * @typedef {{decision: 'reuse', reason: string, evidence: Evidence} | {decision: 'run', reason: string, evidence: null}} Selection
 */

/** @param {string} message @returns {never} */
function unproven(message) {
  throw new Unproven(message);
}

/** @param {unknown} value @returns {value is Fields} */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is unknown[]} */
function isList(value) {
  return Array.isArray(value);
}

/** @param {unknown} value @returns {value is string} */
function isSha(value) {
  return typeof value === 'string' && shaPattern.test(value);
}

/** @param {unknown} value @returns {value is number} */
function isId(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** @param {unknown} commit */
function treeOf(commit) {
  if (!isObject(commit) || !isObject(commit.tree) || !isSha(commit.tree.sha)) {
    unproven('the commit tree is unknown');
  }
  return commit.tree.sha;
}

// The matrix entries of the checked-out integration-test.yml. The tree check
// makes this file byte-identical to the one the reused run executed, and the
// workflow validator pins every entry to one platform line.
/** @param {string} workflowText */
export function countIntegrationMatrixJobs(workflowText) {
  return [...workflowText.matchAll(/^\s+- platform: (?:Linux|Windows)\s*$/gmu)]
    .length;
}

/** @param {Run} run @param {string} repository */
function testedCommitOf(run, repository) {
  const references = isList(run.referenced_workflows)
    ? run.referenced_workflows
    : [];
  if (references.length !== 1) return null;
  const [reference] = references;
  if (
    !isObject(reference) ||
    !isSha(reference.sha) ||
    reference.path !==
      `${repository}/.github/workflows/${toolchainWorkflowFile}@${reference.sha}` ||
    typeof reference.ref !== 'string' ||
    !pullMergeRefPattern.test(reference.ref)
  ) {
    return null;
  }
  return { sha: reference.sha, ref: reference.ref };
}

// Every run a listing reports, across pages. A listing that changes while it
// is read, or has more pages than are inspected, is unproven.
/**
 * @param {GithubApi} api
 * @param {string} pathname
 * @param {string} label
 * @returns {Promise<Run[]>}
 */
async function listRuns(api, pathname, label) {
  /** @type {Map<number, Run>} */
  const runs = new Map();
  let total;
  for (let page = 1; page <= maxRunPages; page += 1) {
    const listing = await api(`${pathname}&per_page=100&page=${page}`);
    if (
      !isObject(listing) ||
      !isList(listing.workflow_runs) ||
      typeof listing.total_count !== 'number' ||
      !Number.isSafeInteger(listing.total_count) ||
      listing.total_count < 0
    ) {
      unproven(`the Integration Test runs of ${label} could not be listed`);
    }
    const pageRuns = listing.workflow_runs;
    if (total !== undefined && total !== listing.total_count) {
      unproven(
        `the Integration Test runs of ${label} changed while they were listed`,
      );
    }
    total = listing.total_count;
    for (const run of pageRuns) {
      if (!isObject(run) || !isId(run.id) || runs.has(run.id)) {
        unproven(`invalid or duplicate Integration Test run of ${label}`);
      }
      runs.set(run.id, { ...run, id: run.id });
    }
    if (pageRuns.length < 100 || runs.size >= listing.total_count) {
      if (runs.size !== listing.total_count) {
        unproven(
          `the Integration Test runs of ${label} changed while they were listed`,
        );
      }
      return [...runs.values()];
    }
  }
  return unproven(
    `${label} has more than ${maxRunPages * 100} Integration Test runs to inspect`,
  );
}

/**
 * Decide whether this publish run may reuse a pull request's Integration Test
 * run. Never throws: any failure to prove reuse is a `run` decision.
 * @param {{api: GithubApi, context: PublishContext, expectedIntegrationJobs: number, lockfileSha256: string, now?: number}} options
 * @returns {Promise<Selection>}
 */
export async function selectIntegrationEvidence({
  api,
  context,
  expectedIntegrationJobs,
  lockfileSha256,
  now = Date.now(),
}) {
  try {
    const { repository, runAttempt, runId, sha } = context;
    if (
      typeof lockfileSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(lockfileSha256) ||
      typeof repository !== 'string' ||
      !repositoryPattern.test(repository) ||
      !isSha(sha) ||
      typeof runId !== 'string' ||
      !idPattern.test(runId) ||
      typeof runAttempt !== 'string' ||
      !idPattern.test(runAttempt)
    ) {
      unproven('the publish run context is incomplete');
    }
    if (
      !Number.isSafeInteger(expectedIntegrationJobs) ||
      expectedIntegrationJobs < 1
    ) {
      unproven('the checked-out integration matrix could not be counted');
    }

    const publishCommit = await api(`/repos/${repository}/git/commits/${sha}`);
    const tree = treeOf(publishCommit);
    const parents =
      isObject(publishCommit) && isList(publishCommit.parents)
        ? publishCommit.parents
        : [];
    const [base, merged] = parents;
    if (
      parents.length !== 2 ||
      !isObject(base) ||
      !isSha(base.sha) ||
      !isObject(merged) ||
      !isSha(merged.sha)
    ) {
      unproven(
        `publish commit ${sha} is not a pull request merge commit, so no pull request run can have tested its tree`,
      );
    }
    const head = merged.sha;

    const workflow = await api(
      `/repos/${repository}/actions/workflows/integration-test.yml`,
    );
    if (
      !isObject(workflow) ||
      workflow.path !== integrationWorkflowPath ||
      !isId(workflow.id)
    ) {
      unproven('the Integration Test workflow could not be identified');
    }
    const runsPath = `/repos/${repository}/actions/workflows/${workflow.id}/runs`;
    const headRuns = await listRuns(
      api,
      `${runsPath}?head_sha=${head}`,
      `pull request head ${head}`,
    );
    if (headRuns.length === 0) {
      unproven(`no Integration Test run tested pull request head ${head}`);
    }
    // The merged head's runs name its pull request and branch. The branch
    // listing then also covers the pull request's earlier heads.
    /** @type {Set<string>} */
    const pullRefs = new Set();
    /** @type {Set<unknown>} */
    const branches = new Set();
    for (const run of headRuns) {
      const tested = testedCommitOf(run, repository);
      if (tested === null) {
        unproven(
          `Integration Test run ${run.id} of ${head} does not record which commit it tested`,
        );
      }
      pullRefs.add(tested.ref);
      branches.add(run.head_branch);
    }
    const [pullRef] = pullRefs;
    const [branch] = branches;
    if (
      pullRef === undefined ||
      pullRefs.size !== 1 ||
      branches.size !== 1 ||
      typeof branch !== 'string' ||
      branch === ''
    ) {
      unproven(
        `the Integration Test runs of ${head} do not name one pull request branch`,
      );
    }
    const runs = new Map(headRuns.map(run => [run.id, run]));
    for (const run of await listRuns(
      api,
      `${runsPath}?event=pull_request&branch=${encodeURIComponent(branch)}`,
      `branch ${branch}`,
    )) {
      runs.set(run.id, run);
    }

    /** @type {Map<string, string>} */
    const trees = new Map();
    const sameTree = [];
    for (const run of runs.values()) {
      const tested = testedCommitOf(run, repository);
      if (tested === null) {
        unproven(
          `Integration Test run ${run.id} of branch ${branch} does not record which commit it tested`,
        );
      }
      // The same branch name may have served an earlier pull request.
      if (tested.ref !== pullRef) continue;
      if (!trees.has(tested.sha)) {
        const testedCommit = await api(
          `/repos/${repository}/git/commits/${tested.sha}`,
        );
        trees.set(tested.sha, treeOf(testedCommit));
      }
      if (trees.get(tested.sha) === tree) sameTree.push({ run, tested });
    }
    if (sameTree.length === 0) {
      unproven(`no Integration Test run of ${pullRef} tested tree ${tree}`);
    }
    for (const { run } of sameTree) {
      if (
        !isObject(run.repository) ||
        run.repository.full_name !== repository ||
        !isObject(run.head_repository) ||
        run.head_repository.full_name !== repository ||
        run.event !== 'pull_request' ||
        run.path !== integrationWorkflowPath ||
        run.workflow_id !== workflow.id
      ) {
        unproven(
          `Integration Test run ${run.id} on this tree is not a pull_request run of this repository's integration-test.yml`,
        );
      }
      if (run.status !== 'completed' || run.conclusion !== 'success') {
        unproven(
          `Integration Test run ${run.id} on this tree is ${run.status}/${run.conclusion ?? 'none'}; the publish takes its own sample`,
        );
      }
      if (run.run_attempt !== 1) {
        unproven(
          `Integration Test run ${run.id} on this tree went green on attempt ${run.run_attempt}; a rerun is not evidence`,
        );
      }
    }
    const { run, tested } = sameTree.reduce((newest, item) =>
      item.run.id > newest.run.id ? item : newest,
    );

    // Measured at decision time: a re-run of this publish keeps its
    // created_at, so the run's own timestamps would let old evidence pass.
    const evidenceStarted =
      typeof run.run_started_at === 'string'
        ? Date.parse(run.run_started_at)
        : NaN;
    if (!Number.isFinite(now) || !Number.isFinite(evidenceStarted)) {
      unproven('run times are unknown');
    }
    const age = now - evidenceStarted;
    if (age < 0 || age > maxEvidenceAgeMs) {
      unproven(
        `Integration Test run ${run.id} started ${Math.round(age / 3_600_000)} h before this check; the limit is 24 h`,
      );
    }

    const jobs = await api(
      `/repos/${repository}/actions/runs/${run.id}/attempts/1/jobs?per_page=100`,
    );
    if (
      !isObject(jobs) ||
      !isList(jobs.jobs) ||
      jobs.total_count !== jobs.jobs.length ||
      jobs.jobs.length === 0
    ) {
      unproven(
        `the jobs of Integration Test run ${run.id} could not be listed`,
      );
    }
    let integrationJobs = 0;
    let toolchainJobs = 0;
    for (const job of jobs.jobs) {
      if (!isObject(job) || typeof job.name !== 'string')
        unproven('invalid job');
      const name = job.name;
      if (job.status !== 'completed' || job.run_attempt !== 1) {
        unproven(`job ${name} of run ${run.id} did not complete on attempt 1`);
      }
      if (name === 'toolchain / Verify official Effect tsrs') {
        if (job.conclusion !== 'success')
          unproven(`job ${name} of run ${run.id} is ${job.conclusion}`);
        toolchainJobs += 1;
      } else if (name.startsWith(integrationJobPrefix)) {
        if (job.conclusion !== 'success') {
          unproven(`job ${name} of run ${run.id} is ${job.conclusion}`);
        }
        integrationJobs += 1;
      } else {
        unproven(`run ${run.id} has an unexpected job ${name}`);
      }
    }
    if (toolchainJobs !== 1 || integrationJobs !== expectedIntegrationJobs) {
      unproven(
        `run ${run.id} ran ${integrationJobs} of ${expectedIntegrationJobs} integration jobs and ${toolchainJobs} toolchain jobs`,
      );
    }

    const caches = await api(
      `/repos/${repository}/actions/caches?ref=${encodeURIComponent(tested.ref)}&per_page=1`,
    );
    if (!isObject(caches)) unproven('cache listing is unknown');
    if (caches.total_count !== 0) {
      unproven(
        `${tested.ref} holds ${caches.total_count ?? 'unknown'} cache entries; the reused run could have restored a pull-request-scoped build`,
      );
    }

    return {
      decision: 'reuse',
      reason: `pull request run ${run.id} attempt 1 tested this exact tree, and no run of ${pullRef} on it failed or was rerun`,
      evidence: {
        runId: String(run.id),
        runAttempt: '1',
        testedCommit: tested.sha,
        tree,
        url: `${context.serverUrl}/${repository}/actions/runs/${run.id}`,
        lockfileSha256,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      decision: 'run',
      reason:
        error instanceof Unproven
          ? message
          : `the evidence check failed (${message})`,
      evidence: null,
    };
  }
}

/**
 * @param {{apiUrl: string, token: string, fetchImpl?: typeof fetch}} options
 * @returns {GithubApi}
 */
export function createGithubApi({ apiUrl, token, fetchImpl = fetch }) {
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
  };
  /** @type {GithubApi} */
  const api = async pathname => {
    const response = await fetchImpl(`${apiUrl}${pathname}`, { headers });
    if (!response.ok) {
      throw new Error(`GET ${pathname} returned ${response.status}`);
    }
    return response.json();
  };
  return api;
}

/** @param {Selection} selection */
export function renderOutputs(selection) {
  const evidence = selection.evidence;
  const reason = selection.reason.replace(/[\r\n]+/gu, ' ');
  return [
    `decision=${selection.decision}`,
    `reason=${reason}`,
    `run_id=${evidence?.runId ?? ''}`,
    `run_attempt=${evidence?.runAttempt ?? ''}`,
    `tested_commit=${evidence?.testedCommit ?? ''}`,
    `tree=${evidence?.tree ?? ''}`,
    `url=${evidence?.url ?? ''}`,
    `lockfile_sha256=${evidence?.lockfileSha256 ?? ''}`,
  ].join('\n');
}

/** @param {Selection} selection */
export function renderSummary(selection) {
  if (selection.decision === 'reuse') {
    const evidence = selection.evidence;
    return [
      '## Integration reused',
      '',
      `Integration reused from [run ${evidence.runId}](${evidence.url}) attempt ${evidence.runAttempt}, tested commit \`${evidence.testedCommit}\`, tree \`${evidence.tree}\` = this commit's tree, lockfile sha256 \`${evidence.lockfileSha256}\`. This publish does not run the integration suites again.`,
      '',
    ].join('\n');
  }
  return [
    '## Integration runs in this publish',
    '',
    `No reusable Integration Test run: ${selection.reason}.`,
    '',
  ].join('\n');
}

/** @param {string[]} argv @param {NodeJS.ProcessEnv} env */
async function main(argv, env) {
  if (argv[0] !== 'select' || argv.length !== 1) {
    throw new Error('usage: integration-evidence.mjs select');
  }
  const {
    GH_TOKEN,
    GITHUB_API_URL,
    GITHUB_OUTPUT,
    GITHUB_REPOSITORY,
    GITHUB_RUN_ATTEMPT,
    GITHUB_RUN_ID,
    GITHUB_SERVER_URL,
    GITHUB_SHA,
    GITHUB_STEP_SUMMARY,
    GITHUB_TOKEN,
  } = env;
  const token =
    GH_TOKEN !== undefined && GH_TOKEN !== '' ? GH_TOKEN : GITHUB_TOKEN;
  if (token === undefined || token === '')
    throw new Error('GH_TOKEN is required');
  const repository = GITHUB_REPOSITORY;
  const api = createGithubApi({
    apiUrl:
      GITHUB_API_URL !== undefined && GITHUB_API_URL !== ''
        ? GITHUB_API_URL
        : 'https://api.github.com',
    token,
  });
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  const selection = await selectIntegrationEvidence({
    api,
    context: {
      repository,
      runAttempt: GITHUB_RUN_ATTEMPT,
      runId: GITHUB_RUN_ID,
      serverUrl:
        GITHUB_SERVER_URL !== undefined && GITHUB_SERVER_URL !== ''
          ? GITHUB_SERVER_URL
          : 'https://github.com',
      sha: GITHUB_SHA,
    },
    expectedIntegrationJobs: countIntegrationMatrixJobs(
      fs.readFileSync(path.join(repoRoot, integrationWorkflowPath), 'utf8'),
    ),
    lockfileSha256: createHash('sha256')
      .update(fs.readFileSync(path.join(repoRoot, 'pnpm-lock.yaml')))
      .digest('hex'),
  });
  const outputs = renderOutputs(selection);
  console.log(outputs);
  if (GITHUB_OUTPUT !== undefined && GITHUB_OUTPUT !== '')
    fs.appendFileSync(GITHUB_OUTPUT, `${outputs}\n`);
  if (GITHUB_STEP_SUMMARY !== undefined && GITHUB_STEP_SUMMARY !== '') {
    fs.appendFileSync(GITHUB_STEP_SUMMARY, renderSummary(selection));
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2), process.env).catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
