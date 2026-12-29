import { spawn } from 'node:child_process';

/** @typedef {{cwd?: string | undefined, env?: NodeJS.ProcessEnv, maxBuffer?: number, timeout?: number}} CommandOptions */

/** Own only subprocess groups created by this scope. Lifecycle cleanup remains
 * outside its abort signal so registrations can always be released.
 * @param {{signal?: AbortSignal}} [options]
 */
export function createAdmissionProcessScope({ signal } = {}) {
  const controller = new AbortController();
  const interrupted = () =>
    controller.abort(
      signal?.reason ?? new Error('Solid admission interrupted'),
    );
  signal?.addEventListener('abort', interrupted, { once: true });
  if (signal?.aborted === true) interrupted();
  /** @type {Set<{admissionStop: () => Promise<void>}>} */
  const children = new Set();
  const handlers = new Map();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () =>
      controller.abort(new Error(`Solid admission interrupted by ${signal}`));
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  /**
   * @param {string} command
   * @param {string[]} args
   * @param {CommandOptions} [options]
   */
  function start(
    command,
    args,
    { cwd, env = process.env, maxBuffer = 8 * 1024 * 1024 } = {},
  ) {
    controller.signal.throwIfAborted();
    const child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    let stdout = '';
    let stderr = '';
    /** @type {Error | undefined} */
    let failure;
    /** @type {Promise<void> | undefined} */
    let stopped;
    /** @type {Promise<number | null | undefined>} */
    const completion = new Promise(resolve => {
      child.once('error', error => {
        failure = error;
        resolve(undefined);
      });
      child.once('close', resolve);
    });
    /** @param {NodeJS.Signals} signal */
    const terminate = signal => {
      if (child.pid === undefined || child.pid === 0) return;
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if (
          !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
        )
          throw error;
      }
    };
    /** @returns {Promise<void>} */
    const stop = () =>
      (stopped ??= (async () => {
        controller.signal.removeEventListener('abort', interrupted);
        terminate('SIGTERM');
        const hardStop = setTimeout(() => terminate('SIGKILL'), 2_000);
        try {
          await completion;
        } finally {
          clearTimeout(hardStop);
          terminate('SIGKILL');
          children.delete(owned);
        }
      })());
    const interrupted = () => {
      void stop().catch(() => {});
    };
    controller.signal.addEventListener('abort', interrupted, { once: true });
    /** @type {[import("node:stream").Readable, string][]} */
    const streams = [
      [child.stdout, 'stdout'],
      [child.stderr, 'stderr'],
    ];
    for (const [stream, type] of streams) {
      stream.on('data', bytes => {
        output = `${output}${bytes}`.slice(-8192);
        if (failure !== undefined) return;
        if (type === 'stdout') stdout += bytes;
        else stderr += bytes;
        if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxBuffer) {
          failure = new Error(
            `Solid admission command exceeded output limit: ${command}`,
          );
          void stop().catch(() => {});
        }
      });
    }
    const owned = Object.assign(child, {
      output: () => output,
      admissionCompletion: completion,
      admissionStop: stop,
      admissionResult: () => ({ stdout, stderr, failure }),
    });
    children.add(owned);
    if (controller.signal.aborted) interrupted();
    return owned;
  }

  /**
   * @param {string} command
   * @param {string[]} args
   * @param {CommandOptions} [options]
   */
  async function execute(command, args, options = {}) {
    const timeoutMs = options.timeout ?? 120_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000)
      throw new Error('Solid admission command timeout must be bounded');
    const child = start(command, args, options);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void child.admissionStop().catch(() => {});
    }, timeoutMs);
    try {
      await child.admissionCompletion;
      controller.signal.throwIfAborted();
      const result = child.admissionResult();
      if (result.failure !== undefined) throw result.failure;
      if (timedOut || child.exitCode !== 0) {
        const error = new Error(
          `Solid admission command failed (${timedOut ? 'timeout' : (child.exitCode ?? child.signalCode)}): ${command}\n${child.output()}`,
        );
        Object.assign(error, { stdout: result.stdout, stderr: result.stderr });
        throw error;
      }
      return { stdout: result.stdout, stderr: result.stderr };
    } finally {
      clearTimeout(timer);
      await child.admissionStop();
    }
  }

  return {
    signal: controller.signal,
    start,
    execute,
    /** @param {ReturnType<typeof start>} child */
    stop: child => child.admissionStop(),
    async dispose() {
      const results = await Promise.allSettled(
        [...children].map(child => child.admissionStop()),
      );
      signal?.removeEventListener('abort', interrupted);
      for (const [signal, handler] of handlers)
        process.removeListener(signal, handler);
      const failures = results
        .filter(result => result.status === 'rejected')
        .map(result => result.reason);
      if (failures.length > 0)
        throw new AggregateError(
          failures,
          'Solid admission subprocess cleanup failed',
        );
    },
  };
}
