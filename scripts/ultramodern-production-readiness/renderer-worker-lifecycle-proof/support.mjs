import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { candidateFields } from './contract.mjs';

/** @param {string | Uint8Array} bytes */
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * The disk guardian this machine is configured with, or undefined when it has
 * none. This is the only place the executable is resolved.
 *
 * `DISK_GUARDIAN_ARTIFACTS` names it explicitly; otherwise it is the ordinary
 * `disk-guardian-artifacts` on PATH, the resolution
 * scripts/native-compatibility/consumer.mjs already uses. A hardcoded
 * developer path is not a resolution: it made every CI spawn of the guardian
 * an ENOENT, which is what failed clean-room acceptance twelve times.
 *
 * A configured guardian that cannot run is still a loud failure: callers spawn
 * what this returns and let the error propagate. `undefined` means there is no
 * guardian to talk to - on a runner the job's own lease owns the directory -
 * and it is the machine's state, not an opt-out.
 */
export function resolveDiskGuardian(env = process.env) {
  const configured = env['DISK_GUARDIAN_ARTIFACTS'];
  if (configured !== undefined && configured !== '') return configured;
  for (const directory of (env['PATH'] ?? '').split(path.delimiter)) {
    if (directory === '') continue;
    const candidate = path.join(directory, 'disk-guardian-artifacts');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

const guardian = resolveDiskGuardian();

/** @param {string} file */
export function sourceEvidence(file) {
  const bytes = fs.readFileSync(file);
  return {
    path: path.resolve(file),
    byteLength: bytes.length,
    sha256: sha256(bytes),
  };
}

/** @param {string} file @param {unknown} value */
export function atomicJson(file, value) {
  assert(path.isAbsolute(file));
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: 'wx',
    });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** @param {string} root @param {string} file */
export function within(root, file) {
  const relative = path.relative(root, file);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** @param {import('./contract.mjs').Candidate} value @param {import('./contract.mjs').Candidate} binding */
export function assertBinding(value, binding) {
  for (const field of candidateFields)
    assert.equal(
      value[field],
      binding[field],
      `Proof ${field} differs from the selected release`,
    );
}

/**
 * Registers a reproducible build/dependency subtree with the disk guardian when
 * it is installed. Missing guardian tooling is not an acceptance failure.
 */
const registered = new Map();

/** @param {string} directory @param {{owner:string,ownerPid:number,kind:string}} options */
export function registerArtifact(directory, { owner, ownerPid, kind }) {
  fs.mkdirSync(directory, { recursive: true });
  if (guardian === undefined) return false;
  registered.set(directory, owner);
  const result = spawnSync(
    guardian,
    [
      'register',
      directory,
      '--owner',
      owner,
      '--owner-pid',
      String(ownerPid),
      '--grace-hours',
      '24',
      '--kind',
      kind,
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  if (result.status !== 0)
    process.stderr.write(
      `[release] disk-guardian register failed for ${directory}: ${result.stderr !== '' && result.stderr != null ? result.stderr : result.stdout}\n`,
    );
  return result.status === 0;
}

/** @param {string} directory @param {string} owner */
function releaseArtifact(directory, owner) {
  registered.delete(directory);
  if (guardian === undefined) return;
  spawnSync(guardian, ['release', directory, '--owner', owner], {
    encoding: 'utf8',
    timeout: 30_000,
  });
}

/** Releases and removes an owned leaf created by one probe. */
/** @param {string} root @param {{owner?:string}} [options] */
export async function removeOwnedLeaf(root, { owner } = {}) {
  assert(path.isAbsolute(root));
  if (owner !== undefined && owner !== '') releaseArtifact(root, owner);
  fs.rmSync(root, { recursive: true, force: true });
  return { path: root, removed: !fs.existsSync(root) };
}

/** @param {number} pid */
function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH')
      return false;
    throw error;
  }
}

/** @param {Promise<unknown>} completion @param {number} duration */
async function waitBounded(completion, duration) {
  let timeout;
  try {
    return await Promise.race([
      completion,
      new Promise(resolve => {
        timeout = setTimeout(resolve, duration);
        timeout.unref();
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

/** @param {import('node:child_process').ChildProcess} child @param {Promise<unknown>} closed */
async function stopChild(child, closed, graceMs = 4000) {
  if (child.pid === undefined) return;
  if (groupAlive(child.pid)) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      if (
        !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
      )
        throw error;
    }
  }
  await waitBounded(closed, graceMs);
  if (groupAlive(child.pid)) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (
        !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
      )
        throw error;
    }
  }
  await waitBounded(closed, 2000);
  for (let count = 0; count < 20 && groupAlive(child.pid); count += 1)
    await delay(100);
  assert(
    !groupAlive(child.pid),
    `Owned process group ${child.pid} remains active`,
  );
}

/** @param {string} command @param {string[]} args @param {{cwd:string,log:string,env?:NodeJS.ProcessEnv,signal?:AbortSignal}} options */
export function launch(command, args, { cwd, log, env = process.env, signal }) {
  const descriptor = fs.openSync(log, 'wx');
  let child;
  try {
    child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      shell: false,
      stdio: ['ignore', descriptor, descriptor],
    });
  } finally {
    fs.closeSync(descriptor);
  }
  /** @type {unknown} */
  let failure;
  /** @type {Promise<{code:number|null,signal?:NodeJS.Signals|null,error?:string}>} */
  const closed = new Promise(resolve => {
    child.once('error', error => {
      failure = error;
      resolve({ code: null, error: error.message });
    });
    child.once('close', (code, exitSignal) =>
      resolve({ code, signal: exitSignal }),
    );
  });
  const abort = () => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch (error) {
        if (
          !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
        )
          failure ??= error;
      }
    }
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted === true) abort();
  return {
    child,
    closed,
    log,
    get failure() {
      return failure;
    },
    async stop() {
      try {
        await stopChild(child, closed);
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    },
  };
}
