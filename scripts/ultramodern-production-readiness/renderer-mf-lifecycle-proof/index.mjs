#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSupportedNodeVersion } from '../../ultramodern-node-policy/check-node-version.mjs';
import { readReleaseManifest } from '../../ultramodern-publish/lib/source-create-proof/release-manifest.mjs';
import { startEphemeralRegistry } from '../../ultramodern-publish/lib/source-create-proof/runtime-proof/registry.mjs';
import {
  assertCohortResolutionProvenance,
  createAcceptancePackageManagerEnv,
} from '../published-create-proof/acceptance-profile.mjs';
import { parseYamlFile } from '../published-create-proof/dependency-closure-audit.mjs';
import { createAcceptanceWorkspaceEnv } from '../published-create-proof/process.mjs';
import { registerOwnedRoot } from '../react-rsc-worker-proof/lifecycle.mjs';
import { runCommand } from '../react-rsc-worker-proof/main.mjs';
import {
  browserEndpointFailureProof,
  browserLifecycleProof,
} from './browser.mjs';
import {
  consumerInputs,
  fileEvidence,
  parseArgs,
  validateOptions,
  writeJson,
} from './contract.mjs';
import { materializeFixture } from './fixtures.mjs';
import { leasePorts } from './port-lease.mjs';
import {
  launchServer,
  overlapAndAbortProof,
  ready,
  recoveryTimeoutProof,
  startControlServer,
  waitFor,
} from './runtime.mjs';

/**
 * @param {NodeJS.Require} requireApp
 * @param {string} specifier
 * @param {string} expectedName
 */
function installedPackage(requireApp, specifier, expectedName) {
  let directory = path.dirname(fs.realpathSync(requireApp.resolve(specifier)));
  for (;;) {
    const filename = path.join(directory, 'package.json');
    if (fs.existsSync(filename)) {
      const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (manifest.name === expectedName) return { directory, manifest };
    }
    const parent = path.dirname(directory);
    assert.notEqual(
      parent,
      directory,
      `Installed package owner missing: ${expectedName}`,
    );
    directory = parent;
  }
}

/**
 * @typedef {{manifestPath:string, qualifiedNode:string,pnpmExecutable:string,storeDir:string,browserDependencyRoot:string,browserExecutable:string,workDir:string,receiptPath:string,expectedSourceRevision:string,expectedVersion:string,owner:string,ownerPid:number,signal?:AbortSignal,registryUrl?:string,env?:NodeJS.ProcessEnv,binding?:{sourceRevision:string,releaseVersion:string,manifestSha256:string,frameworkCohortDigest:string}}} Options
 * @typedef {Awaited<ReturnType<typeof startControlServer>>} Control
 * @typedef {'healthy'|'fragile'|'host'} Role
 * @typedef {{manifest:{value:{remotes:{entry:string}[]}},css:{urls:string[]}}} Build
 * @typedef {ReturnType<typeof fileEvidence>} FileEvidence
 * @typedef {ReturnType<typeof launchServer>} Handle
 * @param {Partial<Options> & {artifacts?:{manifestPath:string}}} provided
 */
export async function runProof(provided) {
  /** @type {Options} */
  const options = validateOptions({
    ...provided,
    manifestPath: provided.manifestPath ?? provided.artifacts?.manifestPath,
    expectedSourceRevision:
      provided.expectedSourceRevision ?? provided.binding?.sourceRevision,
    expectedVersion:
      provided.expectedVersion ?? provided.binding?.releaseVersion,
  });
  assert.equal(
    fs.realpathSync(options.qualifiedNode),
    fs.realpathSync(process.execPath),
    'Run this producer with its qualified Node executable',
  );
  assertSupportedNodeVersion();
  const release = readReleaseManifest({ manifestPath: options.manifestPath });
  assert.equal(release.source.commit, options.expectedSourceRevision);
  assert.equal(release.release.version, options.expectedVersion);
  if (options.binding !== undefined) {
    assert.equal(release.manifestSha256, options.binding.manifestSha256);
    assert.equal(release.cohortDigest, options.binding.frameworkCohortDigest);
  }
  fs.accessSync(options.browserExecutable, fs.constants.X_OK);
  assert(
    fs.statSync(options.storeDir).isDirectory(),
    'Use the existing external pnpm store',
  );
  const registration = registerOwnedRoot(options);
  const consumer = path.join(options.workDir, 'consumer');
  fs.mkdirSync(consumer);
  const logs = path.join(options.workDir, 'logs');
  fs.mkdirSync(logs);
  const inputs = consumerInputs(release);
  assert('nativeDependency' in inputs);
  const controller = new AbortController();
  /**
   * @param {unknown} [reason]
   */
  const abort = reason =>
    controller.abort(
      reason instanceof Error
        ? reason
        : new Error('Native MF lifecycle proof interrupted'),
    );
  const forwardedAbort = () => abort(options.signal?.reason);
  options.signal?.addEventListener('abort', forwardedAbort, { once: true });
  if (options.signal?.aborted === true) forwardedAbort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  const deadline = AbortSignal.timeout(25 * 60_000);
  const timedOut = () =>
    abort(new Error('Native MF lifecycle proof exceeded 25 minutes'));
  deadline.addEventListener('abort', timedOut, { once: true });
  /** @type {Handle[]} */
  const handles = [];
  const commandCleanup = { cleanupErrors: [] };
  let registry;
  /** @type {Control | undefined} */
  let control;
  let browser;
  /** @type {Error | undefined} */
  let failure;
  let releasePortLeases;
  /** @type {Awaited<ReturnType<typeof runCommand>>[]} */
  const commands = [];
  /** @type {Awaited<ReturnType<Handle['stop']>>[]} */
  const serverCleanup = [];
  /** @type {Partial<Record<Role, Build>>} */
  const builds = {};
  const initial = {
    schema: 'bleedingdev.ultramodern.renderer-mf-lifecycle-proof',
    schemaVersion: 1,
    status: 'running',
    startedAt: Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
    sourceRevision: release.source.commit,
    releaseVersion: release.release.version,
    manifestPath: release.manifestPath,
    manifestSha256: release.manifestSha256,
    frameworkCohortDigest: release.cohortDigest,
    qualification:
      'actual-packed-public-native-React-MF-SSR-hydration-lifecycle',
    node: { executable: options.qualifiedNode, version: process.versions.node },
    owner: {
      name: options.owner,
      pid: options.ownerPid,
      root: options.workDir,
      registration,
    },
    nativeDependency: inputs.nativeDependency,
    commands,
    builds,
    serverCleanup,
  };
  /** @type {typeof initial & {
 registry?: {url:string,qualification:string}|{url:string,tool:object,published:unknown[],sidecars:unknown[]},
 installPolicy?:{trustPolicy:unknown,trustPolicyIgnoreAfter:unknown,pmOnFail:string|undefined,sourceCandidateTrustPolicyExclude:unknown},
 fixture?:Record<Role,FileEvidence[]>,origins?:Record<Role|'control',string>,workspaceInputs?:FileEvidence[],lockfile?:FileEvidence,
 cohortResolution?: ReturnType<typeof assertCohortResolutionProvenance>,expectedRemoteCss?:string[],browserDriver?:{package:FileEvidence,executable:string,version:string},
 requestLifecycle?:Awaited<ReturnType<typeof overlapAndAbortProof>>,browserLifecycle?:Awaited<ReturnType<typeof browserLifecycleProof>>,serverRecoveryTimeout?:Awaited<ReturnType<typeof recoveryTimeoutProof>>,browserEndpointFailure?:Awaited<ReturnType<typeof browserEndpointFailureProof>>,
 failure?:{name:string,message:string,cleanupErrors?:unknown[]},cleanup?:({status:'fulfilled',value:unknown}|{status:'rejected',error:string})[],http?:Control['evidence']|undefined,nativeTerminals?:Control['terminals']|undefined,completedAt?:string,retainedArtifacts?:{root:string,owner:string,ownerPid:number,qualification:string}
 }} */
  const receipt = initial;
  /**
   * @param {string} executable
   * @param {string[]} args
   * @param {string} label
   * @param {string} cwd
   * @param {NodeJS.ProcessEnv} env
   */
  const command = async (executable, args, label, cwd, env) => {
    const result = await runCommand(executable, args, {
      cwd,
      env,
      signal: controller.signal,
      ...commandCleanup,
      log: path.join(logs, `${label}.log`),
    });
    receipt.commands.push(result);
    return result;
  };
  try {
    assert.equal(
      execFileSync(options.pnpmExecutable, ['--version'], {
        encoding: 'utf8',
        timeout: 15_000,
      }).trim(),
      release.tools.pnpm,
    );
    if (options.registryUrl === undefined || options.registryUrl === '') {
      registry = await startEphemeralRegistry({
        release,
        releaseDir: release.artifactRoot,
        rootDir: path.join(options.workDir, 'registry'),
        storeDir: options.storeDir,
        pnpmExecutable: options.pnpmExecutable,
      });
      assert(Array.isArray(registry.published));
      assert(Array.isArray(registry.sidecars));
      receipt.registry = {
        url: registry.registryUrl,
        tool: registry.tool,
        published: registry.published,
        sidecars: registry.sidecars,
      };
    } else
      receipt.registry = {
        url: options.registryUrl,
        qualification: 'caller-owned-authenticated-cohort-registry',
      };
    const registryUrl = receipt.registry.url;
    const registryEnv = registry?.env ?? options.env ?? {};
    const packageEnv = createAcceptancePackageManagerEnv(
      options.workDir,
      registryEnv,
      options.pnpmExecutable,
      process.env,
      { storeDir: options.storeDir },
    );
    const profile = {
      mode: registry !== undefined ? 'source' : 'published',
      release,
      registryEnv,
    };
    const env = createAcceptanceWorkspaceEnv(
      {
        ...process.env,
        ...options.env,
        ...packageEnv,
        CI: 'true',
        FORCE_COLOR: '0',
        PATH: [path.dirname(options.qualifiedNode), packageEnv['PATH']]
          .filter(Boolean)
          .join(path.delimiter),
        npm_config_store_dir: options.storeDir,
        pnpm_config_store_dir: options.storeDir,
        npm_config_package_import_method: 'clone-or-copy',
        pnpm_config_package_import_method: 'clone-or-copy',
        npm_config_cache: path.join(options.workDir, 'npm-cache'),
        XDG_CACHE_HOME: path.join(options.workDir, 'xdg-cache'),
        TMPDIR: path.join(options.workDir, 'runtime-temp'),
        ULTRAMODERN_SOURCE_REVISION: release.source.commit,
      },
      profile,
    );
    fs.mkdirSync(env.TMPDIR);
    for (const name of [
      'NODE_OPTIONS',
      'NODE_PATH',
      'CODESMITH_ENV',
      'MODERN_JS_VERSION',
      'MODERN_CREATE_ULTRAMODERN_FRAMEWORK_VERSION',
      'ULTRAMODERN_CREATE_BIN',
      'MODERNJS_DEPLOY',
    ])
      delete env[name];
    // The fixture bakes each role's origin into its build, so all three ports
    // stay bound from here. Every role releases its own lease in the statement
    // before the server that binds it starts.
    /** @type {Role[]} */
    const roles = ['healthy', 'fragile', 'host'];
    const portLease = await leasePorts(roles.length);
    releasePortLeases = () => portLease.release();
    const [hostLease, healthy, fragile] = portLease.leases;
    assert(
      hostLease !== undefined && healthy !== undefined && fragile !== undefined,
    );
    const leases = { host: hostLease, healthy, fragile };
    const ports = {
      host: hostLease.port,
      healthy: healthy.port,
      fragile: fragile.port,
    };
    const origins = {
      host: `http://127.0.0.1:${ports.host}`,
      healthy: `http://127.0.0.1:${ports.healthy}`,
      fragile: `http://127.0.0.1:${ports.fragile}`,
    };
    const activeControl = await startControlServer(origins);
    control = activeControl;
    const fixture = materializeFixture({
      consumer,
      inputs,
      origins,
      ports,
      controlOrigin: control.url,
      release,
    });
    const { roots: paths, fixture: files } = fixture;
    assert(
      'host' in paths &&
        typeof paths.host === 'string' &&
        'healthy' in paths &&
        typeof paths.healthy === 'string' &&
        'fragile' in paths &&
        typeof paths.fragile === 'string',
    );
    assert(
      'host' in files &&
        Array.isArray(files.host) &&
        'healthy' in files &&
        Array.isArray(files.healthy) &&
        'fragile' in files &&
        Array.isArray(files.fragile),
    );
    const roots = {
      host: paths.host,
      healthy: paths.healthy,
      fragile: paths.fragile,
    };
    const sources = {
      host: files.host,
      healthy: files.healthy,
      fragile: files.fragile,
    };
    const policy = parseYamlFile(path.join(consumer, 'pnpm-workspace.yaml'));
    receipt.installPolicy = {
      trustPolicy: policy.trustPolicy,
      trustPolicyIgnoreAfter: policy.trustPolicyIgnoreAfter,
      pmOnFail: env.pnpm_config_pm_on_fail,
      sourceCandidateTrustPolicyExclude: JSON.parse(
        env.pnpm_config_trust_policy_exclude ?? '[]',
      ),
    };
    receipt.fixture = sources;
    receipt.origins = { ...origins, control: control.url };
    receipt.workspaceInputs = ['package.json', 'pnpm-workspace.yaml'].map(
      file => fileEvidence(path.join(consumer, file), consumer),
    );
    await command(
      options.pnpmExecutable,
      [
        'install',
        '--lockfile-only',
        '--ignore-scripts',
        '--store-dir',
        options.storeDir,
      ],
      'lockfile',
      consumer,
      env,
    );
    await command(
      options.pnpmExecutable,
      [
        'install',
        '--frozen-lockfile',
        '--store-dir',
        options.storeDir,
        '--strict-peer-dependencies',
      ],
      'install',
      consumer,
      env,
    );
    receipt.cohortResolution = assertCohortResolutionProvenance(
      consumer,
      release,
      registryUrl,
    );
    receipt.lockfile = fileEvidence(
      path.join(consumer, 'pnpm-lock.yaml'),
      consumer,
    );
    /** @type {Partial<Record<Role,string>>} */
    const cli = {};
    for (const role of roles) {
      const root = roots[role];
      const requireApp = createRequire(path.join(root, 'package.json'));
      /** @type {{sourceName:string,targetName:string}[]} */
      const packages = release.packages;
      const sdkArtifact = packages.find(
        item => item.sourceName === '@modern-js/ultramodern-app-tools',
      );
      assert(sdkArtifact);
      const sdk = installedPackage(
        requireApp,
        '@modern-js/ultramodern-app-tools',
        sdkArtifact.targetName,
      );
      assert.equal(sdk.manifest.version, release.release.version);
      cli[role] = path.resolve(sdk.directory, sdk.manifest.bin.ultramodern);
      await command(
        options.qualifiedNode,
        [cli[role], 'build'],
        `${role}-build`,
        root,
        env,
      );
      const inputFile = path.join(
        options.workDir,
        `${role}-metadata-input.json`,
      );
      const outputFile = path.join(options.workDir, `${role}-metadata.json`);
      writeJson(inputFile, {
        consumer,
        root,
        role,
        manifestPath: options.manifestPath,
        expectedSourceRevision: options.expectedSourceRevision,
        manifestUrl:
          role === 'host'
            ? `${origins.host}/mf-manifest.json`
            : `${control.url}/manifest/${role}.json`,
      });
      await command(
        options.qualifiedNode,
        [
          fileURLToPath(new URL('./metadata.mjs', import.meta.url)),
          inputFile,
          outputFile,
        ],
        `${role}-metadata`,
        root,
        env,
      );
      receipt.builds[role] = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
      if (role !== 'host') {
        await leases[role].release();
        const handle = launchServer(options.qualifiedNode, cli[role], {
          cwd: root,
          env: { ...env, NODE_ENV: 'production', PORT: String(ports[role]) },
          log: path.join(logs, `${role}-serve.log`),
          signal: controller.signal,
        });
        handles.push(handle);
        await ready(
          handle,
          `${origins[role]}/mf-manifest.json`,
          controller.signal,
        );
      }
    }
    assert(
      builds.host !== undefined &&
        builds.healthy !== undefined &&
        builds.fragile !== undefined,
    );
    /** @type {string[]} */
    const projectedCss = [];
    const seenCss = new Set();
    for (const remote of builds.host.manifest.value.remotes) {
      const role = roles.find(
        role =>
          role !== 'host' && remote.entry.includes(`/manifest/${role}.json`),
      );
      assert(
        role,
        'Every configured native remote must bind one actual built remote manifest',
      );
      const build = builds[role];
      assert(build !== undefined);
      const urls = build.css.urls;
      assert(
        urls.length > 0,
        `Actual built ${role} remote must own CSS assets`,
      );
      for (const url of urls)
        if (!seenCss.has(url)) {
          seenCss.add(url);
          projectedCss.push(url);
        }
    }
    control.expectedRemoteCss = projectedCss;
    receipt.expectedRemoteCss = projectedCss;
    const requireBrowser = createRequire(
      path.join(options.browserDependencyRoot, 'package.json'),
    );
    const { chromium } = requireBrowser('playwright-core');
    receipt.browserDriver = {
      package: fileEvidence(
        fs.realpathSync(requireBrowser.resolve('playwright-core/package.json')),
        options.browserDependencyRoot,
      ),
      executable: options.browserExecutable,
      version: requireBrowser('playwright-core/package.json').version,
    };
    browser = await chromium.launch({
      executablePath: options.browserExecutable,
      headless: true,
    });
    const hostCli = cli.host;
    assert(hostCli !== undefined);
    /**
     * @param {string} label
     */
    const startHost = async label => {
      // Idempotent: the host restarts on the same built origin, and only the
      // first start has a lease left to give up.
      await leases.host.release();
      const handle = launchServer(options.qualifiedNode, hostCli, {
        cwd: roots.host,
        env: { ...env, NODE_ENV: 'production', PORT: String(ports.host) },
        log: path.join(logs, `host-${label}-serve.log`),
        signal: controller.signal,
      });
      handles.push(handle);
      // /away renders no remote and cannot warm the native runtime entry cache.
      await ready(handle, `${origins.host}/away`, controller.signal);
      return handle;
    };
    let host = await startHost('valid');
    receipt.requestLifecycle = await overlapAndAbortProof(
      origins.host,
      control,
      controller.signal,
    );
    receipt.browserLifecycle = await browserLifecycleProof(
      browser,
      origins.host,
      { expectedRemoteCss: projectedCss },
    );
    receipt.serverCleanup.push(await host.stop());
    await waitFor(
      () => activeControl.pendingConnectionCount === 0,
      'all valid native resources settled',
      { signal: controller.signal },
    );
    control.setMode('valid');
    host = await startHost('timeout');
    // /away finishes the native production CSS collector's normal warmup while
    // no React.lazy remote is rendered. Its 30s cache keeps collector fetches
    // separate from the fresh runtime's initial503 and bounded recovery fetches.
    control.setMode('timeout');
    receipt.serverRecoveryTimeout = await recoveryTimeoutProof(
      origins.host,
      control,
      controller.signal,
    );
    receipt.serverCleanup.push(await host.stop());
    await waitFor(
      () => activeControl.pendingConnectionCount === 0,
      'all bounded native recovery requests closed',
      { signal: controller.signal },
    );
    control.setMode('valid');
    host = await startHost('endpoint-failure');
    control.setMode('endpoint-failure');
    receipt.browserEndpointFailure = await browserEndpointFailureProof(
      browser,
      origins.host,
      { expectedRemoteCss: projectedCss },
    );
    receipt.serverCleanup.push(await host.stop());
    const current = readReleaseManifest({ manifestPath: options.manifestPath });
    assert.equal(current.manifestSha256, receipt.manifestSha256);
    assert.equal(current.cohortDigest, receipt.frameworkCohortDigest);
    for (const role of roles)
      for (const item of sources[role])
        assert.deepEqual(
          fileEvidence(path.join(consumer, item.path), consumer),
          item,
          'Authored native fixture input changed during qualification',
        );
    controller.signal.throwIfAborted();
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    /** @type {unknown[]} */
    const cleanupErrors = commandCleanup.cleanupErrors;
    receipt.failure = {
      name: failure.name,
      message: failure.message,
      ...(cleanupErrors.length > 0 ? { cleanupErrors } : {}),
    };
  } finally {
    deadline.removeEventListener('abort', timedOut);
    const cleanup = await Promise.allSettled([
      ...handles.map(handle => handle.stop()),
      browser?.close(),
      control?.close(),
      registry?.stop(),
      releasePortLeases?.(),
    ]);
    receipt.cleanup = cleanup.map(result =>
      result.status === 'fulfilled'
        ? { status: 'fulfilled', value: result.value }
        : {
            status: 'rejected',
            error:
              result.reason instanceof Error
                ? result.reason.message
                : String(result.reason),
          },
    );
    receipt.http = control?.evidence;
    receipt.nativeTerminals = control?.terminals;
    if (cleanup.some(result => result.status === 'rejected')) {
      failure ??= new Error('Owned native MF proof cleanup failed');
      receipt.failure ??= { name: failure.name, message: failure.message };
    }
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
    options.signal?.removeEventListener('abort', forwardedAbort);
    receipt.status = failure !== undefined ? 'failed' : 'passed';
    receipt.completedAt = Temporal.Now.instant().toString({
      fractionalSecondDigits: 3,
    });
    receipt.retainedArtifacts = {
      root: options.workDir,
      owner: options.owner,
      ownerPid: options.ownerPid,
      qualification:
        'caller-owned-until-receipt-review-and-explicit-artifact-release',
    };
    writeJson(options.receiptPath, receipt);
  }
  if (failure !== undefined) throw failure;
  return receipt;
}

export const runFederationLifecycleProof = runProof;

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const receipt = await runProof(parseArgs(process.argv.slice(2)));
    process.stdout.write(
      `Native React MF lifecycle proof passed for ${receipt.releaseVersion}.\n`,
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
