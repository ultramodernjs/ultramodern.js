import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as yaml from 'js-yaml';

const workflows = new URL('../../../.github/workflows/', import.meta.url);
const npmOidcJobs = new Set([
  'publish-bleedingdev.yml:publish',
  'publish-bleedingdev.yml:publish-sidecars',
]);
// Both Depot native attempts lost runner capacity (32 min, 0 artifacts), so
// these three jobs, and only these, use the reviewed GitHub-hosted runner.
const nativeRendererJobs = new Set([
  'native-renderer-artifacts.yml:produce',
  'native-renderer-artifacts.yml:qualify',
  'native-renderer-artifacts.yml:release',
]);
const nativeRendererRunner = 'ubuntu-24.04';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
  assert(isMapping(value), 'Expected a workflow mapping');
  return value;
}

/** @param {unknown} value @param {string} label */
function assertRunner(value, label, { npmOidc = false } = {}) {
  assert(typeof value === 'string', `${label}: runner must be explicit`);
  if (npmOidc) {
    assert.equal(
      value,
      'ubuntu-24.04',
      `${label}: npm requires GitHub-hosted OIDC`,
    );
    return;
  }
  // Every runner this repository selects is a Depot label. A `depot-` label
  // anywhere in the expression used to be enough, which silently permitted
  // `vars.DEPOT_LINUX_RUNNER || 'ubuntu-24.04'` and the fork-isolation
  // `&& 'ubuntu-latest' ||` prefixes, so every literal in the expression is
  // checked instead: an unreachable GitHub-hosted fallback is still a job that
  // can land on different hardware.
  assert.match(
    value,
    /depot-|vars\.DEPOT_/u,
    `${label}: use Depot; every runner label in this repository is a Depot label`,
  );
  for (const [, release] of value.matchAll(/depot-ubuntu-(\d+\.\d+)/gu)) {
    assert.ok(
      Number(release) >= 24.04,
      `${label}: Ubuntu 24.04 is the minimum`,
    );
  }
  const hosted = [
    ...value.matchAll(
      /(?<![\w-])(?:ubuntu|macos|windows)-(?:latest|\d[\w.-]*)/giu,
    ),
  ].map(([literal]) => literal);
  assert.deepEqual(
    hosted,
    [],
    `${label}: ${hosted.join(', ')} is a GitHub-hosted label; use a Depot label, including in every fallback`,
  );
}

function parseWorkflows() {
  return Object.fromEntries(
    fs
      .readdirSync(workflows)
      .filter(name => /\.ya?ml$/u.test(name))
      .map(name => [
        name,
        yaml.load(fs.readFileSync(new URL(name, workflows), 'utf8')),
      ]),
  );
}

/** @param {Record<string, unknown>} job */
function runnerEntries(job) {
  const { strategy } = job;
  if (!isMapping(strategy)) return undefined;
  const { matrix } = strategy;
  return isMapping(matrix) ? matrix['include'] : undefined;
}

// Throws on the first policy violation; returns the exception jobs it admitted.
/** @param {Record<string, unknown>} parsed */
function admitRunners(parsed) {
  /** @type {Set<string>} */
  const admitted = new Set();
  for (const [name, workflow] of Object.entries(parsed)) {
    const { jobs } = mapping(workflow);
    for (const [id, raw] of Object.entries(mapping(jobs ?? {}))) {
      const job = mapping(raw);
      const label = `${name}:${id}`;
      if (typeof job['uses'] === 'string' && job['uses'].length > 0) continue;
      if (npmOidcJobs.has(label)) {
        assertRunner(job['runs-on'], label, { npmOidc: true });
        admitted.add(label);
      } else if (nativeRendererJobs.has(label)) {
        assert.equal(
          job['runs-on'],
          nativeRendererRunner,
          `${label}: reviewed native renderer runner`,
        );
        admitted.add(label);
      } else if (job['runs-on'] === '${{ matrix.runner }}') {
        const entries = runnerEntries(job);
        assert(
          Array.isArray(entries) && entries.length > 0,
          `${label}: missing runner matrix`,
        );
        for (const entry of entries)
          assertRunner(mapping(entry)['runner'], label);
      } else {
        assertRunner(job['runs-on'], label);
      }
    }
  }
  return admitted;
}

test('every regular job selects Depot except the reviewed npm and native renderer exceptions', () => {
  assert.deepEqual(
    admitRunners(parseWorkflows()),
    new Set([...npmOidcJobs, ...nativeRendererJobs]),
  );
});

test('runner exceptions admit only the exact reviewed jobs and runner', () => {
  /** @param {string} runner */
  const hosted = runner => ({ 'runs-on': runner });
  const cases = [
    {
      name: 'native-renderer-artifacts.yml',
      jobs: { produce: hosted('ubuntu-22.04') },
      message: /reviewed native renderer runner/u,
    },
    {
      name: 'native-renderer-artifacts.yml',
      jobs: { qualify: hosted('depot-ubuntu-24.04-8') },
      message: /reviewed native renderer runner/u,
    },
    {
      name: 'native-renderer-artifacts.yml',
      jobs: { release: hosted('macos-26-intel') },
      message: /reviewed native renderer runner/u,
    },
    {
      name: 'native-renderer-artifacts.yml',
      jobs: { extra: hosted('ubuntu-24.04') },
      message: /use Depot/u,
    },
    {
      name: 'ci.yml',
      jobs: { build: hosted('ubuntu-24.04') },
      message: /use Depot/u,
    },
    {
      name: 'publish-bleedingdev.yml',
      jobs: { other: hosted('ubuntu-24.04') },
      message: /use Depot/u,
    },
  ];
  for (const { name, jobs, message } of cases)
    assert.throws(() => admitRunners({ [name]: { jobs } }), message, name);
});

test('runner policy rejects the old compiler and acceptance defaults', () => {
  for (const runner of ['ubuntu-24.04', 'macos-26-intel', 'windows-latest'])
    assert.throws(() => assertRunner(runner, 'regression'), /use Depot/u);
  // A GitHub-hosted fallback behind a Depot variable is the pattern that
  // survived the first sweep, so it is a named negative control.
  for (const runner of [
    "${{ vars.DEPOT_LINUX_RUNNER || 'ubuntu-24.04' }}",
    "${{ vars.DEPOT_MACOS_RUNNER || 'macos-26' }}",
    '${{ vars.DEPOT_LINUX_RUNNER || fromJSON(vars.SELF_LINUX_LABELS || \'"ubuntu-latest"\') }}',
    "${{ github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository && 'ubuntu-latest' || vars.DEPOT_LINUX_RUNNER || 'depot-ubuntu-24.04-8' }}",
  ])
    assert.throws(
      () => assertRunner(runner, 'regression'),
      /GitHub-hosted label/u,
      runner,
    );
  assert.doesNotThrow(() => assertRunner('depot-ubuntu-24.04-arm-8', 'arm64'));
  for (const runner of [
    "${{ vars.DEPOT_LINUX_RUNNER || 'depot-ubuntu-24.04-8' }}",
    "${{ vars.DEPOT_WINDOWS_RUNNER || 'depot-windows-2025-8' }}",
    "${{ vars.DEPOT_MACOS_RUNNER || 'depot-macos-26' }}",
  ])
    assert.doesNotThrow(() => assertRunner(runner, 'owned'), runner);
});

test('Depot Linux images retain the Ubuntu 24.04 minimum', () => {
  assert.throws(
    () => assertRunner('depot-ubuntu-22.04-8', 'old'),
    /24.04 is the minimum/u,
  );
  assert.doesNotThrow(() => assertRunner('depot-ubuntu-24.04-16', 'current'));
});

test('native provider comparisons are manual-only, not automatic duplicates of required Depot-backed checks', () => {
  const native = new URL('../../../.depot/workflows/', import.meta.url);
  const files = fs.readdirSync(native).filter(file => /\.ya?ml$/u.test(file));
  assert.ok(files.length > 0);
  for (const file of files) {
    const workflow = yaml.load(fs.readFileSync(new URL(file, native), 'utf8'));
    assert.deepEqual(
      Object.keys(mapping(mapping(workflow)['on'])),
      ['workflow_dispatch'],
      file,
    );
    for (const [id, raw] of Object.entries(
      mapping(mapping(workflow)['jobs']),
    )) {
      const job = mapping(raw);
      if (job['runs-on'] === `\${{ matrix.runner }}`) {
        const entries = runnerEntries(job);
        assert(Array.isArray(entries));
        for (const entry of entries)
          assertRunner(mapping(entry)['runner'], `${file}:${id}`);
      } else {
        assertRunner(job['runs-on'], `${file}:${id}`);
      }
    }
  }
});
