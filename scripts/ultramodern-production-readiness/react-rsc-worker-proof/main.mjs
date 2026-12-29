#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertSupportedNodeVersion } from '../../ultramodern-node-policy/check-node-version.mjs';
import { readReleaseManifest } from '../../ultramodern-publish/lib/source-create-proof/release-manifest.mjs';
import { startEphemeralRegistry } from '../../ultramodern-publish/lib/source-create-proof/runtime-proof/registry.mjs';
import {
  checkInstalledCohort,
  readCohort,
} from '../../ultramodern-renderers/installed-cohort.mjs';
import {
  assertCohortResolutionProvenance,
  createAcceptancePackageManagerEnv,
  resolveExactPnpmExecutable,
} from '../published-create-proof/acceptance-profile.mjs';
import {
  confinedPath,
  fileEvidence,
  materializeFixtureSources,
  ordinaryFiles,
  parseArgs,
  releaseConsumerInputs,
  sha256,
  workerOptions,
} from './contract.mjs';
import { registerOwnedRoot } from './lifecycle.mjs';
import {
  assertNativeSsrHtml,
  browserProof,
  inspectOwnedProcessGroup,
  nativeFailureProof,
  retireOwnedProcessGroup,
  startBridge,
} from './runtime.mjs';

const fixtureRoot = fileURLToPath(new URL('./fixture/', import.meta.url));
const harnessRequire = createRequire(
  new URL('../../../tests/package.json', import.meta.url),
);
/** @param {unknown} reason */
function asError(reason) {
  return reason instanceof Error ? reason : new Error(String(reason));
}

/** @param {string} file */
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** @param {string} entry @param {string} expectedName @param {string} consumerRoot */
function packageRoot(entry, expectedName, consumerRoot) {
  let directory = path.dirname(fs.realpathSync(entry));
  while (directory !== path.dirname(directory)) {
    const manifest = path.join(directory, 'package.json');
    if (fs.existsSync(manifest) && readJson(manifest).name === expectedName) {
      confinedPath(consumerRoot, path.relative(consumerRoot, directory));
      return { directory, manifest: readJson(manifest) };
    }
    directory = path.dirname(directory);
  }
  throw new Error(`Installed public package root not found: ${expectedName}`);
}

/**
 * @typedef {{name:string,message:string,code:unknown,signal:unknown,pid:number|undefined,exitCode?:number|null,terminatedBy?:NodeJS.Signals|null,membership?:unknown}} CleanupError
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd:string,env:NodeJS.ProcessEnv,log:string,signal:AbortSignal,cleanupErrors?:CleanupError[]}} options
 */
export async function runCommand(
  command,
  args,
  { cwd, env, log, signal, cleanupErrors = [] },
) {
  const descriptor = fs.openSync(log, 'wx');
  const started = Date.now();
  try {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', descriptor, descriptor],
    });
    /** @type {Error|undefined} */
    let cancellation;
    let escalation;
    let terminationFailed = false;
    const previousCleanupErrorCount = cleanupErrors.length;
    /** @param {NodeJS.Signals} signalName */
    const terminate = signalName => {
      if (terminationFailed) return false;
      try {
        if (process.platform === 'win32') child.kill(signalName);
        else if (child.pid !== undefined && child.pid > 0)
          process.kill(-child.pid, signalName);
      } catch (reason) {
        const error = asError(reason);
        if (!('code' in error) || error.code !== 'ESRCH') {
          terminationFailed = true;
          cleanupErrors.push({
            name: error.name,
            message: error.message,
            code: 'code' in error ? error.code : undefined,
            signal: signalName,
            pid: child.pid,
          });
          return false;
        }
      }
      return true;
    };
    const {
      promise: completed,
      resolve,
      reject: rejectCommand,
    } = Promise.withResolvers();
    child.once('error', rejectCommand);
    child.once('close', (status, terminatedBy) => {
      if (cancellation !== undefined) rejectCommand(cancellation);
      else if (terminatedBy !== null)
        rejectCommand(
          new Error(
            `Owned command terminated by ${terminatedBy}: ${args.join(' ')}`,
          ),
        );
      else resolve(status);
    });
    /** @param {Error} reason */
    const cancel = reason => {
      cancellation ??= reason;
      if (!terminate('SIGTERM')) rejectCommand(cancellation);
      else
        escalation ??= setTimeout(() => {
          if (!terminate('SIGKILL')) rejectCommand(cancellation);
        }, 3000);
    };
    const abort = () =>
      cancel(asError(signal.reason ?? new Error('Owned command interrupted')));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const deadline = setTimeout(
      () => cancel(new Error(`Owned command timed out: ${args.join(' ')}`)),
      10 * 60_000,
    );
    let code;
    let processGroupCleanup;
    try {
      code = await completed;
      if (code !== 0) {
        const output = fs.openSync(log, 'r');
        let tail;
        try {
          const size = fs.fstatSync(output).size;
          const bytes = Buffer.alloc(Math.min(size, 16 * 1024));
          const read = fs.readSync(
            output,
            bytes,
            0,
            bytes.length,
            size - bytes.length,
          );
          tail = bytes.subarray(0, read).toString('utf8');
        } finally {
          fs.closeSync(output);
        }
        assert.equal(code, 0, `Command failed; see ${log}\n${tail}`);
      }
    } finally {
      clearTimeout(deadline);
      clearTimeout(escalation);
      signal.removeEventListener('abort', abort);
      if (process.platform === 'win32') terminate('SIGKILL');
      else if (child.pid !== undefined && child.pid > 0) {
        try {
          processGroupCleanup = terminationFailed
            ? {
                before: inspectOwnedProcessGroup(child.pid),
                signaled: false,
                previousTerminationFailure: true,
              }
            : await retireOwnedProcessGroup(child.pid);
        } catch (reason) {
          const error = asError(reason);
          terminationFailed = true;
          cleanupErrors.push({
            name: error.name,
            message: error.message,
            code: 'code' in error ? error.code : undefined,
            signal: 'cleanupSignal' in error ? error.cleanupSignal : undefined,
            pid: child.pid,
            exitCode: child.exitCode,
            terminatedBy: child.signalCode,
            membership: 'membership' in error ? error.membership : undefined,
          });
        }
      }
    }
    assert.equal(
      cleanupErrors.length,
      previousCleanupErrorCount,
      `Owned command cleanup failed; see ${log}`,
    );
    return {
      command,
      args,
      exitCode: code,
      durationMs: Date.now() - started,
      pid: child.pid,
      ...(processGroupCleanup !== undefined ? { processGroupCleanup } : {}),
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * @typedef {{version:string,integrity:string,shasum:string}} PublishedArtifact
 * @typedef {PublishedArtifact & {sourceName:string,targetName:string}} PublishedPackage
 * @typedef {PublishedArtifact & {name:string}} PublishedSidecar
 * @typedef {Awaited<ReturnType<typeof startEphemeralRegistry>>} Registry
 * @typedef {Awaited<ReturnType<typeof startBridge>>} Bridge
 * @typedef {ReturnType<typeof fileEvidence>} FileEvidence
 * @typedef {{
 * registry?: {url:string,tool:Registry['tool'],published:PublishedPackage[],sidecars:PublishedSidecar[]},
 * pnpm?:{executable:string,version:string,storeDir:string},
 * cohortResolution?:ReturnType<typeof assertCohortResolutionProvenance>,
 * wrangler?:FileEvidence,workerModules?:FileEvidence[],assets?:FileEvidence[],
 * rendererBuild?:FileEvidence & {value:unknown}, installedCohortPackages?:ReturnType<typeof checkInstalledCohort>,lockfile?:FileEvidence,
 * generator?:{name:string,version:string},miniflare?:{name:string,version:string,entry:string,generator:string},
 * ssr?:{status:number,byteLength:number,sha256:string,rendererIdentity?:unknown},http?:Bridge['evidence'],
 * browser?:Awaited<ReturnType<typeof browserProof>>,nativeFailures?:Awaited<ReturnType<typeof nativeFailureProof>>,
 * failure?:{name:string,message:string,cleanupErrors?:CleanupError[]},browserFailure?:unknown,
 * cleanup?:{status:'fulfilled'|'rejected',error?:string}[],completedAt?:string,
 * commands:Awaited<ReturnType<typeof runCommand>>[]
 * }} ProofEvidence
 */

/** @param {ReturnType<typeof parseArgs>} options */
export async function runProof(options) {
  assertSupportedNodeVersion();
  const release = readReleaseManifest({ manifestPath: options.manifestPath });
  assert.equal(release.source.commit, options.expectedSourceRevision);
  assert.equal(release.release.version, options.expectedVersion);
  const cohort = readCohort(options.manifestPath);
  fs.accessSync(options.browserExecutable, fs.constants.X_OK);
  assert(
    fs.statSync(options.storeDir).isDirectory(),
    'The existing external shared pnpm store is required',
  );
  const registration = registerOwnedRoot(options);
  const consumer = path.join(options.workDir, 'consumer');
  fs.mkdirSync(consumer);
  const inputs = releaseConsumerInputs(
    release,
    readJson(path.join(fixtureRoot, 'package.json.template')),
  );
  const fixtureSources = materializeFixtureSources({
    fixtureRoot,
    consumer,
    release,
    ...(options.priorReceipt === undefined
      ? {}
      : { priorReceipt: options.priorReceipt }),
  });
  fs.writeFileSync(
    path.join(consumer, 'package.json'),
    `${JSON.stringify(inputs.manifest, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(consumer, 'pnpm-workspace.yaml'),
    inputs.workspaceYaml,
  );
  const tempRoot = path.join(options.workDir, 'runtime-temp');
  fs.mkdirSync(tempRoot);
  const tempKey = 'TMPDIR';
  const previousTempDirectory = process.env[tempKey];
  process.env[tempKey] = tempRoot;
  const controller = new AbortController();
  /** @type {(Parameters<typeof browserProof>[0] & {close():Promise<void>})|undefined} */
  let browser;
  /** @type {(Parameters<typeof startBridge>[0] & {ready:Promise<unknown>,dispose():Promise<void>})|undefined} */
  let miniflare;
  /** @type {(Bridge)|undefined} */
  let bridge;
  /** @type {(Registry)|undefined} */
  let registry;
  /** @type {(Error)|undefined} */
  let failure;
  /** @type {CleanupError[]} */
  const commandCleanupErrors = [];
  let browserCleanup;
  let bridgeCleanup;
  let workerCleanup;
  let registryCleanup;
  const cleanup = () =>
    Promise.allSettled([
      browser !== undefined ? (browserCleanup ??= browser.close()) : undefined,
      bridge !== undefined ? (bridgeCleanup ??= bridge.close()) : undefined,
      miniflare !== undefined
        ? (workerCleanup ??= miniflare.dispose())
        : undefined,
      registry !== undefined
        ? (registryCleanup ??= registry.stop())
        : undefined,
    ]);
  /** @param {unknown} reason */
  const interrupt = reason => {
    controller.abort(
      reason instanceof Error
        ? reason
        : new Error('React RSC workerd proof interrupted'),
    );
    void cleanup();
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const deadline = setTimeout(
    () => interrupt(new Error('React RSC workerd proof exceeded 20 minutes')),
    20 * 60_000,
  );
  const header = {
    schema: 'bleedingdev.ultramodern.react-rsc-workerd-proof',
    schemaVersion: 1,
    status: 'running',
    startedAt: new Date().toISOString(),
    sourceRevision: release.source.commit,
    releaseVersion: release.release.version,
    manifestPath: release.manifestPath,
    manifestSha256: release.manifestSha256,
    frameworkCohortDigest: release.cohortDigest,
    qualification:
      'actual-packed-public-consumer-workerd-native-react-rsc-browser',
    node: { executable: process.execPath, version: process.versions.node },
    owner: {
      name: options.owner,
      pid: options.ownerPid,
      root: options.workDir,
      registration,
    },
    ...fixtureSources,
  };
  /** @type {typeof header & ProofEvidence} */
  const receipt = { ...header, commands: [] };
  try {
    /** @type {Parameters<typeof resolveExactPnpmExecutable>[0]} */
    const checked = (command, args, config = {}) => {
      // Discovery supplies a complete allowlist, not overrides. Only the
      // version check, which supplies no env, inherits the parent environment.
      let env;
      if (config.env !== undefined) {
        env = { ...process.env, ...config.env };
        for (const key of Object.keys(env)) {
          if (!Object.hasOwn(config.env, key)) delete env[key];
        }
      }
      return execFileSync(command, args, {
        cwd: config.cwd,
        env,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 15_000,
      }).trim();
    };
    const pnpm = resolveExactPnpmExecutable(
      checked,
      release.tools.pnpm,
      process.env,
      consumer,
    );
    registry = await startEphemeralRegistry({
      release,
      releaseDir: release.artifactRoot,
      rootDir: path.join(options.workDir, 'registry'),
      storeDir: options.storeDir,
      pnpmExecutable: pnpm,
    });
    controller.signal.throwIfAborted();
    /** @type {readonly PublishedPackage[]} */
    const packages = release.packages;
    const byTarget = new Map(packages.map(item => [item.targetName, item]));
    assert(Array.isArray(registry.published));
    assert(Array.isArray(registry.sidecars));
    assert.equal(registry.published.length, packages.length);
    assert.deepEqual(
      registry.published,
      release.publishOrder.map(targetName => {
        const item = byTarget.get(targetName);
        assert(item);
        const { sourceName, version, integrity, shasum } = item;
        return { sourceName, targetName, version, integrity, shasum };
      }),
    );
    /** @type {readonly PublishedSidecar[]} */
    const sidecars = release.sidecars?.packages ?? [];
    assert.equal(registry.sidecars.length, sidecars.length);
    for (const { name, version, integrity, shasum } of sidecars) {
      assert.deepEqual(
        registry.sidecars.find(item => item.name === name),
        { name, version, integrity, shasum },
      );
    }
    receipt.registry = {
      url: registry.registryUrl,
      tool: registry.tool,
      published: registry.published,
      sidecars: registry.sidecars,
    };
    const packageManagerEnv = createAcceptancePackageManagerEnv(
      options.workDir,
      registry.env,
      pnpm,
      process.env,
      { storeDir: options.storeDir },
    );
    const managerPath = packageManagerEnv['PATH'];
    assert(typeof managerPath === 'string' && managerPath.length > 0);
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...process.env,
      ...packageManagerEnv,
      CI: 'true',
      FORCE_COLOR: '0',
      PATH: [path.dirname(process.execPath), managerPath].join(path.delimiter),
      npm_config_store_dir: options.storeDir,
      pnpm_config_store_dir: options.storeDir,
      npm_config_cache: path.join(options.workDir, 'npm-cache'),
      XDG_CACHE_HOME: path.join(options.workDir, 'xdg-cache'),
      TMPDIR: tempRoot,
      ULTRAMODERN_SOURCE_REVISION: release.source.commit,
      MODERNJS_DEPLOY: 'cloudflare',
      PUPPETEER_EXECUTABLE_PATH: options.browserExecutable,
    };
    for (const key of [
      'NODE_OPTIONS',
      'NODE_PATH',
      'CODESMITH_ENV',
      'MODERN_JS_VERSION',
      'MODERN_CREATE_ULTRAMODERN_FRAMEWORK_VERSION',
      'ULTRAMODERN_CREATE_BIN',
    ])
      delete env[key];
    receipt.pnpm = {
      executable: pnpm,
      version: release.tools.pnpm,
      storeDir: options.storeDir,
    };
    /** @type {[string,string[]][]} */
    const steps = [
      [
        'lockfile',
        [
          'install',
          '--lockfile-only',
          '--ignore-scripts',
          '--store-dir',
          options.storeDir,
        ],
      ],
      [
        'install',
        ['install', '--frozen-lockfile', '--store-dir', options.storeDir],
      ],
    ];
    for (const [label, args] of steps) {
      receipt.commands.push(
        await runCommand(pnpm, args, {
          cwd: consumer,
          env,
          signal: controller.signal,
          cleanupErrors: commandCleanupErrors,
          log: path.join(options.workDir, `${label}.log`),
        }),
      );
    }
    controller.signal.throwIfAborted();
    const { sidecars: stagedSidecars, ...cohortRelease } = release;
    receipt.cohortResolution = assertCohortResolutionProvenance(
      consumer,
      stagedSidecars === null
        ? cohortRelease
        : { ...cohortRelease, sidecars: stagedSidecars },
      registry.registryUrl,
    );
    const require = createRequire(path.join(consumer, 'package.json'));

    const toolsArtifact = packages.find(
      item => item.sourceName === '@modern-js/ultramodern-app-tools',
    );
    assert(toolsArtifact, 'Release missing ultramodern-app-tools');
    const toolsEntry = require.resolve('@modern-js/ultramodern-app-tools');
    const tools = packageRoot(toolsEntry, toolsArtifact.targetName, consumer);
    assert.equal(tools.manifest.version, release.release.version);
    const cli = confinedPath(tools.directory, tools.manifest.bin.ultramodern);
    /** @type {[string,string[]][]} */
    const buildSteps = [
      ['build', ['build']],
      ['deploy', ['deploy', '--skip-build']],
    ];
    for (const [label, args] of buildSteps) {
      const commandEvidence = await runCommand(
        process.execPath,
        [cli, ...args],
        {
          cwd: consumer,
          env,
          signal: controller.signal,
          cleanupErrors: commandCleanupErrors,
          log: path.join(options.workDir, `${label}.log`),
        },
      );
      receipt.commands.push(commandEvidence);
    }
    const outputRoot = path.join(consumer, '.output', 'cloudflare');
    const wranglerPath = path.join(outputRoot, 'wrangler.json');
    const wrangler = readJson(wranglerPath);
    const optionsForWorker = workerOptions(outputRoot, wrangler);
    receipt.wrangler = fileEvidence(wranglerPath, outputRoot);
    receipt.workerModules = optionsForWorker.modules.map(module =>
      fileEvidence(module.path, outputRoot),
    );
    receipt.assets = ordinaryFiles(optionsForWorker.assets.directory).map(
      /** @param {string} file */ file => fileEvidence(file, outputRoot),
    );
    const publicTools = require(toolsEntry);
    const buildManifestPath = path.join(
      consumer,
      'dist',
      publicTools.RENDERER_BUILD_MANIFEST_FILE,
    );
    const buildManifest = publicTools.validateRendererBuildManifest(
      readJson(buildManifestPath),
      publicTools.resolveRendererProfile('react'),
    );
    assert.equal(buildManifest.sourceRevision, release.source.commit);
    receipt.rendererBuild = {
      ...fileEvidence(buildManifestPath, consumer),
      value: buildManifest,
    };
    receipt.installedCohortPackages = checkInstalledCohort({
      appRoot: consumer,
      cohort,
    });
    receipt.lockfile = fileEvidence(
      path.join(consumer, 'pnpm-lock.yaml'),
      consumer,
    );
    const generator = packageRoot(
      require.resolve('@modern-js/ultramodern-create'),
      release.createPackage.targetName,
      consumer,
    );
    assert.equal(generator.manifest.version, release.createPackage.version);
    receipt.generator = {
      name: generator.manifest.name,
      version: generator.manifest.version,
    };
    const generatorRequire = createRequire(
      path.join(generator.directory, 'package.json'),
    );
    const miniflareEntry = generatorRequire.resolve('miniflare');
    const miniflarePackage = packageRoot(miniflareEntry, 'miniflare', consumer);
    const miniflareVersion =
      release.createPackage.packageJson.dependencies?.['miniflare'];
    assert(
      typeof miniflareVersion === 'string' && miniflareVersion !== '',
      'The packed generator must declare its Miniflare dependency',
    );
    assert.equal(miniflarePackage.manifest.version, miniflareVersion);
    receipt.miniflare = {
      name: 'miniflare',
      version: miniflarePackage.manifest.version,
      entry: path.relative(consumer, miniflareEntry),
      generator: generator.manifest.name,
    };
    const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } =
      await import(pathToFileURL(miniflareEntry).href);
    miniflare = new Miniflare(
      convertV4MiniflareOptions({
        log: new Log(LogLevel.ERROR),
        workers: [optionsForWorker],
      }),
    );
    assert(miniflare);
    await miniflare.ready;
    controller.signal.throwIfAborted();
    bridge = await startBridge(miniflare, wrangler.name);
    const ssr = await fetch(`${bridge.url}/composite`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
    });
    assert.equal(ssr.status, 200);
    const ssrBytes = Buffer.from(await ssr.arrayBuffer());
    receipt.ssr = {
      status: ssr.status,
      byteLength: ssrBytes.length,
      sha256: sha256(ssrBytes),
    };
    receipt.http = bridge.evidence;
    assertNativeSsrHtml(ssrBytes.toString());
    const identities = [
      ...ssrBytes
        .toString()
        .matchAll(
          /<script\b[^>]*\bid=["']ultramodern-renderer-identity["'][^>]*>([\s\S]*?)<\/script>/gu,
        ),
    ];
    assert.equal(
      identities.length,
      1,
      'Real workerd HTML must carry one built renderer identity',
    );
    const identityJson = identities[0]?.[1];
    assert(typeof identityJson === 'string');
    const htmlIdentity = JSON.parse(identityJson);
    assert.deepEqual(
      htmlIdentity,
      buildManifest.entries[htmlIdentity.entryName],
    );
    const identityHeader = ssr.headers.get('x-ultramodern-renderer-identity');
    assert(
      identityHeader,
      'Real workerd HTML must carry the owning renderer identity header',
    );
    assert.deepEqual(JSON.parse(identityHeader), htmlIdentity);
    receipt.ssr.rendererIdentity = htmlIdentity;
    /** @type {{launchOptions:{args:string[]}}} */
    const { launchOptions } = harnessRequire('./utils/launchOptions.js');
    const puppeteer = harnessRequire('puppeteer');
    browser = await puppeteer.launch({
      ...launchOptions,
      headless: true,
      dumpio: false,
      executablePath: options.browserExecutable,
      userDataDir: path.join(options.workDir, 'browser-profile'),
      args: launchOptions.args.filter(
        argument => argument !== '--disable-web-security',
      ),
    });
    controller.signal.throwIfAborted();
    assert(browser);
    receipt.browser = await browserProof(browser, bridge.url);
    receipt.nativeFailures = await nativeFailureProof(
      bridge.url,
      receipt.browser.actionId,
      controller.signal,
    );
    receipt.http = bridge.evidence;
    assert(
      !bridge.evidence.some(record => 'bridgeError' in record),
      'Workerd HTTP bridge reported an error',
    );
    const authenticatedAgain = readReleaseManifest({
      manifestPath: options.manifestPath,
    });
    assert.equal(authenticatedAgain.manifestSha256, receipt.manifestSha256);
    assert.equal(
      authenticatedAgain.cohortDigest,
      receipt.frameworkCohortDigest,
    );
    controller.signal.throwIfAborted();
  } catch (reason) {
    const error = asError(reason);
    failure = error;
    receipt.failure = { name: error.name, message: error.message };
    if ('browserEvidence' in error)
      receipt.browserFailure = error.browserEvidence;
    if (commandCleanupErrors.length > 0)
      receipt.failure.cleanupErrors = commandCleanupErrors;
  } finally {
    clearTimeout(deadline);
    const cleanupResults = await cleanup();
    receipt.cleanup = cleanupResults.map(result => ({
      status: result.status,
      ...(result.status === 'rejected'
        ? { error: asError(result.reason).message }
        : {}),
    }));
    if (cleanupResults.some(result => result.status === 'rejected')) {
      failure ??= new Error('Owned workerd/browser/HTTP cleanup failed');
      receipt.failure ??= { name: failure.name, message: failure.message };
    }
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    if (previousTempDirectory === undefined) delete process.env[tempKey];
    else process.env[tempKey] = previousTempDirectory;
    receipt.status = failure !== undefined ? 'failed' : 'passed';
    receipt.completedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(options.receipt), { recursive: true });
    fs.writeFileSync(options.receipt, `${JSON.stringify(receipt, null, 2)}\n`);
  }
  if (failure !== undefined) throw failure;
  return receipt;
}

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const receipt = await runProof(parseArgs(process.argv.slice(2)));
    process.stdout.write(
      `React RSC workerd proof passed for ${receipt.releaseVersion}.\n`,
    );
  } catch (reason) {
    const error = asError(reason);
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
