// Consumer: publish-security's previous-cohort gate in publish-bleedingdev.yml.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessPreviousReleaseAcceptance,
  readPreviousReleaseAcceptance,
} from '../lib/release-acceptance-gate.mjs';

const repository = 'ultramodernjs/ultramodern.js';
const version = '3.11.3-ultramodern.8';
/** @param {string} [deprecated] */
const packument = deprecated => ({
  'dist-tags': { latest: version },
  versions: { [version]: deprecated === undefined ? {} : { deprecated } },
});
/** @param {string} status @param {string | null} conclusion @param {{id?: number, path?: string, head_branch?: string, event?: string, created_at?: string}} [overrides] */
const acceptance = (status, conclusion, overrides = {}) => ({
  id: 900,
  path: '.github/workflows/accept-bleedingdev-release.yml',
  head_branch: 'main-ultramodern',
  event: 'workflow_dispatch',
  status,
  conclusion,
  created_at: '2026-11-17T12:00:00Z',
  ...overrides,
});

/** @param {{npm?: {"dist-tags": {latest?: string}, versions?: ReturnType<typeof packument>["versions"]}, releases?: string[], acceptanceRuns?: ReturnType<typeof acceptance>[]}} [options] */
function assess({
  npm = packument(),
  releases = [],
  acceptanceRuns = [],
} = {}) {
  return assessPreviousReleaseAcceptance({
    acceptanceRuns: () => acceptanceRuns,
    packument: npm,
    releaseFor: tag => (releases.includes(tag) ? { tag_name: tag } : null),
    repository,
  });
}

test('the cohort at latest is accepted exactly when its release record exists', () => {
  assert.equal(
    assess({ releases: [`ultramodern-v${version}`] }).status,
    'clear',
  );
  assert.equal(assess({ npm: { 'dist-tags': {} } }).status, 'clear');
  // An older cohort's release never stands in for the one at latest.
  assert.equal(
    assess({ releases: ['ultramodern-v3.11.3-ultramodern.7'] }).status,
    'blocked',
  );
});

test('a cohort without a release record blocks whatever its acceptance did', () => {
  const green = assess({
    acceptanceRuns: [acceptance('completed', 'success')],
  });
  assert.equal(green.status, 'blocked');
  assert.match(green.message, /runs\/900 concluded success/u);
  const never = assess();
  assert.equal(never.status, 'blocked');
  assert.match(never.message, /section 5/u);
});

test('a queued owner acceptance takes priority over a newer completed run', () => {
  const result = assess({
    acceptanceRuns: [
      acceptance('completed', 'failure', { id: 901 }),
      acceptance('queued', null, { created_at: '2026-11-17T11:00:00Z' }),
    ],
  });
  assert.equal(result.status, 'blocked');
  assert.match(result.message, /runs\/900 is still queued/u);
});

test('runs that are not owner acceptances on main never describe the cohort', () => {
  const result = assess({
    acceptanceRuns: [
      acceptance('in_progress', null, { id: 901, head_branch: 'other' }),
      acceptance('in_progress', null, { id: 902, event: 'push' }),
      acceptance('in_progress', null, {
        id: 903,
        path: '.github/workflows/x.yml',
      }),
      acceptance('completed', 'cancelled', {
        id: 905,
        created_at: '2026-11-17T10:00:00Z',
      }),
      acceptance('completed', 'failure', {
        id: 904,
        created_at: '2026-11-17T11:00:00Z',
      }),
    ],
  });
  assert.equal(result.status, 'blocked');
  assert.match(result.message, /runs\/904 concluded failure/u);
});

test('only deprecating the unaccepted cohort lets a corrected one replace it', () => {
  const result = assess({ npm: packument('Deprecated: use .9') });
  assert.equal(result.status, 'withdrawn');
  assert.match(result.message, /never accepted/u);
  assert.equal(assess({ npm: packument('') }).status, 'blocked');
});

test('the gate reports active owner acceptance for the cohort at npm origin', async () => {
  const result = await readPreviousReleaseAcceptance(
    { GITHUB_REPOSITORY: repository },
    {
      api: endpoint => {
        const [route, query] = endpoint.split('?');
        if (
          route === `repos/${repository}/releases/tags/ultramodern-v${version}`
        )
          return null;
        assert.equal(
          route,
          `repos/${repository}/actions/workflows/accept-bleedingdev-release.yml/runs`,
        );
        const params = new URLSearchParams(query);
        assert.equal(params.get('branch'), 'main-ultramodern');
        assert.equal(params.get('event'), 'workflow_dispatch');
        return { workflow_runs: [acceptance('in_progress', null)] };
      },
      fetchImpl: async url => {
        const origin = new URL(url);
        assert.equal(origin.origin, 'https://registry.npmjs.org');
        assert.equal(
          decodeURIComponent(origin.pathname),
          '/@bleedingdev/modern-js-ultramodern-create',
        );
        assert.equal(origin.searchParams.get('write'), 'true');
        return { ok: true, status: 200, json: async () => packument() };
      },
    },
  );
  assert.equal(result.status, 'blocked');
  assert.match(result.message, /runs\/900 is still in_progress/u);
});

test('only a missing npm package clears the gate on registry errors', async () => {
  /** @param {number} status */
  const read = status =>
    readPreviousReleaseAcceptance(
      { GITHUB_REPOSITORY: repository },
      { fetchImpl: async () => ({ ok: false, status }), api: () => null },
    );
  assert.equal((await read(404)).status, 'clear');
  await assert.rejects(read(503), /HTTP 503/u);
});
