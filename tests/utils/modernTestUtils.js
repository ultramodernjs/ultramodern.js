const crypto = require('node:crypto');
const path = require('path');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { spawn } = require('cross-spawn');
const treeKill = require('tree-kill');
const {
  leasePort,
  testPortRange,
} = require('../../scripts/ultramodern-production-readiness/renderer-mf-lifecycle-proof/port-lease.mjs');
const { launchOptions } = require('./launchOptions');

/**
 * @typedef {{ packageDir: string, packageJson: { main?: string, exports?: Record<string, string | { node?: { require?: string }, default?: string }> } }} WorkspacePackage
 * @typedef {{ cwd?: string, env?: Record<string, string | number | boolean | undefined>, stdout?: boolean, stderr?: boolean }} ProcessOptions
 * @typedef {ProcessOptions & {
 *   modernBin?: string, requiredWorkspacePackages?: readonly string[],
 *   rejectOnCompileError?: boolean, modernServe?: boolean,
 *   onStdout?: (message: string) => void, onStderr?: (message: string) => void,
 *   spawnOptions?: import('node:child_process').SpawnOptions,
 *   instance?: (child: import('node:child_process').ChildProcess) => void,
 *   marker?: RegExp, cmd?: string
 * }} ModernOptions
 * @typedef {ProcessOptions & { command?: string, waitMessage?: RegExp }} TaskOptions
 * @typedef {import('node:child_process').ChildProcess & {pid: number}} RunningChild
 */

/** @param {unknown} error */
function errorCode(error) {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

/** @param {ProcessOptions['env']} overrides */
function commandEnvironment(overrides) {
  const env = { ...process.env };
  for (const [name, value] of Object.entries(overrides ?? {})) {
    env[name] = value === undefined ? undefined : String(value);
  }
  return env;
}

/**
 * @param {import('node:child_process').ChildProcess} child
 * @returns {child is RunningChild}
 */
function hasPid(child) {
  return typeof child.pid === 'number';
}

const kRepoRoot = path.join(__dirname, '../..');
const kTestsRoot = path.join(__dirname, '..');
const kModernAppTools = path.join(
  __dirname,
  '../node_modules/@modern-js/app-tools/bin/modern.js',
);
const kWorkspaceSearchRoots = [
  path.join(kRepoRoot, 'packages'),
  path.join(kRepoRoot, 'tests'),
];
const kPortAllocatorLockPollInterval = 200;
const kPortAllocatorLockStaleAge = 10 * 60 * 1000;
const kGlobPatternCharacters = ['*', '?', '[', '{'];
const kTestPortAllocatorKey = `${kTestsRoot}#test-port-allocator`;
const kTestPortStatePath = path.join(
  os.tmpdir(),
  `modernjs-test-port-${crypto
    .createHash('sha1')
    .update(kRepoRoot)
    .digest('hex')}.json`,
);
// Port claims (port-lease.mjs) stay below this band, so getPort never probes
// or returns a port a claimer owns.
const { start: kTestPortRangeStart, end: kTestPortRangeEnd } = testPortRange;

/** @param {string} packageDir */
function resolvePortAllocatorLockDir(packageDir) {
  const digest = crypto
    .createHash('sha1')
    .update(path.resolve(packageDir))
    .digest('hex');

  return path.join(os.tmpdir(), `modernjs-port-allocator-${digest}.lock`);
}

/** @param {string} packageDir */
async function acquirePortAllocatorLock(packageDir) {
  const lockDir = resolvePortAllocatorLockDir(packageDir);

  while (true) {
    try {
      await fs.promises.mkdir(lockDir);
      await fs.promises.writeFile(
        path.join(lockDir, 'owner.json'),
        JSON.stringify({
          pid: process.pid,
          packageDir: path.resolve(packageDir),
          acquiredAt: new Date().toISOString(),
        }),
      );

      return async () => {
        await fs.promises.rm(lockDir, { recursive: true, force: true });
      };
    } catch (error) {
      // Windows reports EPERM or EACCES while another process is still
      // removing the same directory: the lock is being released, so wait.
      const releasing =
        process.platform === 'win32' &&
        (errorCode(error) === 'EPERM' || errorCode(error) === 'EACCES');
      if (releasing) {
        await sleep(kPortAllocatorLockPollInterval);
        continue;
      }
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }

      try {
        const stat = await fs.promises.stat(lockDir);
        if (Date.now() - stat.mtimeMs > kPortAllocatorLockStaleAge) {
          await fs.promises.rm(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }

      await sleep(kPortAllocatorLockPollInterval);
    }
  }
}

/**
 * @param {number} port
 * @param {number} [timeoutMs]
 */
async function waitForTcpServer(port, timeoutMs = 10_000) {
  const numericPort = Number(port);
  const deadline = performance.now() + timeoutMs;
  let lastError;

  while (performance.now() < deadline) {
    try {
      await new Promise((resolve, reject) => {
        const socket = net.createConnection({
          host: '127.0.0.1',
          port: numericPort,
        });

        socket.once('connect', () => {
          socket.end();
          resolve(undefined);
        });
        socket.once('error', reject);
        socket.setTimeout(500, () => {
          socket.destroy(
            new Error(`Timed out connecting to 127.0.0.1:${numericPort}`),
          );
        });
      });
      return;
    } catch (error) {
      lastError = error;
      await sleep(50);
    }
  }

  const error = new Error(
    `Dev server did not accept TCP connections on 127.0.0.1:${numericPort} within ${timeoutMs}ms`,
  );
  error.cause = lastError;
  throw error;
}

/**
 * @param {unknown} configuredPort
 * @param {string} output
 */
function resolveReadyPort(configuredPort, output) {
  const numericPort = Number(configuredPort);
  const localUrl = output.match(
    /> Local:\s+(?:\x1b\[[0-9;]*m)*https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/i,
  );
  const detectedPort = Number(localUrl?.[1]);
  if (Number.isInteger(detectedPort) && detectedPort > 0) {
    if (
      Number.isInteger(numericPort) &&
      numericPort > 0 &&
      numericPort !== detectedPort
    ) {
      throw new Error(
        `Modern.js requested port ${numericPort} but started on ${detectedPort}`,
      );
    }
    return detectedPort;
  }

  if (Number.isInteger(numericPort) && numericPort > 0) {
    return numericPort;
  }

  throw new Error('Dev server reported readiness without a usable local port');
}

/**
 * @param {string} packageName
 * @returns {WorkspacePackage}
 */
function resolveWorkspacePackageInfo(packageName) {
  try {
    const resolvedEntryPath = require.resolve(packageName, {
      paths: [kTestsRoot],
    });
    let packageDir = fs.realpathSync(path.dirname(resolvedEntryPath));
    let packageJsonPath = path.join(packageDir, 'package.json');

    while (!fs.existsSync(packageJsonPath)) {
      const parentDir = path.dirname(packageDir);
      if (parentDir === packageDir) {
        throw new Error(`Failed to locate package.json for ${packageName}`);
      }
      packageDir = parentDir;
      packageJsonPath = path.join(packageDir, 'package.json');
    }

    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

    return {
      packageDir,
      packageJson,
    };
  } catch (error) {
    if (errorCode(error) !== 'MODULE_NOT_FOUND') {
      throw error;
    }
  }

  for (const searchRoot of kWorkspaceSearchRoots) {
    const found = findWorkspacePackageInfo(packageName, searchRoot);
    if (found !== null) {
      return found;
    }
  }

  throw new Error(`Failed to resolve workspace package ${packageName}`);
}

/**
 * @param {string} packageName
 * @param {string} currentDir
 * @returns {WorkspacePackage | null}
 */
function findWorkspacePackageInfo(packageName, currentDir) {
  if (!fs.existsSync(currentDir)) {
    return null;
  }

  const entries = fs.readdirSync(currentDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name.startsWith('.')
    ) {
      continue;
    }

    const entryPath = path.join(currentDir, entry.name);
    const packageJsonPath = path.join(entryPath, 'package.json');

    if (fs.existsSync(packageJsonPath)) {
      const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      if (packageJson.name === packageName) {
        return {
          packageDir: entryPath,
          packageJson,
        };
      }
    }

    const nested = findWorkspacePackageInfo(packageName, entryPath);
    if (nested !== null) {
      return nested;
    }
  }

  return null;
}

/**
 * @param {string} packageDir
 * @param {WorkspacePackage['packageJson']} packageJson
 */
function resolvePackageDistEntry(packageDir, packageJson) {
  if (packageJson.main != null && packageJson.main !== '') {
    return path.join(packageDir, packageJson.main);
  }

  const rootExport = packageJson.exports?.['.'];
  if (typeof rootExport === 'string') {
    return path.join(packageDir, rootExport);
  }
  if (rootExport?.node?.require != null && rootExport?.node?.require !== '') {
    return path.join(packageDir, rootExport.node.require);
  }
  if (rootExport?.default != null && rootExport?.default !== '') {
    return path.join(packageDir, rootExport.default);
  }

  return path.join(packageDir, 'dist/cjs/index.js');
}

/** @param {string} value */
function hasGlobPattern(value) {
  return kGlobPatternCharacters.some(character => value.includes(character));
}

/**
 * @param {string} packageDir
 * @param {unknown} exportValue
 * @param {string[]} entries
 */
function collectExportDistEntries(packageDir, exportValue, entries) {
  if (typeof exportValue === 'string') {
    if (exportValue.startsWith('./dist/') && !exportValue.includes('/types/')) {
      const entryPath = path.join(packageDir, exportValue);
      if (!hasGlobPattern(exportValue)) {
        entries.push(entryPath);
      } else {
        const matches = fs
          .globSync(entryPath)
          .filter(match => fs.statSync(match).isFile())
          .sort();
        entries.push(...(matches.length > 0 ? matches : [entryPath]));
      }
    }
    return;
  }

  if (exportValue === null || typeof exportValue !== 'object') {
    return;
  }

  for (const [condition, conditionValue] of Object.entries(exportValue)) {
    if (condition === 'types') {
      continue;
    }
    collectExportDistEntries(packageDir, conditionValue, entries);
  }
}

/**
 * @param {string} packageDir
 * @param {{exports?: unknown, [key: string]: unknown}} packageJson
 */
function resolveRequiredPackageDistEntries(packageDir, packageJson) {
  /** @type {string[]} */
  const entries = [];
  collectExportDistEntries(packageDir, packageJson.exports, entries);

  return [...new Set(entries)];
}

// Build-completeness probe: refuse to spawn a modern command against a dist
// tree that is missing required entries (e.g. a half-restored nx cache or an
// interrupted rebuild). Failing here produces an actionable error instead of
// an opaque ERR_MODULE_NOT_FOUND from a loader thread inside the child.
/** @param {readonly string[]} [packageNames] */
function assertWorkspacePackagesBuildComplete(packageNames = []) {
  const missingEntries = [];

  for (const packageName of packageNames) {
    const { packageDir, packageJson } =
      resolveWorkspacePackageInfo(packageName);
    const requiredEntries = new Set([
      resolvePackageDistEntry(packageDir, packageJson),
      ...resolveRequiredPackageDistEntries(packageDir, packageJson),
    ]);

    for (const entry of requiredEntries) {
      if (!fs.existsSync(entry)) {
        missingEntries.push(`${packageName}: ${entry}`);
      }
    }
  }

  if (missingEntries.length > 0) {
    throw new Error(
      'Workspace dist tree is incomplete; refusing to spawn a modern command ' +
        'against a half-written tree.\n' +
        `Missing files:\n  ${missingEntries.join('\n  ')}\n` +
        'Rebuild the packages above with `pnpm --filter <pkg> build` ' +
        '(or re-run `pnpm run prepare-build`) and retry.',
    );
  }
}

/**
 * @param {readonly string[]} argv
 * @param {ModernOptions} [options]
 * @returns {Promise<{code: number | null, stdout: string, stderr?: string}>}
 */
function runModernCommand(argv, options = {}) {
  const { cwd, rejectOnCompileError = true } = options;
  const cmd = argv[0];
  const env = commandEnvironment(options.env);

  const commandPromise = new Promise((resolve, reject) => {
    const launch = async () => {
      assertWorkspacePackagesBuildComplete(options.requiredWorkspacePackages);

      const instance = spawn(
        process.execPath,
        [options.modernBin ?? kModernAppTools, ...argv],
        {
          ...options.spawnOptions,
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      if (typeof options.instance === 'function') {
        options.instance(instance);
      }

      let stderrOutput = '';
      instance.stderr.on('data', chunk => {
        stderrOutput += chunk;
      });

      let stdoutOutput = '';
      instance.stdout.on('data', async chunk => {
        let { marker } = options;
        if (cmd === 'deploy') {
          marker = /end deploy!/i;
        }
        stdoutOutput += chunk;
        const message = chunk.toString();

        const compileErrorMarker = /Compile error/i;

        if (
          cmd === 'build' &&
          rejectOnCompileError &&
          compileErrorMarker.test(message)
        ) {
          reject(new Error(message));
        }

        if (marker?.test(stdoutOutput) === true) {
          resolve({
            code: 0,
            stdout: stdoutOutput,
          });
          await killApp(instance);
        }
      });

      instance.on('close', code => {
        resolve({
          code,
          stdout: stdoutOutput,
          stderr: stderrOutput,
        });
      });

      instance.on('error', err => {
        Object.assign(err, { stdout: stdoutOutput, stderr: stderrOutput });
        reject(err);
      });
    };

    launch().catch(reject);
  });

  return commandPromise;
}

/**
 * @overload
 * @param {readonly string[]} argv
 * @param {false} [stdOut]
 * @param {ModernOptions} [options]
 * @returns {Promise<RunningChild>}
 */
/**
 * @overload
 * @param {readonly string[]} argv
 * @param {true} stdOut
 * @param {ModernOptions} [options]
 * @returns {Promise<string>}
 */
/**
 * @overload
 * @param {readonly string[]} argv
 * @param {boolean | undefined} [stdOut]
 * @param {ModernOptions} [options]
 * @returns {Promise<RunningChild | string>}
 */
/**
 * @param {readonly string[]} argv
 * @param {boolean} [stdOut]
 * @param {ModernOptions} [options]
 * @returns {Promise<RunningChild | string>}
 */
function runModernCommandDev(argv, stdOut, options = {}) {
  const { cwd, rejectOnCompileError = true } = options;
  const env = commandEnvironment(options.env);

  const commandPromise = new Promise((resolve, reject) => {
    const launch = async () => {
      assertWorkspacePackagesBuildComplete(options.requiredWorkspacePackages);
      const instance = spawn(
        process.execPath,
        [options.modernBin ?? kModernAppTools, ...argv],
        {
          cwd,
          env,
        },
      );
      let didResolve = false;
      let readinessStarted = false;
      let stdoutOutput = '';
      let stderrOutput = '';
      let closed = false;

      /** @param {unknown} error */
      function failStartup(error) {
        if (didResolve) return;
        didResolve = true;
        clearBootupTimer();
        if (typeof error === 'object' && error !== null) {
          Object.assign(error, { stdout: stdoutOutput, stderr: stderrOutput });
        }
        // A rejected startup never returns its child to the caller. Retire it
        // here, preserving the startup failure if cleanup itself also fails.
        void (async () => {
          /** @type {NodeJS.Timeout | undefined} */
          let closeTimer;
          const childClosed = new Promise(resolve => {
            const finishClose = () => {
              clearTimeout(closeTimer);
              instance.removeListener('close', finishClose);
              resolve(undefined);
            };
            if (closed) return finishClose();
            instance.once('close', finishClose);
            closeTimer = setTimeout(finishClose, 10_000);
            closeTimer.unref?.();
          });
          try {
            if (!closed && Boolean(instance.pid)) await killApp(instance);
          } catch (cleanupError) {
            if (typeof error === 'object' && error !== null) {
              Object.assign(error, { cleanupError });
            }
          }
          await childClosed;
          reject(error);
        })();
      }

      /** @param {Buffer | string} data */
      function handleStdout(data) {
        const message = data.toString();
        stdoutOutput += message;
        const bootupMarkers = {
          dev: /> Local:/i,
          serve: /> Local:/i,
        };
        const compileErrorMarker = /Compile error/i;

        if (rejectOnCompileError && compileErrorMarker.test(message)) {
          failStartup(new Error(message));
        }

        if (
          !didResolve &&
          !readinessStarted &&
          bootupMarkers[options.modernServe === true ? 'serve' : 'dev'].test(
            message,
          )
        ) {
          readinessStarted = true;
          let readyPort;
          try {
            readyPort = resolveReadyPort(env['PORT'], stdoutOutput);
          } catch (error) {
            failStartup(error);
            return;
          }
          void waitForTcpServer(readyPort)
            .then(() => {
              if (!didResolve && hasPid(instance)) {
                didResolve = true;
                clearBootupTimer();
                resolve(stdOut === true ? message : instance);
              }
            })
            .catch(error => {
              failStartup(error);
            });
        }

        if (typeof options.onStdout === 'function') {
          options.onStdout(message);
        }

        if (stdOut !== false && options.stdout !== false) {
          process.stdout.write(message);
        }
      }

      instance.stdout.on('data', handleStdout);
      instance.stderr.on('data', data => {
        const message = data.toString();
        stderrOutput += message;

        if (typeof options.onStderr === 'function') {
          options.onStderr(message);
        }

        const compileErrorMarker = /Compile error/i;
        if (rejectOnCompileError && compileErrorMarker.test(message)) {
          failStartup(new Error(message));
        }

        if (options.stderr !== false) {
          process.stderr.write(message);
        }
      });

      // A dev/serve child that never prints its readiness marker used to hang
      // this promise forever: the suite then died on its own hook timeout with
      // no indication of which server never came up or what it had emitted.
      // Fail with that evidence instead. This does not make a failing fixture
      // pass - it makes an opaque stall readable.
      const bootupTimeoutMs = Number(
        process.env['MODERN_TEST_BOOTUP_TIMEOUT_MS'] || 240_000,
      );
      const bootupTimer = setTimeout(() => {
        if (didResolve) {
          return;
        }
        const phase = options.modernServe === true ? 'serve' : 'dev';
        const output = [stdoutOutput.trim(), stderrOutput.trim()]
          .filter(Boolean)
          .join('\n');
        const error = new Error(
          `modern ${phase} in ${cwd} produced no readiness marker within ` +
            `${bootupTimeoutMs}ms (pid ${instance.pid}).` +
            (output !== ''
              ? `\nOutput so far:\n${output}`
              : '\nIt emitted nothing.'),
        );
        failStartup(error);
      }, bootupTimeoutMs);
      bootupTimer.unref?.();
      const clearBootupTimer = () => clearTimeout(bootupTimer);

      instance.on('error', error => {
        failStartup(error);
      });

      instance.on('close', code => {
        closed = true;
        clearBootupTimer();
        instance.stdout.removeListener('data', handleStdout);
        if (!didResolve) {
          const phase = options.modernServe === true ? 'serve' : 'dev';
          const output = [stdoutOutput.trim(), stderrOutput.trim()]
            .filter(Boolean)
            .join('\n');
          const detail = output !== '' ? `\n${output}` : '';
          const exitCode = code === null ? 'unknown' : String(code);
          const error = new Error(
            `modern ${phase} exited before readiness marker with code ${exitCode}.${detail}`,
          );
          failStartup(error);
        }
      });
    };

    launch().catch(reject);
  });

  return commandPromise;
}

/**
 * @overload
 * @param {readonly string[]} argv
 * @param {false} [stdOut]
 * @param {TaskOptions} [options]
 * @returns {Promise<RunningChild>}
 */
/**
 * @overload
 * @param {readonly string[]} argv
 * @param {true} stdOut
 * @param {TaskOptions} [options]
 * @returns {Promise<string>}
 */
/**
 * @overload
 * @param {readonly string[]} argv
 * @param {boolean | undefined} [stdOut]
 * @param {TaskOptions} [options]
 * @returns {Promise<RunningChild | string>}
 */
/**
 * @param {readonly string[]} argv
 * @param {boolean} [stdOut]
 * @param {TaskOptions} [options]
 * @returns {Promise<RunningChild | string>}
 */
function runContinuousTask(argv, stdOut, options = {}) {
  const env = commandEnvironment(options.env);
  const command = options.command || process.execPath;
  const waitMessage = options.waitMessage;

  return new Promise((resolve, reject) => {
    const instance = spawn(command, argv, {
      cwd: options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let didResolve = false;
    let stdoutOutput = '';
    let stderrOutput = '';

    /** @param {string} message */
    const tryResolve = message => {
      if (didResolve || waitMessage == null) {
        return;
      }

      if (waitMessage.test(message) && hasPid(instance)) {
        didResolve = true;
        resolve(stdOut === true ? message : instance);
      }
    };

    instance.stdout.on('data', data => {
      const message = data.toString();
      stdoutOutput += message;
      tryResolve(stdoutOutput);

      if (stdOut !== false && options.stdout !== false) {
        process.stdout.write(message);
      }
    });

    instance.stderr.on('data', data => {
      const message = data.toString();
      stderrOutput += message;
      tryResolve(stderrOutput);

      if (options.stderr !== false) {
        process.stderr.write(message);
      }
    });

    instance.on('error', error => {
      Object.assign(error, { stdout: stdoutOutput, stderr: stderrOutput });
      reject(error);
    });

    instance.on('close', code => {
      if (!didResolve) {
        const output = [stdoutOutput.trim(), stderrOutput.trim()]
          .filter(Boolean)
          .join('\n');
        const detail = output !== '' ? `\n${output}` : '';
        const exitCode = code === null ? 'unknown' : String(code);
        const error = new Error(
          `Process exited before readiness marker with code ${exitCode}.${detail}`,
        );
        Object.assign(error, { stdout: stdoutOutput, stderr: stderrOutput });
        didResolve = true;
        reject(error);
      }
    });
  });
}

/**
 * A suite runs its own package or a single named app in its fixtures directory.
 * Do not let a missing fixture inherit the suite's package instead.
 * @param {string} testsDir
 * @param {string} [fixture]
 */
function resolveTestApp(testsDir, fixture) {
  if (!path.isAbsolute(testsDir) || path.basename(testsDir) !== 'tests') {
    throw new Error(`Expected an absolute tests directory: ${testsDir}`);
  }
  if (fixture !== undefined && !/^[a-zA-Z0-9][\w-]*$/u.test(fixture)) {
    throw new Error(`Expected a single fixture name: ${fixture}`);
  }
  const suite = path.dirname(testsDir);
  const app =
    fixture === undefined ? suite : path.join(suite, 'fixtures', fixture);
  const manifest = path.join(app, 'package.json');
  if (fs.statSync(manifest, { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error(`Missing test app manifest: ${manifest}`);
  }
  return app;
}

/**
 * @param {string} dir
 * @param {readonly string[]} [args]
 * @param {ModernOptions} [opts]
 */
function modernBuild(dir, args = [], opts = {}) {
  return runModernCommand(['build', ...args], {
    cwd: dir,
    stdout: true,
    stderr: true,
    ...opts,
    env: {
      NODE_ENV: 'production',
      ...(opts.env || {}),
    },
  });
}

/**
 * @param {string} dir
 * @param {string} [mode]
 * @param {ModernOptions} [opts]
 */
function modernDeploy(dir, mode = '', opts = {}) {
  return runModernCommand(['deploy', `--dir=${dir}`, `--mode=${mode}`], {
    ...opts,
    stdout: true,
    cwd: dir,
    env: {
      NODE_ENV: 'production',
      BUILD_PATH: '',
    },
    cmd: 'deploy',
  });
}

/**
 * @param {string} dir
 * @param {string | number} [port]
 * @param {ModernOptions} [opts]
 * @param {ProcessOptions['env']} [env]
 * @returns {Promise<RunningChild>}
 */
function launchApp(dir, port, opts = {}, env = {}) {
  return runModernCommandDev(['dev'], undefined, {
    ...opts,
    cwd: dir,
    env: {
      PORT: port,
      NODE_ENV: 'development',
      ...env,
      ...(opts.env || {}),
    },
  });
}

/**
 * @param {string} dir
 * @param {string | number} [port]
 * @param {ModernOptions} [opts]
 * @returns {Promise<RunningChild>}
 */
function modernServe(dir, port, opts = {}) {
  return runModernCommandDev(['serve'], undefined, {
    ...opts,
    cwd: dir,
    env: {
      PORT: port,
      NODE_ENV: 'production',
      ...(opts.env || {}),
    },
    modernServe: true,
  });
}

/** @param {number} pid */
function readLinuxProcess(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return {
      pid,
      state: fields[0],
      parent: Number(fields[1]),
      start: fields[19],
    };
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ESRCH')
      return undefined;
    throw error;
  }
}

/** @param {number} pid */
function captureLinuxProcessTree(pid) {
  const processes = fs
    .readdirSync('/proc')
    .filter(name => /^\d+$/.test(name))
    .map(name => readLinuxProcess(Number(name)))
    .filter(process => process !== undefined);
  const owned = new Set([pid]);
  let previousSize;
  do {
    previousSize = owned.size;
    for (const process of processes) {
      if (owned.has(process.parent)) owned.add(process.pid);
    }
  } while (owned.size !== previousSize);
  return processes.filter(process => owned.has(process.pid));
}

/** @param {ReturnType<typeof captureLinuxProcessTree>} processes */
async function waitForLinuxProcessTree(processes) {
  const deadline = performance.now() + 10_000;
  while (true) {
    const live = processes.filter(process => {
      const current = readLinuxProcess(process.pid);
      // start time binds the captured PID to this process, including after its
      // parent exits. A reused PID belongs to another owner and is untouched.
      return (
        current && current.start === process.start && current.state !== 'Z'
      );
    });
    if (live.length === 0) return;
    if (performance.now() >= deadline) {
      throw new Error(
        `App processes did not exit after termination: ${live.map(process => process.pid).join(', ')}`,
      );
    }
    await sleep(10);
  }
}

/** @type {(instance?: Pick<import('node:child_process').ChildProcess, 'pid'> | null, force?: boolean) => Promise<void>} */
async function killApp(instance) {
  if (instance == null) return;
  const { pid } = instance;
  if (pid === undefined) throw new Error('pid must be a number');
  const processes =
    process.platform === 'linux' ? captureLinuxProcessTree(pid) : [];
  await new Promise((resolve, reject) => {
    treeKill(pid, err => {
      if (err != null) {
        if (
          process.platform === 'win32' &&
          typeof err.message === 'string' &&
          (err.message.includes(`Access is denied`) ||
            err.message.includes(`no running instance of the task`) ||
            err.message.includes(`not found`) ||
            err.message.includes(`operation attempted is not supported`))
        ) {
          // Windows can report transient taskkill errors after the app exits.
          //
          // Command failed: taskkill /pid 6924 /T /F
          // ERROR: The process with PID 6924 (child process of PID 6736) could not be terminated.
          // Reason: There is no running instance of the task.
          return resolve(undefined);
        }
        return reject(err);
      }
      return resolve(undefined);
    });
  });
  // tree-kill acknowledges signal delivery, not process exit. Even inherited
  // pipes can close while a descendant is still completing its shutdown.
  await waitForLinuxProcessTree(processes);
}

// Callers that cannot hold a socket still need the cross-process monotonic
// allocator: released ephemeral ports can be issued to a sibling immediately.
// Lease-aware callers use leasePort instead and hold the socket until spawn.
async function getPort() {
  const releaseLock = await acquirePortAllocatorLock(kTestPortAllocatorKey);

  try {
    /** @type {number} */
    let nextPort = kTestPortRangeStart;
    try {
      const state = JSON.parse(
        await fs.promises.readFile(kTestPortStatePath, 'utf8'),
      );
      if (
        Number.isInteger(state.nextPort) &&
        state.nextPort >= kTestPortRangeStart &&
        state.nextPort <= kTestPortRangeEnd
      ) {
        nextPort = state.nextPort;
      }
    } catch {}

    const rangeSize = kTestPortRangeEnd - kTestPortRangeStart + 1;
    for (let attempt = 0; attempt < rangeSize; attempt += 1) {
      const port = nextPort;
      nextPort = port === kTestPortRangeEnd ? kTestPortRangeStart : port + 1;

      const available = await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.once('error', error => {
          if (errorCode(error) === 'EADDRINUSE') {
            resolve(false);
          } else {
            reject(error);
          }
        });
        server.listen(port, '127.0.0.1', () => {
          server.close(error => {
            if (error != null) {
              reject(error);
            } else {
              resolve(true);
            }
          });
        });
      });

      if (available === false) {
        continue;
      }

      await fs.promises.writeFile(
        kTestPortStatePath,
        `${JSON.stringify({ nextPort })}\n`,
      );
      return port;
    }

    throw new Error('Failed to reserve a unique test port');
  } finally {
    await releaseLock();
  }
}

/**
 * @param {number} t
 * @returns {Promise<void>}
 */
function sleep(t) {
  return new Promise(resolve => setTimeout(resolve, t));
}

/**
 * Copy a fixture app into a unique temporary sibling directory so test files
 * that would otherwise share one project directory each run against their own
 * copy. Concurrent build/dev in a single directory corrupts artifacts: the
 * build empties `dist` under the running server.
 *
 * node_modules is NOT symlinked as a whole: a whole-dir link would make all
 * copies share `node_modules/.modern-js` (generated code), re-creating the
 * conflict. Every entry is linked individually instead, and `.cache` /
 * `.modern-js` are left out so each copy gets its own.
 * @param {string} sourceAppDir
 * @param {{parentDir?: string, prefix?: string, exclude?: readonly string[]}} [options]
 */
async function createIsolatedTestApp(sourceAppDir, options = {}) {
  const fse = require('fs-extra');
  const {
    parentDir = path.dirname(sourceAppDir),
    prefix = `.isolated-${path.basename(sourceAppDir)}-`,
    exclude = [],
  } = options;
  const appDir = await fse.mkdtemp(path.join(parentDir, prefix));
  const topLevelExcludes = [
    'node_modules',
    'dist',
    'dist-deploy',
    'dist-ssg',
    '.output',
    'tests',
    'test',
    ...exclude,
  ];
  await fse.copy(sourceAppDir, appDir, {
    filter: src => {
      const relative = path.relative(sourceAppDir, src);
      if (relative === '') {
        return true;
      }
      const [firstSegment] = relative.split(path.sep);
      return (
        firstSegment === undefined || !topLevelExcludes.includes(firstSegment)
      );
    },
  });

  const sourceNodeModules = path.join(sourceAppDir, 'node_modules');
  const appNodeModules = path.join(appDir, 'node_modules');
  await fse.ensureDir(appNodeModules);
  if (await fse.pathExists(sourceNodeModules)) {
    for (const entry of await fse.readdir(sourceNodeModules)) {
      if (entry === '.cache' || entry === '.modern-js') {
        continue;
      }
      /** @param {string} name */
      const link = async name => {
        const target = path.join(sourceNodeModules, name);
        const destination = path.join(appNodeModules, name);
        try {
          const resolved = await fse.realpath(target);
          const type = (await fse.stat(resolved)).isDirectory()
            ? 'junction'
            : 'file';
          await fse.ensureSymlink(resolved, destination, type);
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') throw error;
          if (await fse.pathExists(target)) throw error;
        }
      };
      // A Windows junction for an entire scope can strand the relative pnpm
      // links inside it when the copy lives at a different directory depth.
      if (process.platform === 'win32' && entry.startsWith('@')) {
        const packages = await fse.readdir(path.join(sourceNodeModules, entry));
        for (const name of packages) await link(path.join(entry, name));
      } else {
        await link(entry);
      }
    }
  }

  return {
    appDir,
    // Callers must kill any process using appDir before cleanup; removal is
    // retried because Windows keeps directories busy while children exit.
    async cleanup() {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await fse.remove(appDir);
          return;
        } catch {
          await sleep(500);
        }
      }
      await fse.remove(appDir).catch(() => {});
    },
  };
}

/** @satisfies {import('./modernTestHost').ModernTestHost & Record<string, unknown>} */
module.exports = {
  acquirePortAllocatorLock,
  resolveTestApp,
  runModernCommand,
  runModernCommandDev,
  modernBuild,
  modernDeploy,
  modernServe,
  launchApp,
  killApp,
  getPort,
  leasePort,
  sleep,
  runContinuousTask,
  launchOptions,
  assertWorkspacePackagesBuildComplete,
  resolveRequiredPackageDistEntries,
  createIsolatedTestApp,
};
