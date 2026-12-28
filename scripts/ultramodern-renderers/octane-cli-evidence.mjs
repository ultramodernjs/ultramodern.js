import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isSupportedHostedJob } from './hosted-job.mjs';

const appKey = 'ULTRAMODERN_OCTANE_EVIDENCE_APP';
const logKey = 'ULTRAMODERN_OCTANE_EVIDENCE_LOG';
/** @param {unknown} error */
const errorInfo = error => ({
  name:
    error !== null &&
    typeof error === 'object' &&
    'name' in error &&
    typeof error.name === 'string'
      ? error.name
      : 'Error',
  message:
    error !== null &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : String(error),
});

/** Only the public Octane command inherits this; unrelated children stay inert.
 * @param {string} appRoot @param {string} logPrefix @param {NodeJS.ProcessEnv} [env] */
export function octaneTypecheckEvidenceEnv(
  appRoot,
  logPrefix,
  env = process.env,
) {
  if (!isSupportedHostedJob(env)) return env;
  if (!path.isAbsolute(appRoot) || !path.isAbsolute(logPrefix))
    throw new Error(
      'Octane evidence requires absolute app and retained log paths',
    );
  const relative = path.relative(appRoot, logPrefix);
  if (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    throw new Error('Octane evidence must outlive disposable app cleanup');
  const { NODE_OPTIONS } = env;
  const preload = new URL('./octane-cli-preload.mjs', import.meta.url).href;
  return {
    ...env,
    [appKey]: appRoot,
    [logKey]: logPrefix,
    NODE_OPTIONS:
      `${NODE_OPTIONS ?? ''} --import=${JSON.stringify(preload)}`.trim(),
  };
}

/** Production never imports or invokes the checker here. */
export async function installOctaneCliEvidence() {
  const env = process.env;
  if (
    !isSupportedHostedJob(env) ||
    env[appKey] === undefined ||
    env[appKey] === '' ||
    env[logKey] === undefined ||
    env[logKey] === ''
  )
    return;
  // pnpm and all other children must not resolve packages, import tsrs or hook.
  if (
    process.argv[1] === undefined ||
    path.basename(process.argv[1]) !== 'octane-tsc.mjs'
  )
    return;
  /** @type {string|undefined} */
  let log;
  /** @type {{dispose():void}|undefined} */
  let activeObserver;
  /** @type {import('./octane-projection-repro.mjs').Projection|undefined} */
  let projection;
  let ownsLog = false;
  try {
    const appRoot = fs.realpathSync(env[appKey]);
    const prefix = path.resolve(env[logKey]);
    const relative = path.relative(appRoot, prefix);
    if (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      return;
    const request = createRequire(path.join(appRoot, 'package.json'));
    // This manifest is explicitly exported by the installed renderer.
    const manifest = fs.realpathSync(
      request.resolve('@modern-js/renderer-octane/package.json'),
    );
    const bin = fs.realpathSync(
      path.join(path.dirname(manifest), 'bin/octane-tsc.mjs'),
    );
    if (fs.realpathSync(process.argv[1]) !== bin) return;
    log = `${prefix}.${process.pid}.log`;
    const {
      octaneProjectionResult,
      observeOctaneProjection,
      replayOctaneProjection,
    } = await import('./octane-projection-repro.mjs');
    const result = octaneProjectionResult();
    projection = result;
    result.captureOrigin = 'original-public-cli';
    result.command = {
      pid: process.pid,
      ppid: process.ppid,
      executable: process.execPath,
      argv: [...process.argv],
      cwd: process.cwd(),
      installedBin: bin,
      appRoot,
    };
    /** @type {{status:'observing'|'closed',exitCode?:number}} */
    const original = { status: 'observing' };
    result.original = original;
    result.proofGaps[0] =
      'Observed the original public CLI invocation; hooks/source observation may themselves perturb native history.';
    const rendererRequire = createRequire(manifest);
    const modules = {
      ...(await import(
        pathToFileURL(rendererRequire.resolve('tsrs/sync')).href
      )),
      ...(await import(pathToFileURL(rendererRequire.resolve('tsrs/fs')).href)),
    };
    const observer = observeOctaneProjection(modules.API, result, {
      failureOnly: true,
      onClose() {
        original.status = 'closed';
      },
    });
    activeObserver = observer;
    let finished = false;
    process.once('exit', code => {
      if (finished) return;
      finished = true;
      observer.dispose();
      original.exitCode = code;
      result.replay.proofGap =
        'Process exited without beforeExit; no replay was attempted.';
      write(result);
    });
    process.once('beforeExit', async () => {
      if (finished) return;
      finished = true;
      const exitCode = process.exitCode;
      try {
        observer.dispose();
        original.exitCode = Number(exitCode ?? 0);
        // Retain the original witness even if later native replay aborts.
        write(result);
        if (original.status !== 'closed')
          result.captureError ??= {
            message: 'Original API close was not observed',
          };
        if (
          result.captures[0]?.graph !== undefined &&
          result.captureError === undefined &&
          result.closeError === undefined
        ) {
          // In particular, resolver --version must NOT precede the real check.
          const { captureResolvedOctaneCompilerInputs } = await import(
            './octane-compiler-inputs.mjs'
          );
          result.inputs = await captureResolvedOctaneCompilerInputs(appRoot);
          replayOctaneProjection(
            appRoot,
            { ...modules, inputs: result.inputs },
            result,
          );
        }
      } catch (error) {
        result.captureError = errorInfo(error);
      } finally {
        process.exitCode = exitCode;
        write(result);
      }
    });
  } catch (error) {
    activeObserver?.dispose();
    write({
      ...(projection ?? {
        captureOrigin: 'original-public-cli',
        pid: process.pid,
      }),
      captureError: errorInfo(error),
    });
  }
  /** @param {unknown} result */
  function write(result) {
    if (log === undefined) return;
    try {
      // The parent owns this retained directory. No app/source writes.
      fs.writeFileSync(log, `${JSON.stringify(result, null, 2)}\n`, {
        flag: ownsLog ? 'w' : 'wx',
      });
      ownsLog = true;
    } catch {
      // Evidence failure cannot replace the public CLI's output or status.
    }
  }
}
