import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateRunnerJobLease } from '../../../scripts/ultramodern-production-readiness/react-rsc-worker-proof/lifecycle.mjs';
import { isSupportedHostedJob } from '../../../scripts/ultramodern-renderers/hosted-job.mjs';

/** @typedef {Record<string, string | undefined>} RunnerEnv */
/** @param {RunnerEnv} [env] */
export function usesHostedBrowserTemporary(
  env = process.env,
  platform = process.platform,
) {
  return (
    platform === 'linux' &&
    env['RUNNER_OS'] === 'Linux' &&
    isSupportedHostedJob(env)
  );
}

/** @param {string} directory */
export function assertBrowserSocketPath(
  directory,
  platform = process.platform,
) {
  const limit =
    platform === 'linux' ? 108 : platform === 'darwin' ? 104 : undefined;
  if (limit !== undefined)
    assert(
      Buffer.byteLength(
        path.join(directory, 'org.chromium.Chromium.XXXXXX', 'SingletonSocket'),
      ) < limit,
      `Browser temporary directory exceeds the ${limit}-byte Unix socket budget`,
    );
}

/** Only browser children borrow this short, separately witnessed job directory.
 * @param {{workRoot: string, env?: RunnerEnv, platform?: NodeJS.Platform}} input
 */
export function createBrowserTemporary(
  { workRoot, env = process.env, platform = process.platform },
  { validateJobLease = validateRunnerJobLease } = {},
) {
  const hosted = isSupportedHostedJob(env);
  const root = hosted ? env['RUNNER_TEMP'] : workRoot;
  assert(
    typeof root === 'string' && root.length > 0,
    'Missing browser temporary root',
  );
  const base = fs.realpathSync(root);
  const directory = fs.mkdtempSync(path.join(base, 'b-'));
  const identity = fs.lstatSync(directory);
  let lease;
  try {
    assertBrowserSocketPath(directory, platform);
    if (hosted)
      lease = validateJobLease(
        { workDir: directory, ownerPid: process.pid },
        { env, platform },
      );
  } catch (error) {
    fs.rmSync(directory, { recursive: true });
    throw error;
  }
  return {
    directory,
    lease,
    env: { TMPDIR: directory, TMP: directory, TEMP: directory },
    cleanup() {
      const current = fs.lstatSync(directory);
      assert(
        current.isDirectory() && !current.isSymbolicLink(),
        'Browser temporary directory was replaced',
      );
      assert.equal(
        fs.realpathSync(directory),
        directory,
        'Browser temporary directory must remain physical',
      );
      assert.equal(
        current.dev,
        identity.dev,
        'Browser temporary device changed',
      );
      assert.equal(
        current.ino,
        identity.ino,
        'Browser temporary inode changed',
      );
      assert.equal(
        current.uid,
        identity.uid,
        'Browser temporary owner changed',
      );
      fs.rmSync(directory, { recursive: true });
    },
  };
}
