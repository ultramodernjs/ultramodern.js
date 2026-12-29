import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import processKit from '../../lib/process-kit.js';
import { BrowserSmokeError } from './contract.mjs';
import {
  createCombinedLogTailCollector,
  formatFailureWithLogEvidence,
} from './log-tail.mjs';

const { createProcessEnv, killChild, sleep } = processKit;

/** @import { BrowserType } from 'playwright' */
/**
 * @typedef {{app:{id:string},baseUrl:string,port?:number}} LocalTarget
 * @typedef {{artifactDir:string, projectDir:string, processEnv?:import('../published-create-proof/process.mjs').EnvOverrides}} StartOptions
 * @typedef {{error?:string,exitCode:number|null,signal:NodeJS.Signals|null,logTail?:string}} ServerExit
 * @typedef {{chromium:Pick<BrowserType,'launch'>}} BrowserProvider
 */

/** @param {number} pid */
function isProcessGroupAlive(pid) {
  if (process.platform === 'win32' || pid <= 0) {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {import('node:child_process').ChildProcess} child
 * @param {Promise<ServerExit>} exited
 */
async function stopServerProcess(child, exited) {
  if (child.pid === undefined || child.pid <= 0) {
    return;
  }

  killChild(child, 'SIGTERM');
  if (process.platform === 'win32') {
    await Promise.race([exited, sleep(5_000)]);
    if (child.exitCode === null && child.signalCode === null) {
      killChild(child, 'SIGKILL');
    }
    return;
  }

  const deadline = performance.now() + 5_000;
  while (isProcessGroupAlive(child.pid) && performance.now() < deadline) {
    await sleep(50);
  }
  if (isProcessGroupAlive(child.pid)) {
    killChild(child, 'SIGKILL');
  }
  await Promise.race([exited, sleep(1_000)]);
}

/** @param {readonly LocalTarget[]} targets */
export async function assertLocalPortsAvailable(targets) {
  const seenPorts = new Set();
  for (const target of targets) {
    const port = target.port ?? Number(new URL(target.baseUrl).port);
    if (!Number.isInteger(port) || port <= 0 || seenPorts.has(port)) {
      throw new BrowserSmokeError(
        `${target.app.id} has an invalid or duplicate local smoke port`,
        { baseUrl: target.baseUrl, port },
      );
    }
    seenPorts.add(port);

    for (const host of ['127.0.0.1', '::']) {
      await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.once('error', error => {
          if (
            host === '::' &&
            'code' in error &&
            typeof error.code === 'string' &&
            ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)
          ) {
            resolve(undefined);
            return;
          }
          reject(
            new BrowserSmokeError(
              `${target.app.id} local smoke port ${port} is already in use`,
              {
                baseUrl: target.baseUrl,
                cause: error instanceof Error ? error.message : String(error),
                host,
                port,
              },
            ),
          );
        });
        server.listen({ host, port }, () => {
          server.close(error =>
            error !== undefined ? reject(error) : resolve(undefined),
          );
        });
      });
    }
  }
}

/**
 * @param {import('node:child_process').ChildProcessByStdio<null,import('node:stream').Readable,import('node:stream').Readable>} child
 * @param {fs.WriteStream} logStream
 */
function trackServer(child, logStream) {
  const combinedLogTail = createCombinedLogTailCollector();
  child.stdout.on('data', chunk => combinedLogTail.append(chunk));
  child.stderr.on('data', chunk => combinedLogTail.append(chunk));
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  /** @type {Promise<ServerExit>} */
  const exited = new Promise(resolve => {
    let spawnError = '';
    child.once('error', error => {
      spawnError = error instanceof Error ? error.message : String(error);
    });
    child.once('close', (exitCode, signal) => {
      resolve({
        ...(spawnError.length > 0 ? { error: spawnError } : {}),
        exitCode,
        signal,
        logTail: combinedLogTail.read(),
      });
    });
  });
  return { combinedLogTail, exited };
}

/**
 * @param {LocalTarget & {app:{path:string},port:number,portEnv?:string,publicUrlEnv?:string}} target
 * @param {StartOptions} options
 */
export function startServer(
  target,
  { artifactDir, processEnv = {}, projectDir },
) {
  const logPath = path.join(artifactDir, `${target.app.id}-serve.log`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const env = createProcessEnv({
    ...processEnv,
    PORT: String(target.port),
    ...(target.portEnv !== undefined && target.portEnv.length > 0
      ? { [target.portEnv]: String(target.port) }
      : {}),
    ...(target.publicUrlEnv !== undefined && target.publicUrlEnv.length > 0
      ? { [target.publicUrlEnv]: target.baseUrl }
      : {}),
  });
  const nodeDeployDirectory = path.join(
    projectDir,
    target.app.path,
    '.output/node',
  );
  const nodeDeployEntry = path.join(nodeDeployDirectory, 'index.js');
  if (!fs.existsSync(nodeDeployEntry)) {
    throw new BrowserSmokeError(
      `${target.app.id} final Node deploy entry is missing`,
      { nodeDeployEntry },
    );
  }
  return startSmokeProcess(process.execPath, ['index.js'], {
    cwd: nodeDeployDirectory,
    env,
    logPath,
  });
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd:string,env:NodeJS.ProcessEnv,logPath:string}} options
 */
export function startSmokeProcess(command, args, { cwd, env, logPath }) {
  const child = spawn(command, args, {
    cwd,
    detached: process.platform !== 'win32',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logStream = fs.createWriteStream(logPath, { flags: 'w' });
  const { exited } = trackServer(child, logStream);
  return {
    child,
    exited,
    logPath,
    stop: () => stopServerProcess(child, exited).finally(() => logStream.end()),
  };
}

/** @param {StartOptions & {pnpmExecutable?:string,requireTargetUrls?:boolean,timeoutMs?:number}} options */
export async function startWorkerdProof({
  artifactDir,
  pnpmExecutable = 'pnpm',
  processEnv = {},
  projectDir,
  requireTargetUrls = false,
  timeoutMs = 60_000,
}) {
  const logPath = path.join(artifactDir, 'shell-workerd-proof.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const child = spawn(pnpmExecutable, ['run', 'cloudflare:ssr-proof'], {
    cwd: projectDir,
    detached: process.platform !== 'win32',
    env: createProcessEnv({
      ...processEnv,
      ULTRAMODERN_KEEP_WORKERD: '1',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logStream = fs.createWriteStream(logPath, { flags: 'w' });
  const { combinedLogTail, exited } = trackServer(child, logStream);
  let stdout = '';
  /** @type {Promise<{baseUrl:string,targetUrls:Record<string,unknown>|undefined}>} */
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const logTail = combinedLogTail.read();
      const details = {
        logPath,
        ...(logTail.length > 0 ? { logTail } : {}),
      };
      reject(
        new BrowserSmokeError(
          formatFailureWithLogEvidence(
            `workerd SSR proof did not publish a browser URL within ${timeoutMs}ms`,
            details,
          ),
          details,
        ),
      );
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      stdout += String(chunk);
      const match = /(?:^|\n)WORKERD_URL=(https?:\/\/[^\s]+)/u.exec(stdout);
      const targetsMatch = /(?:^|\n)WORKERD_TARGET_URLS=(\{[^\n]+\})/u.exec(
        stdout,
      );
      if (match?.[1] !== undefined && targetsMatch?.[1] !== undefined) {
        clearTimeout(timer);
        try {
          resolve({
            baseUrl: match[1].replace(/\/$/u, ''),
            targetUrls: JSON.parse(targetsMatch[1]),
          });
        } catch (error) {
          reject(
            new BrowserSmokeError(
              'workerd SSR proof published invalid target URL JSON',
              {
                cause: error instanceof Error ? error.message : String(error),
                logPath,
              },
            ),
          );
        }
      } else if (match?.[1] !== undefined && !requireTargetUrls) {
        // Legacy generated workspaces only publish the shell URL. This remains
        // usable outside strict acceptance, but strict all-workerd callers
        // require targetUrls for every app.
        clearTimeout(timer);
        resolve({
          baseUrl: match[1].replace(/\/$/u, ''),
          targetUrls: undefined,
        });
      }
    });
    exited.then(result => {
      clearTimeout(timer);
      const details = { ...result, logPath };
      reject(
        new BrowserSmokeError(
          formatFailureWithLogEvidence(
            'workerd SSR proof exited before publishing a browser URL',
            details,
          ),
          details,
        ),
      );
    });
  });

  try {
    const { baseUrl, targetUrls } = await ready;
    return {
      baseUrl,
      targetUrls,
      child,
      exited,
      logPath,
      stop: () =>
        stopServerProcess(child, exited).finally(() => logStream.end()),
    };
  } catch (error) {
    await stopServerProcess(child, exited);
    logStream.end();
    throw error;
  }
}

/** @returns {Promise<BrowserProvider>} */
async function importPlaywright() {
  const configuredRoot =
    process.env['ULTRAMODERN_BROWSER_SMOKE_PLAYWRIGHT_ROOT'];
  if (configuredRoot !== undefined && configuredRoot.length > 0) {
    const requireFromPlaywrightRoot = createRequire(
      path.join(configuredRoot, 'package.json'),
    );
    return requireFromPlaywrightRoot('playwright');
  }

  try {
    return createRequire(import.meta.url)('playwright');
  } catch (error) {
    throw new BrowserSmokeError(
      'Playwright is required for UltraModern browser smoke. Install playwright or run through the published-create proof runtime.',
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }
}

/** @param {BrowserProvider} [browserProvider] */
export async function launchBrowser(browserProvider) {
  const playwright = browserProvider ?? (await importPlaywright());
  return playwright.chromium.launch({
    headless: true,
  });
}
