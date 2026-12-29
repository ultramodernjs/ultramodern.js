/**
 * Shared process and server lifecycle helpers for fork-owned script runners.
 */
const { spawnSync } = require('node:child_process');

/**
 * @typedef {Readonly<Record<string, string | undefined>>} EnvOverrides
 * @typedef {{ command: string, args?: string[], cwd?: string, env?: NodeJS.ProcessEnv, id?: string }} CommandEntry
 * @typedef {CommandEntry & { args: string[], cwd: string }} NormalizedCommand
 * @typedef {NormalizedCommand & { status: 'planned' | 'passed' | 'failed', exitCode: number, durationMs: number, signal?: NodeJS.Signals | null, processStatus?: number | null, error?: Error }} CommandResult
 */
const completeProcessEnvs = new WeakSet();

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {EnvOverrides} overrides
 */
function applyProcessEnvOverrides(env, overrides) {
  for (const [name, value] of Object.entries(overrides)) {
    const normalizedName = name.toLowerCase();
    for (const inheritedName of Object.keys(env)) {
      if (inheritedName.toLowerCase() === normalizedName) {
        delete env[inheritedName];
      }
    }
    if (value === undefined) {
      // Undefined is an explicit inherited-variable scrub, not a child value.
      continue;
    }
    env[name] = value;
  }
  return env;
}

/** @param {EnvOverrides} overrides */
function createProcessEnv(overrides = {}) {
  const env = applyProcessEnvOverrides({ ...process.env }, {
    FORCE_COLOR: '0',
  });
  applyProcessEnvOverrides(env, overrides);
  completeProcessEnvs.add(env);
  return env;
}

// Env for git commands that must operate on the repository at their `cwd`.
// Inherited GIT_* variables (git hooks export GIT_DIR and GIT_INDEX_FILE,
// callers may export GIT_CONFIG_*) would redirect or reconfigure them.
/** @param {EnvOverrides} overrides */
function createRepositoryGitEnv(overrides = {}) {
  return createProcessEnv({
    ...Object.fromEntries(
      Object.keys(process.env)
        .filter(name => name.toUpperCase().startsWith('GIT_'))
        .map(name => [name, undefined]),
    ),
    ...overrides,
  });
}

/**
 * @param {NodeJS.WritableStream} stream
 * @param {string} message
 * @returns {Promise<void>}
 */
function writeStream(stream, message) {
  return new Promise((resolve, reject) => {
    stream.write(message, error => (error != null ? reject(error) : resolve()));
  });
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string | URL, env?: NodeJS.ProcessEnv | undefined, encoding?: BufferEncoding, stdio?: import('node:child_process').StdioOptions | undefined, maxBuffer?: number }} options
 */
function runCommand(command, args = [], options = {}) {
  if (typeof command !== 'string' || command.length === 0) {
    throw new Error('Command must be a non-empty string');
  }
  if (!Array.isArray(args)) {
    throw new Error('Command args must be an array');
  }

  const startedAt = Date.now();
  // Complete environments may contain deliberate removals. Normalize their
  // current entries without inheriting the scrubbed names a second time.
  let env;
  if (options.env !== undefined && completeProcessEnvs.has(options.env)) {
    env = { ...options.env };
    applyProcessEnvOverrides(env, env);
  } else {
    env = createProcessEnv(options.env ?? {});
  }
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env,
    encoding: options.encoding || 'utf8',
    stdio: options.stdio || 'inherit',
    ...(options.maxBuffer === undefined
      ? {}
      : { maxBuffer: options.maxBuffer }),
  });

  return {
    command,
    args,
    processStatus: result.status,
    exitCode: result.error !== undefined ? 1 : (result.status ?? 1),
    signal: result.signal,
    error: result.error,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    durationMs: Date.now() - startedAt,
  };
}

/**
 * @param {CommandEntry | string[]} entry
 * @param {string | undefined} fallbackCwd
 */
function normalizeCommandEntry(entry, fallbackCwd) {
  /** @type {Omit<CommandEntry, "command"> & { command: string | undefined }} */
  const item = Array.isArray(entry)
    ? { command: entry[0], args: entry.slice(1) }
    : entry;
  if (item == null || typeof item.command !== 'string' || item.command.length === 0) {
    throw new Error('Command entry must include a command string');
  }
  if (item.args !== undefined && !Array.isArray(item.args)) {
    throw new Error('Command entry args must be an array');
  }
  return {
    ...item,
    command: item.command,
    args: item.args || [],
    cwd: item.cwd || fallbackCwd || process.cwd(),
  };
}

/**
 * @param {(CommandEntry | string[])[]} commands
 * @param {{ cwd?: string, dryRun?: boolean, onCommandStart?: (item: NormalizedCommand) => void, stdio?: import('node:child_process').StdioOptions, includeProcessStatus?: boolean, includeErrors?: boolean, continueOnError?: boolean }} options
 */
function runCommandList(commands, options = {}) {
  /** @type {CommandResult[]} */
  const results = [];
  for (const entry of commands) {
    const item = normalizeCommandEntry(entry, options.cwd);
    if (options.dryRun === true) {
      results.push({
        ...item,
        status: 'planned',
        exitCode: 0,
        durationMs: 0,
      });
      continue;
    }

    if (typeof options.onCommandStart === 'function') {
      options.onCommandStart(item);
    }

    const result = runCommand(item.command, item.args, {
      cwd: item.cwd,
      env: item.env,
      stdio: options.stdio,
    });
    const passed = result.exitCode === 0 && result.error === undefined;
    /** @type {CommandResult} */
    const itemResult = {
      ...item,
      status: passed ? 'passed' : 'failed',
      exitCode: result.exitCode,
      signal: result.signal,
      durationMs: result.durationMs,
    };
    if (options.includeProcessStatus === true) {
      itemResult.processStatus = result.processStatus;
    }
    if (options.includeErrors === true && result.error !== undefined) {
      itemResult.error = result.error;
    }
    results.push(itemResult);

    if (!passed && options.continueOnError !== true) {
      break;
    }
  }
  return results;
}

/**
 * @param {import('node:child_process').ChildProcess} child
 * @param {NodeJS.Signals | number} signal
 */
function killChild(child, signal) {
  if (process.platform !== 'win32' && child.pid !== undefined && child.pid !== 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to direct child kill.
    }
  }
  child.kill(signal);
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
  createProcessEnv,
  createRepositoryGitEnv,
  killChild,
  runCommand,
  runCommandList,
  sleep,
  writeStream,
};
