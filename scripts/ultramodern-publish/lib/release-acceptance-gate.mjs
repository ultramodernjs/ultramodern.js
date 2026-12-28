// Consumer: publish-security in publish-bleedingdev.yml, through
// `workflow.mjs assert-previous-release-settled`. A live cohort reaches npm in
// its own run; its published checks run in accept-bleedingdev-release.yml,
// whose last job writes the GitHub release `ultramodern-v<version>` and only
// after every check passed. So the cohort npm serves at `latest` is accepted
// exactly when that release exists. Until then a new live cohort would move
// `latest` under its checks, which can then never pass again, so it may not
// start. The only other way out is the runbook's rollback: deprecating the
// broken cohort declares it withdrawn.
// No dependency install precedes publish-security: node built-ins only.
import { execFileSync } from 'node:child_process';

// The cohort member reject-published-source also anchors on.
const anchorPackage = '@bleedingdev/modern-js-ultramodern-create';
const acceptanceWorkflowPath =
  '.github/workflows/accept-bleedingdev-release.yml';
/**
 * @typedef {{id: number | string, path: string, head_branch: string, event: string, status: string, conclusion: string | null, created_at: string}} AcceptanceRun
 * @typedef {(url: string, init: RequestInit) => Promise<{status: number, ok: boolean, json?: () => Promise<unknown>}>} RegistryFetch
 */

/** @param {string} version */
export const releaseTag = version => `ultramodern-v${version}`;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {unknown} run @returns {run is AcceptanceRun} */
const isAcceptanceRun = run =>
  isRecord(run) &&
  (typeof run['id'] === 'number' || typeof run['id'] === 'string') &&
  typeof run['created_at'] === 'string' &&
  typeof run['status'] === 'string' &&
  (run['conclusion'] === null || typeof run['conclusion'] === 'string') &&
  run['path'] === acceptanceWorkflowPath &&
  run['head_branch'] === 'main-ultramodern' &&
  run['event'] === 'workflow_dispatch';

// Returns { status: 'clear' | 'withdrawn' | 'blocked', message }. `withdrawn`
// lets the cohort start and must be reported as an error; `blocked` refuses it.
/**
 * @param {{acceptanceRuns: () => unknown[], packument: unknown, releaseFor: (tag: string) => unknown, repository: string, serverUrl?: string | undefined}} options
 * @returns {{status: 'clear' | 'withdrawn' | 'blocked', message: string}}
 */
export function assessPreviousReleaseAcceptance({
  acceptanceRuns,
  packument,
  releaseFor,
  repository,
  serverUrl = 'https://github.com',
}) {
  const tags = isRecord(packument) ? packument['dist-tags'] : undefined;
  const version = isRecord(tags) ? tags['latest'] : undefined;
  if (
    packument !== null &&
    (!isRecord(tags) ||
      (version !== undefined &&
        (typeof version !== 'string' || version === '')))
  ) {
    throw new Error('Invalid registry dist-tags');
  }
  if (typeof version !== 'string') {
    return {
      status: 'clear',
      message: `${anchorPackage} has no live cohort at latest.`,
    };
  }
  const tag = releaseTag(version);
  const release = releaseFor(tag);
  if (isRecord(release) && release['tag_name'] === tag) {
    return {
      status: 'clear',
      message: `Live cohort ${version} was accepted: ${serverUrl}/${repository}/releases/tag/${tag}.`,
    };
  }
  const versions = isRecord(packument) ? packument['versions'] : undefined;
  const cohort = isRecord(versions) ? versions[version] : undefined;
  const deprecated = isRecord(cohort) ? cohort['deprecated'] : undefined;
  if (typeof deprecated === 'string' && deprecated !== '') {
    return {
      status: 'withdrawn',
      message: `Live cohort ${version} was never accepted (no release ${tag}) and was withdrawn by deprecation: "${deprecated}". This cohort replaces it.`,
    };
  }
  /** @param {AcceptanceRun} run */
  const runUrl = run => `${serverUrl}/${repository}/actions/runs/${run.id}`;
  const runs = acceptanceRuns()
    .filter(isAcceptanceRun)
    .sort(
      (left, right) =>
        Date.parse(right.created_at) - Date.parse(left.created_at),
    );
  const running = runs.find(run => run.status !== 'completed');
  const remedy =
    running !== undefined
      ? `Its published acceptance ${runUrl(running)} is still ${running.status}; dispatch this cohort again once it is green.`
      : `${
          runs[0] !== undefined
            ? `The newest published acceptance ${runUrl(runs[0])} concluded ${runs[0].conclusion}. `
            : ''
        }Re-run or re-dispatch the acceptance of the publish run that published ${version} (ROLLBACK-RUNBOOK.md section 5). If that cohort is broken, deprecate it (section 3) instead.`;
  return {
    status: 'blocked',
    message: `Live cohort ${version} has no release ${tag}, so nothing has accepted it yet. ${remedy}`,
  };
}

/** @param {string} endpoint @returns {unknown} */
function ghApi(endpoint) {
  try {
    return JSON.parse(
      execFileSync('gh', ['api', endpoint], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  } catch (error) {
    const stderr =
      error instanceof Error && 'stderr' in error
        ? String(error.stderr ?? '')
        : '';
    if (/HTTP 404/u.test(stderr)) return null;
    process.stderr.write(stderr);
    throw error;
  }
}

// The origin copy (`?write=true`): the CDN copy can trail a fresh `latest` or
// a fresh deprecation by minutes.
/** @param {RegistryFetch} fetchImpl */
async function readAnchorPackument(fetchImpl) {
  const response = await fetchImpl(
    `https://registry.npmjs.org/${encodeURIComponent(anchorPackage)}?write=true`,
    { cache: 'no-store', headers: { accept: 'application/json' } },
  );
  if (response.status === 404) return null;
  if (!response.ok || response.json === undefined) {
    throw new Error(
      `${anchorPackage} registry metadata returned HTTP ${response.status}`,
    );
  }
  const metadata = await response.json();
  if (!isRecord(metadata)) throw new Error('Invalid registry metadata');
  return metadata;
}

/** @param {NodeJS.ProcessEnv} env @param {{api?: typeof ghApi, fetchImpl?: RegistryFetch}} [options] */
export async function readPreviousReleaseAcceptance(
  env,
  { api = ghApi, fetchImpl = globalThis.fetch } = {},
) {
  const repository = env['GITHUB_REPOSITORY'];
  if (repository === undefined || repository === '')
    throw new Error('GITHUB_REPOSITORY is required');
  return assessPreviousReleaseAcceptance({
    acceptanceRuns: () => {
      const response = api(
        `repos/${repository}/actions/workflows/accept-bleedingdev-release.yml/runs?branch=main-ultramodern&event=workflow_dispatch&per_page=100`,
      );
      return isRecord(response) && Array.isArray(response['workflow_runs'])
        ? response['workflow_runs']
        : [];
    },
    packument: await readAnchorPackument(fetchImpl),
    releaseFor: tag => api(`repos/${repository}/releases/tags/${tag}`),
    repository,
    serverUrl: env['GITHUB_SERVER_URL'],
  });
}
