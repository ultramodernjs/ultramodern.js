import { execFileSync, fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const workerMarker = 'ULTRAMODERN_GENERATED_ENTRY_WORKER';
const probeVariable = 'ULTRAMODERN_GENERATED_ENTRY_PROBE';
const prefix = 'target-ultramodern-octane-generated-';

/**
 * @typedef {{process(): {pid: number | undefined}, wsEndpoint(): string, close(): Promise<void>}} BrowserHost
 * @typedef {{script:string, args:string[], admissionRoot:string, probeParent:string, register:(probe:string, ownerPid:number)=>Promise<unknown>, release:(probe:string)=>Promise<unknown>, launchBrowser?:()=>Promise<BrowserHost>, timeoutMs?:number, shutdownGraceMs?:number}} ControllerOptions
 * @typedef {{passed:boolean, failure?:string, cleanupFailures?:string[]}} WorkerEvidence
 */

/** @param {string} probe @param {string} probeParent */
function removeOwnedProbe(probe, probeParent) {
  if (
    path.dirname(probe) !== probeParent ||
    !path.basename(probe).startsWith(prefix)
  )
    throw new Error(
      `Refusing cleanup outside the exact owned cache leaf: ${probe}`,
    );
  fs.rmSync(probe, { recursive: true, force: true });
}

export function generatedEntryWorkerProbe() {
  return process.env[workerMarker] === '1'
    ? process.env[probeVariable]
    : undefined;
}

/** DiskGuardian release validates the original path/inode. After removal, its
 * exact-path janitor is the supported way to prune only that absent record.
 * @template T
 * @param {string} probe
 * @param {(args:string[])=>Promise<T>} execute
 */
export async function pruneRemovedGeneratedEntryArtifact(probe, execute) {
  if (fs.existsSync(probe))
    throw new Error(
      `Refusing absent-record cleanup for an existing path: ${probe}`,
    );
  if (!path.isAbsolute(probe) || !path.basename(probe).startsWith(prefix))
    throw new Error(
      `Refusing absent-record cleanup for an unowned path: ${probe}`,
    );
  return execute(['cleanup', '--apply', '--only', probe, '--no-caches']);
}

function processTable() {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat='], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
  })
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [pid, parent, group, state] = line.trim().split(/\s+/u);
      if (state === undefined) throw new Error(`Invalid process row: ${line}`);
      return {
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        state,
      };
    });
}

/** @param {number} group @param {NodeJS.Signals} signal */
function signalGroup(group, signal) {
  if (!Number.isInteger(group) || group <= 1 || group === process.pid)
    throw new Error(`Refusing an unowned process group: ${group}`);
  try {
    process.kill(-group, signal);
  } catch (error) {
    if (
      !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
    ) {
      const members = processTable().filter(entry => entry.group === group);
      if (members.every(entry => entry.state.startsWith('Z'))) return;
      throw new Error(
        `Cannot send ${signal} to owned process group ${group}: ${error instanceof Error && 'code' in error ? error.code : String(error)}; live PIDs ${members.map(entry => entry.pid).join(', ')}`,
        { cause: error },
      );
    }
  }
}

/** @param {number} milliseconds */
const delay = milliseconds =>
  new Promise(resolve => setTimeout(resolve, milliseconds));

/** @param {unknown} value @returns {value is WorkerEvidence} */
function isWorkerEvidence(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    'passed' in value &&
    typeof value.passed === 'boolean' &&
    (!('failure' in value) || typeof value.failure === 'string') &&
    (!('cleanupFailures' in value) ||
      (Array.isArray(value.cleanupFailures) &&
        value.cleanupFailures.every(item => typeof item === 'string')))
  );
}

/** The controller outlives native Rsbuild's process.exit() signal handler.
 * It owns exactly one newly allocated cache leaf and its own detached worker.
 * The native browser host belongs to the controller, including pending launch;
 * its worker only requests a connection endpoint through native IPC.
 * @param {ControllerOptions} options
 */
export async function runGeneratedEntryController({
  script,
  args,
  admissionRoot,
  probeParent,
  register,
  release,
  launchBrowser,
  timeoutMs = 600_000,
  shutdownGraceMs = 35_000,
}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000)
    throw new Error('Generated-entry timeout must be bounded.');
  if (
    !Number.isInteger(shutdownGraceMs) ||
    shutdownGraceMs <= 0 ||
    shutdownGraceMs > 60_000
  )
    throw new Error('Generated-entry shutdown grace must be bounded.');
  if (process.platform === 'win32')
    throw new Error(
      'Generated-entry process ownership requires POSIX process groups.',
    );
  const controller = new AbortController();
  /** @type {Map<NodeJS.Signals,()=>void>} */
  const handlers = new Map();
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let worker;
  /** @type {Promise<void> | undefined} */
  let completion;
  /** @type {Promise<void> | undefined} */
  let stopPromise;
  /** @type {{code:number|null, signal:NodeJS.Signals|null} | undefined} */
  let exit;
  /** @type {unknown} */
  let failure;
  /** @type {string | undefined} */
  let probe;
  let registrationAttempted = false;
  let registered = false;
  let forcedWorkerStop = false;
  /** @type {{workerEvidence?:WorkerEvidence}} */
  const received = {};
  /** @type {BrowserHost | undefined} */
  let browser;
  /** @type {Promise<void> | undefined} */
  let browserCreation;
  let output = '';
  /** @type {Set<number>} */
  const browserGroups = new Set();
  /** @type {unknown[]} */
  const cleanupFailures = [];
  /** @type {WorkerEvidence & {owningSourceProbe:boolean, packedPublicProof:boolean, cleanup?:{controllerPid:number, workerPid:number|undefined, probePath:string|undefined, registered:boolean, forcedWorkerStop:boolean, workerStopped:boolean, processOwnersStopped:boolean, browserProcessGroups:number[], probeRemoved:boolean, registrationReleased:boolean}}} */
  const evidence = {
    passed: false,
    owningSourceProbe: true,
    packedPublicProof: false,
  };
  const receipt = path.join(admissionRoot, 'generated-entry-evidence.json');
  fs.writeFileSync(
    receipt,
    `${JSON.stringify({ ...evidence, pending: true })}\n`,
  );

  // Rsbuild/Rspack's native compiler pool uses worker threads in this process.
  // Detached browser hosts belong to the controller, never to this worker.
  function hardStop() {
    if (worker?.pid === undefined) return;
    forcedWorkerStop = true;
    signalGroup(worker.pid, 'SIGKILL');
  }

  function stop() {
    if (worker === undefined || exit !== undefined) return Promise.resolve();
    const pid = worker.pid;
    if (pid === undefined)
      return completion?.catch(() => {}) ?? Promise.resolve();
    return (stopPromise ??= (async () => {
      signalGroup(pid, 'SIGTERM');
      const timer = setTimeout(() => {
        try {
          hardStop();
        } catch (error) {
          cleanupFailures.push(error);
          // Still stop the known worker group if process-table inspection failed.
          try {
            signalGroup(pid, 'SIGKILL');
          } catch (stopError) {
            cleanupFailures.push(stopError);
          }
        }
      }, shutdownGraceMs);
      try {
        await completion;
      } finally {
        clearTimeout(timer);
      }
    })());
  }

  /** @param {Error} reason */
  function interrupt(reason) {
    controller.abort(reason);
    void stop().catch(error => cleanupFailures.push(error));
  }
  /** @type {NodeJS.Signals[]} */
  const signals = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) {
    const handler = () =>
      interrupt(
        new Error(`Generated-entry admission interrupted by ${signal}`),
      );
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  const deadline = setTimeout(
    () =>
      interrupt(new Error(`Generated-entry admission exceeded ${timeoutMs}ms`)),
    timeoutMs,
  );

  async function closeProcessGroups() {
    if (worker?.pid === undefined) return;
    const groups = new Set([worker.pid, ...browserGroups]);
    for (const group of groups) signalGroup(group, 'SIGTERM');
    const alive = () =>
      processTable().filter(
        entry => groups.has(entry.group) && !entry.state.startsWith('Z'),
      );
    const until = performance.now() + 2_000;
    while (alive().length > 0 && performance.now() < until) await delay(25);
    for (const group of groups) signalGroup(group, 'SIGKILL');
    const killedUntil = performance.now() + 2_000;
    while (alive().length > 0 && performance.now() < killedUntil)
      await delay(25);
    const survivors = alive();
    if (survivors.length > 0)
      throw new Error(
        `Owned generated-entry processes survived cleanup: ${survivors.map(entry => entry.pid).join(', ')}`,
      );
  }

  async function closeBrowserHost() {
    const host = browser;
    if (host === undefined) return;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => host.close()),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Native browser host cleanup timed out.')),
            shutdownGraceMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    controller.signal.throwIfAborted();
    fs.mkdirSync(probeParent, { recursive: true });
    probe = fs.mkdtempSync(path.join(probeParent, prefix));
    registrationAttempted = true;
    await register(probe, process.pid);
    registered = true;
    controller.signal.throwIfAborted();
    const child = fork(script, args, {
      cwd: admissionRoot,
      detached: true,
      env: {
        ...process.env,
        [workerMarker]: '1',
        [probeVariable]: probe,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    worker = child;
    completion = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        exit = { code, signal };
        resolve();
      });
    });
    for (const stream of [child.stdout, child.stderr]) {
      if (stream === null) throw new Error('Missing worker output pipe.');
      stream.on('data', bytes => {
        output = `${output}${bytes}`.slice(-8_192);
        process.stdout.write(bytes);
      });
    }
    child.on('message', message => {
      if (
        typeof message !== 'object' ||
        message === null ||
        !('type' in message)
      )
        return;
      if (message.type === 'generated-entry-request-browser') {
        if (launchBrowser === undefined || browserCreation !== undefined) {
          interrupt(
            new Error(
              'Worker requested an unavailable or duplicate browser host.',
            ),
          );
          return;
        }
        browserCreation = Promise.resolve()
          .then(launchBrowser)
          .then(created => {
            browser = created;
            const pid = created.process().pid;
            if (
              pid === undefined ||
              !Number.isInteger(pid) ||
              pid <= 1 ||
              pid === process.pid ||
              pid === child.pid
            )
              throw new Error(
                'Native browser host returned an invalid owner PID.',
              );
            browserGroups.add(pid);
            if (!controller.signal.aborted && child.connected)
              child.send(
                {
                  type: 'generated-entry-browser-ready',
                  endpoint: created.wsEndpoint(),
                },
                error => {
                  if (error != null && exit === undefined) interrupt(error);
                },
              );
          });
        void browserCreation.catch(interrupt);
      } else if (message?.type === 'generated-entry-evidence') {
        if ('evidence' in message && isWorkerEvidence(message.evidence))
          received.workerEvidence = message.evidence;
      }
    });
    if (controller.signal.aborted) await stop();
    await completion;
    controller.signal.throwIfAborted();
    if (exit === undefined)
      throw new Error('Worker closed without exit status.');
    if (exit.code !== 0 || received.workerEvidence?.passed !== true) {
      throw new Error(
        received.workerEvidence?.failure ??
          `Generated-entry worker failed (${exit.code ?? exit.signal}).\n${output}`,
      );
    }
    Object.assign(evidence, received.workerEvidence);
  } catch (error) {
    failure = error;
    Object.assign(evidence, received.workerEvidence, {
      passed: false,
      failure: String(error),
    });
  } finally {
    clearTimeout(deadline);
    let ownersStopped = false;
    try {
      if (worker !== undefined && exit === undefined) await stop();
    } catch (error) {
      cleanupFailures.push(error);
    }
    // Creation retains ownership until the native bounded launcher settles,
    // including when a worker exits before its browser endpoint is delivered.
    await browserCreation?.catch(() => {});
    try {
      await closeBrowserHost();
    } catch (error) {
      cleanupFailures.push(error);
    }
    try {
      await closeProcessGroups();
      ownersStopped = true;
    } catch (error) {
      cleanupFailures.push(error);
    }
    // Never remove an output tree while a native owner may still be alive.
    let probeRemoved = false;
    let registrationReleased = false;
    if (probe !== undefined && ownersStopped) {
      try {
        removeOwnedProbe(probe, probeParent);
        probeRemoved = true;
      } catch (error) {
        cleanupFailures.push(error);
      }
      if (probeRemoved && registrationAttempted) {
        try {
          await release(probe);
          registrationReleased = true;
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
    }
    for (const [signal, handler] of handlers)
      process.removeListener(signal, handler);
    if (controller.signal.aborted) {
      failure ??= controller.signal.reason;
      Object.assign(evidence, { passed: false, failure: String(failure) });
    }
    evidence.cleanup = {
      controllerPid: process.pid,
      workerPid: worker?.pid,
      probePath: probe,
      registered,
      forcedWorkerStop,
      workerStopped: worker?.pid === undefined || exit !== undefined,
      processOwnersStopped: ownersStopped,
      browserProcessGroups: [...browserGroups],
      probeRemoved,
      registrationReleased,
    };
    if (cleanupFailures.length > 0) {
      evidence.passed = false;
      evidence.cleanupFailures = [
        ...(evidence.cleanupFailures ?? []),
        ...cleanupFailures.map(String),
      ];
      failure ??= new AggregateError(
        cleanupFailures,
        'Generated-entry admission cleanup failed.',
      );
      evidence.failure ??= String(failure);
    }
    fs.writeFileSync(receipt, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify(evidence));
  }
  if (failure !== undefined) throw failure;
  return evidence;
}
