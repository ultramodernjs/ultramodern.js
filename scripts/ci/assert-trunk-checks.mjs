import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const branch = 'main-ultramodern';
export const requiredJobs = {
  'boundary-anti-patterns.yml': ['boundary-anti-pattern-checks'],
  'check-dependencies.yml': ['check'],
  'integration-test.yml': ['Linux', 'Windows'].flatMap(os =>
    [
      ...Array.from({ length: 6 }, (_, index) => `framework ${index + 1}/6`),
      'framework-generator-bff',
      'framework-generator-workspace',
      'rstest-adapter',
      ...(os === 'Linux' ? ['utils'] : []),
    ].map(shard => `integration-${os} (${shard})`),
  ),
  'lint-Linux.yml': ['lint-linux'],
  'native-compatibility.yml': ['native-compatibility'],
  'test-builder-e2e.yml': ['e2e-test'],
  'type-check.yml': ['type-check'],
  'ut-Linux.yml': ['ut-linux'],
  'ut-macOS.yml': ['ut-mac'],
  'ut-Windows.yml': [
    '1/2',
    '2/2',
    'generator-shell',
    'generator-workspace',
  ].map(shard => `ut-windows-shards (${shard})`),
  'workflow-security.yml': ['workflow-security'],
};

/**
 * @typedef {{id: number, path: string, head_sha: string, head_branch: string | null, event: string, status: string, conclusion: string | null}} WorkflowRun
 * @typedef {{name: string, head_sha: string, conclusion: string | null}} Job
 * @typedef {WorkflowRun | {object: {sha: string}} | {workflow_runs: WorkflowRun[], total_count: number} | {jobs: Job[], total_count: number}} GitHubResponse
 * @typedef {(path: string) => Promise<GitHubResponse>} GitHubApi
 */

// A check name on a commit is not provenance: PR, dispatch and reusable runs
// can report the same name. Only these workflows' exact trunk push counts.
/**
 * @param {GitHubApi} api
 * @param {string} sha
 */
export async function inspectPush(api, sha) {
  const query = new URLSearchParams({
    branch,
    event: 'push',
    head_sha: sha,
    per_page: '100',
  });
  const page = await api(`/actions/runs?${query}`);
  if (!('workflow_runs' in page)) throw new Error('Expected workflow runs');
  const { workflow_runs: runs, total_count: count } = page;
  if (count > runs.length)
    throw new Error('Too many workflows on this SHA to qualify it');
  const pending = await Promise.all(
    Object.entries(requiredJobs).map(async ([file, names]) => {
      const run = runs
        .filter(
          run =>
            run.path === `.github/workflows/${file}` &&
            run.head_sha === sha &&
            run.head_branch === branch &&
            run.event === 'push',
        )
        .sort((a, b) => b.id - a.id)[0];
      if (run === undefined || run.status !== 'completed') return file;
      if (run.conclusion !== 'success')
        throw new Error(`${file} concluded ${run.conclusion} for ${sha}`);
      const jobPage = await api(
        `/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
      );
      if (!('jobs' in jobPage)) throw new Error(`Expected jobs for ${file}`);
      const { jobs, total_count: jobCount } = jobPage;
      if (jobCount > jobs.length)
        throw new Error(`Too many jobs in ${file} to qualify it`);
      for (const name of names) {
        const matching = jobs.filter(job => job.name === name);
        if (
          matching.length !== 1 ||
          matching[0]?.head_sha !== sha ||
          matching[0].conclusion !== 'success'
        ) {
          throw new Error(
            `${file} did not record exactly one successful ${name} for ${sha}`,
          );
        }
      }
      return undefined;
    }),
  );
  return pending.filter(file => file !== undefined);
}

async function main() {
  const {
    GITHUB_API_URL,
    GITHUB_REPOSITORY,
    GITHUB_REF,
    GITHUB_SHA,
    GH_TOKEN,
    RECOVERY_RUN_ID,
  } = process.env;
  if (
    GITHUB_REF !== `refs/heads/${branch}` ||
    GITHUB_SHA === undefined ||
    !/^[a-f0-9]{40}$/.test(GITHUB_SHA) ||
    GH_TOKEN === undefined ||
    GH_TOKEN === ''
  ) {
    throw new Error(
      'The delivery gate requires a trunk SHA and an Actions read token',
    );
  }
  /** @type {GitHubApi} */
  const api = async path => {
    const response = await fetch(
      `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`,
      {
        headers: {
          Authorization: `Bearer ${GH_TOKEN}`,
          Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!response.ok)
      throw new Error(`GitHub returned HTTP ${response.status} for ${path}`);
    return response.json();
  };
  const shas = new Set([GITHUB_SHA]);
  if (RECOVERY_RUN_ID !== undefined && RECOVERY_RUN_ID !== '') {
    if (!/^[1-9][0-9]*$/.test(RECOVERY_RUN_ID))
      throw new Error('Invalid recovery run ID');
    const run = await api(`/actions/runs/${RECOVERY_RUN_ID}`);
    if (
      !('path' in run) ||
      run.path !== '.github/workflows/publish-bleedingdev.yml' ||
      run.head_branch !== branch ||
      run.event !== 'workflow_dispatch' ||
      !/^[a-f0-9]{40}$/.test(run.head_sha)
    ) {
      throw new Error('Recovery must name an original trunk publication run');
    }
    shas.add(run.head_sha);
  }
  const wait = process.argv[2] === '--wait-for-current-tip';
  const deadline = performance.now() + 90 * 60_000;
  do {
    if (wait) {
      const ref = await api(`/git/ref/heads/${branch}`);
      if (!('object' in ref) || ref.object.sha !== GITHUB_SHA)
        throw new Error(`${GITHUB_SHA} is no longer the trunk tip`);
    }
    const pending = (
      await Promise.all([...shas].map(sha => inspectPush(api, sha)))
    ).flat();
    if (pending.length === 0) {
      console.log(
        `All required trunk push jobs passed for ${[...shas].join(', ')}`,
      );
      return;
    }
    if (!wait || performance.now() >= deadline)
      throw new Error(
        `Missing successful trunk push runs: ${pending.join(', ')}`,
      );
    console.log(`Waiting for trunk push runs: ${pending.join(', ')}`);
    await sleep(60_000);
  } while (performance.now() <= deadline);
  throw new Error('Timed out waiting for successful trunk push runs');
}

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
