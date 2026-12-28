import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertBrowserSocketPath,
  createBrowserTemporary,
  usesHostedBrowserTemporary,
} from './browser-temporary.mjs';

/** @type {[NodeJS.Platform, number][]} */
const socketLimits = [
  ['linux', 108],
  ['darwin', 104],
];
for (const [platform, limit] of socketLimits)
  test(`${platform} checks the complete Chromium socket path in bytes including its terminator`, () => {
    const suffix = '/org.chromium.Chromium.XXXXXX/SingletonSocket';
    assertBrowserSocketPath(
      `/${'a'.repeat(limit - Buffer.byteLength(suffix) - 2)}`,
      platform,
    );
    assert.throws(
      () =>
        assertBrowserSocketPath(
          `/${'a'.repeat(limit - Buffer.byteLength(suffix) - 1)}`,
          platform,
        ),
      /socket budget/u,
    );
    assert.throws(
      () => assertBrowserSocketPath(`/${'é'.repeat(40)}`, platform),
      /socket budget/u,
    );
    assertBrowserSocketPath('/home/runner/work/_temp/b-ABCDEF', platform);
    assert.throws(
      () =>
        assertBrowserSocketPath(
          '/home/runner/work/_temp/renderer-features-sHt1aV/feature-dev-refresh',
          platform,
        ),
      /socket budget/u,
    );
  });

/** @param {import('node:test').TestContext} t */
function root(t) {
  const directory = fs.realpathSync(
    fs.mkdtempSync(
      path.join(process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(), 'bt-'),
    ),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {string} directory @param {string} cleanupOwner */
function jobLease(directory, cleanupOwner) {
  const stat = fs.lstatSync(directory);
  return {
    provider: 'github-actions',
    assurance: 'runner-environment-asserted',
    attested: false,
    lifecycle: 'hosted-job-temporary-directory',
    root: directory,
    repository: 'owner/repo',
    repositoryId: '1234',
    runId: '2345',
    runAttempt: '1',
    job: 'browser-temporary',
    sourceRevision: 'a'.repeat(40),
    workflowRef: 'owner/repo/.github/workflows/native.yml@refs/pull/1/merge',
    workflowRevision: 'b'.repeat(40),
    eventPath: path.join(directory, 'event.json'),
    rootIdentity: { device: stat.dev, inode: stat.ino, uid: stat.uid },
    cleanupOwner,
  };
}

test('hosted browser temp is a fresh direct job child with validated lease and isolated child environment', t => {
  const workRoot = root(t);
  const env = {
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_TEMP: workRoot,
    TMPDIR: '/unrelated',
  };
  /** @type {Parameters<typeof import('../../../scripts/ultramodern-production-readiness/react-rsc-worker-proof/lifecycle.mjs').validateRunnerJobLease>[]} */
  const validations = [];
  const temporary = createBrowserTemporary(
    { workRoot: '/long/feature/root', env, platform: 'win32' },
    {
      validateJobLease(options, context) {
        validations.push([options, context]);
        return jobLease(workRoot, 'github-hosted-runner');
      },
    },
  );
  assert.equal(path.dirname(temporary.directory), workRoot);
  assert.equal(validations.length, 1);
  const validation = validations[0];
  assert(validation !== undefined);
  assert.equal(validation[0].workDir, temporary.directory);
  assert.equal(validation[0].ownerPid, process.pid);
  assert.equal(validation[1]?.env, env);
  assert.deepEqual(temporary.env, {
    TMPDIR: temporary.directory,
    TMP: temporary.directory,
    TEMP: temporary.directory,
  });
  assert.equal(env.TMPDIR, '/unrelated');
  fs.writeFileSync(path.join(temporary.directory, 'owned-profile'), 'profile');
  temporary.cleanup();
  assert.equal(fs.existsSync(temporary.directory), false);
});

test('invalid hosted lease retires only its newly created child', t => {
  const workRoot = root(t);
  fs.writeFileSync(path.join(workRoot, 'foreign'), 'preserve');
  const failure = new Error('invalid job lease');
  assert.throws(
    () =>
      createBrowserTemporary(
        {
          workRoot,
          env: {
            GITHUB_ACTIONS: 'true',
            RUNNER_ENVIRONMENT: 'github-hosted',
            RUNNER_TEMP: workRoot,
          },
          platform: 'win32',
        },
        {
          validateJobLease() {
            throw failure;
          },
        },
      ),
    error => error === failure,
  );
  assert.deepEqual(fs.readdirSync(workRoot), ['foreign']);
});

test('local browser temp stays inside the proof and refuses replaced directories', t => {
  const workRoot = root(t);
  const temporary = createBrowserTemporary({
    workRoot,
    env: {},
    platform: 'win32',
  });
  assert.equal(path.dirname(temporary.directory), workRoot);
  const original = `${temporary.directory}-original`;
  fs.renameSync(temporary.directory, original);
  fs.mkdirSync(temporary.directory);
  fs.writeFileSync(path.join(temporary.directory, 'foreign'), 'preserve');
  assert.throws(() => temporary.cleanup(), /inode changed/u);
  assert.equal(
    fs.readFileSync(path.join(temporary.directory, 'foreign'), 'utf8'),
    'preserve',
  );
});

test('only hosted Linux proof invocations use the Linux job temporary lease', () => {
  const env = {
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_OS: 'Linux',
  };
  assert.equal(usesHostedBrowserTemporary(env, 'linux'), true);
  assert.equal(
    usesHostedBrowserTemporary(
      {
        ...env,
        RUNNER_ENVIRONMENT: 'self-hosted',
        RUNNER_NAME: 'depot-control-123',
      },
      'linux',
    ),
    true,
  );
  /** @type {[NodeJS.Platform, string][]} */
  const unsupported = [
    ['darwin', 'macOS'],
    ['win32', 'Windows'],
    ['linux', 'macOS'],
  ];
  for (const [platform, runnerOS] of unsupported)
    assert.equal(
      usesHostedBrowserTemporary({ ...env, RUNNER_OS: runnerOS }, platform),
      false,
    );
  assert.equal(
    usesHostedBrowserTemporary(
      { ...env, RUNNER_ENVIRONMENT: 'self-hosted' },
      'linux',
    ),
    false,
  );
  assert.equal(
    usesHostedBrowserTemporary({ ...env, GITHUB_ACTIONS: 'false' }, 'linux'),
    false,
  );
});

test('Depot browser borrows the short job root instead of the long feature directory', t => {
  const jobRoot = root(t);
  const workRoot = path.join(
    jobRoot,
    'renderer-features',
    'feature-prebuilt-worker',
  );
  fs.mkdirSync(workRoot, { recursive: true });
  const env = {
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'self-hosted',
    RUNNER_NAME: 'depot-control-123',
    RUNNER_TEMP: jobRoot,
  };
  let validated = false;
  const temporary = createBrowserTemporary(
    { workRoot, env, platform: 'win32' },
    {
      validateJobLease(options, context) {
        assert.equal(path.dirname(options.workDir), jobRoot);
        assert.equal(context?.env, env);
        validated = true;
        return jobLease(jobRoot, 'depot-runner');
      },
    },
  );
  assert.equal(validated, true);
  assert.equal(path.dirname(temporary.directory), jobRoot);
  assert.equal(temporary.lease?.cleanupOwner, 'depot-runner');
  temporary.cleanup();
  assert(fs.existsSync(workRoot));
});
