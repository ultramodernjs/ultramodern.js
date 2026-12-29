// Consumer: run-release-acceptance.mjs source-mode exact-tarball registry.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import processKit from '../../../../lib/process-kit.js';
import { createProcessEnv } from '../../../../ultramodern-production-readiness/published-create-proof/constants.mjs';
import { createAcceptancePackageManagerEnv } from '../../../../ultramodern-production-readiness/published-create-proof/process.mjs';
import { leasePort } from '../../../../ultramodern-production-readiness/renderer-mf-lifecycle-proof/port-lease.mjs';
import { readStagedSidecars } from '../../../publish-sidecars.mjs';
import {
  assertAcceptedPublishToolchain,
  loadNpmPublishingRuntime,
  publishPackageBuffer,
} from '../../prepare-bleedingdev-packages/npm-buffer-publisher.mjs';
import {
  readVerifiedPackageArtifactBytes,
  verifyPackageArtifactBytes,
} from '../../prepare-bleedingdev-packages/release-artifacts.mjs';

const VERDACCIO_VERSION = '7.1.1';
const VERDACCIO_SPECIFIER = `verdaccio@${VERDACCIO_VERSION}`;
const VERDACCIO_INTEGRITY =
  'sha512-CGqccLmg4/G76kk6BVx2epzqm0aKIBBn34FJTUHi5zuat+X484eSiJ4SpVQKNwiduE9xWx8BsddzHiiXgtFNzg==';
const VERDACCIO_UPSTREAM = 'https://registry.npmjs.org/';
const registryHost = '127.0.0.1';

/**
 * @typedef {{registryUrl:string}} RegistryEndpoint
 * @typedef {Parameters<typeof readVerifiedPackageArtifactBytes>[0] & {artifactPath:string}} SeedPackage
 * @typedef {import('../../../publish-sidecars.mjs').Tools} Tools
 * @typedef {{targetScope:string|undefined, release:{tag:string}, tools:Tools, packages:readonly SeedPackage[], publishOrder:readonly string[], sidecars?:object|null}} SeedRelease
 * @typedef {{stdio:'pipe', env?:Record<string, string | undefined>}} IntegrityOptions
 * @typedef {import('node:events').EventEmitter & {exitCode:number|null, signalCode:NodeJS.Signals|null, kill:(signal:NodeJS.Signals)=>boolean, stdout?:NodeJS.ReadableStream|null, stderr?:NodeJS.ReadableStream|null}} RegistryChild
 * @typedef {{cwd:string, env:NodeJS.ProcessEnv, stdio:['ignore','pipe','pipe']}} LaunchOptions
 * @typedef {(command:string,args:string[],options:IntegrityOptions)=>string} IntegrityProbe
 * @param {string} command
 * @param {string[]} args
 * @param {IntegrityOptions} options
 */
function runChecked(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: createProcessEnv(options.env ?? {}),
    stdio: options.stdio,
  });
  if (result.error !== undefined) {
    throw new Error(
      `${command} ${args.join(' ')} failed to start: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const output = [result.stderr, result.stdout].filter(Boolean).join('\n');
    throw new Error(
      [`${command} ${args.join(' ')} exited ${result.status}`, output.trim()]
        .filter(Boolean)
        .join('\n'),
    );
  }
  return result.stdout?.trim() ?? '';
}

/** @param {{storageDir:string,htpasswdPath:string,scope:string,sidecarNames?:readonly string[],cohortNames?:readonly string[]}} options */
function createVerdaccioConfig({
  storageDir,
  htpasswdPath,
  scope,
  sidecarNames = [],
  cohortNames = [],
}) {
  return [
    `storage: ${JSON.stringify(storageDir)}`,
    // Bound npm PUT requests, including base64 tarball and metadata.
    'max_body_size: 100mb',
    'auth:',
    '  htpasswd:',
    `    file: ${JSON.stringify(htpasswdPath)}`,
    '    max_users: 1000',
    'uplinks:',
    '  npmjs:',
    `    url: ${JSON.stringify(VERDACCIO_UPSTREAM)}`,
    '    timeout: 10m',
    '    max_fails: 100',
    '    fail_timeout: 1s',
    'packages:',
    // Seed accepted bytes locally even when the same version exists on npm.
    // The consumer phase restores cohort proxying for historical lockfiles.
    ...[...new Set([...sidecarNames, ...cohortNames])].flatMap(name => [
      `  ${JSON.stringify(name)}:`,
      '    access: $all',
      '    publish: $authenticated',
      '    unpublish: $authenticated',
    ]),
    `  ${JSON.stringify(`@${scope}/*`)}:`,
    '    access: $all',
    '    publish: $authenticated',
    '    unpublish: $authenticated',
    // pnpm validates the consumer's existing lockfile before replacing its old
    // cohort. Keep published versions and their release times visible alongside
    // the exact candidate tarballs verified by the seed loop below.
    '    proxy: npmjs',
    "  '**':",
    '    access: $all',
    '    proxy: npmjs',
    'log:',
    '  type: stdout',
    '  format: pretty',
    '  level: warn',
    '',
  ].join('\n');
}

/** @param {string} configPath @param {number} port */
function verdaccioDlxArgs(configPath, port) {
  return [
    'dlx',
    VERDACCIO_SPECIFIER,
    '--config',
    configPath,
    '--listen',
    `${registryHost}:${port}`,
  ];
}

/** @param {IntegrityProbe} runImpl @param {Record<string, string | undefined>|undefined} env */
function assertVerdaccioDistributionIntegrity(runImpl = runChecked, env) {
  const output = runImpl(
    'npm',
    [
      'view',
      VERDACCIO_SPECIFIER,
      'dist.integrity',
      '--json',
      '--registry',
      VERDACCIO_UPSTREAM,
    ],
    { stdio: 'pipe', ...(env === undefined ? {} : { env }) },
  );
  let integrity;
  try {
    integrity = JSON.parse(output);
  } catch {
    integrity = output;
  }
  assert(
    integrity === VERDACCIO_INTEGRITY,
    `Verdaccio ${VERDACCIO_VERSION} integrity mismatch: expected ${VERDACCIO_INTEGRITY}, found ${integrity}`,
  );
}

/** @param {string} registryUrl @param {typeof fetch} fetchImpl @param {AbortSignal} signal */
async function waitForRegistry(registryUrl, fetchImpl = fetch, signal) {
  const deadline = performance.now() + 60_000;
  let lastError;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    try {
      const response = await fetchImpl(new URL('-/ping', registryUrl), {
        signal,
      });
      if (response.ok) {
        return;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await processKit.sleep(200);
  }
  throw new Error(
    `Verdaccio did not become ready at ${registryUrl}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

/** @param {string} registryUrl @param {typeof fetch} fetchImpl */
async function createRegistryUser(registryUrl, fetchImpl = fetch) {
  const username = 'ultramodern-acceptance';
  const response = await fetchImpl(
    new URL(`-/user/org.couchdb.user:${username}`, registryUrl),
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        _id: `org.couchdb.user:${username}`,
        name: username,
        password: 'ultramodern-acceptance-only',
        roles: [],
        type: 'user',
      }),
    },
  );
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `Could not create the ephemeral Verdaccio publisher (HTTP ${response.status}): ${body}`,
    );
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error('Verdaccio publisher response was not valid JSON');
  }
  assert(
    parsed !== null &&
      typeof parsed === 'object' &&
      'token' in parsed &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0,
    'Verdaccio publisher response did not include an authentication token',
  );
  return parsed.token;
}

// No *_config_registry keys: the .npmrc scopes the ephemeral registry to the
// cohort scope only, so external packuments and tarballs go direct to npmjs
// instead of proxying through Verdaccio. The acceptance profile hard-asserts
// the cohort's lockfile tarball provenance after install, so a silently
// ignored scope override cannot fall through to npmjs unnoticed.
/** @param {{userConfigPath:string,cacheDir:string,verifiedPackages?:readonly Pick<SeedPackage, 'targetName'|'version'>[]}} options */
function createRegistryEnv({
  userConfigPath,
  cacheDir,
  verifiedPackages = [],
}) {
  return {
    npm_config_cache: cacheDir,
    npm_config_userconfig: userConfigPath,
    // Source candidates cannot carry npm trusted-publisher evidence before
    // publication. Only exact artifacts verified by this registry are exempt;
    // public history, unrelated dependencies, and published acceptance retain
    // the consumer's normal no-downgrade policy.
    ...(verifiedPackages.length > 0 && {
      PNPM_CONFIG_TRUST_POLICY_EXCLUDE: JSON.stringify(
        verifiedPackages.map(pkg => `${pkg.targetName}@${pkg.version}`).sort(),
      ),
    }),
  };
}

/** @param {string} filePath @param {string} registryUrl @param {string} token @param {string} scope */
function writeRegistryUserConfig(filePath, registryUrl, token, scope) {
  const url = new URL(registryUrl);
  const authKey = `${url.host}${url.pathname}`.replace(/\/?$/u, '/');
  // The default registry is stated explicitly so the file is self-describing.
  // No always-auth: we hold no token for the npmjs default, and the
  // //host:_authToken line is already host-scoped to the ephemeral registry.
  fs.writeFileSync(
    filePath,
    [
      'registry=https://registry.npmjs.org/',
      `@${scope}:registry=${registryUrl}`,
      `//${authKey}:_authToken=${token}`,
      '',
    ].join('\n'),
  );
}

// Transport-only replacement for the seed loop's per-package `npm view`
// subprocess: one packument GET against the ephemeral registry. The two
// post-publish assertions on the returned dist stay unchanged.
/** @param {string} specifier @param {RegistryEndpoint} registry @param {typeof fetch} [fetchImpl] */
async function readRegistryDistFromPackument(
  specifier,
  registry,
  fetchImpl = fetch,
) {
  const atIndex = specifier.lastIndexOf('@');
  const name = specifier.slice(0, atIndex);
  const version = specifier.slice(atIndex + 1);
  const encodedName = name.startsWith('@')
    ? name.replace('/', '%2f')
    : encodeURIComponent(name);
  const response = await fetchImpl(new URL(encodedName, registry.registryUrl), {
    headers: { accept: 'application/json' },
  });
  assert(
    response.ok,
    `Registry packument for ${specifier} returned HTTP ${response.status}`,
  );
  /** @type {unknown} */
  const packument = await response.json();
  const missing = `Registry packument for ${specifier} is missing dist metadata`;
  assert(
    packument !== null &&
      typeof packument === 'object' &&
      'versions' in packument,
    missing,
  );
  const { versions } = packument;
  assert(
    versions !== null &&
      typeof versions === 'object' &&
      !Array.isArray(versions),
    missing,
  );
  /** @type {unknown} */
  const entry = Object.getOwnPropertyDescriptor(versions, version)?.value;
  assert(
    entry !== null && typeof entry === 'object' && 'dist' in entry,
    missing,
  );
  const { dist } = entry;
  assert(
    dist !== null &&
      typeof dist === 'object' &&
      'integrity' in dist &&
      typeof dist.integrity === 'string' &&
      dist.integrity.trim().length > 0 &&
      'shasum' in dist &&
      typeof dist.shasum === 'string' &&
      dist.shasum.trim().length > 0,
    missing,
  );
  return { integrity: dist.integrity, shasum: dist.shasum };
}

/** @param {SeedRelease} release @param {RegistryEndpoint} registry @param {string} authToken */
async function publishReleaseTarballs(
  release,
  registry,
  authToken,
  {
    publishPackageBufferImpl = publishPackageBuffer,
    readArtifactBytes = readVerifiedPackageArtifactBytes,
    readRegistryDistImpl = readRegistryDistFromPackument,
    fetchImpl = fetch,
  } = {},
) {
  const published = [];
  const packagesByTarget = new Map(
    release.packages.map(item => [item.targetName, item]),
  );
  // Strictly sequential over release.publishOrder — the seed path must remain
  // trivially correct; the dist read is transport-only (no fan-out).
  for (const targetName of release.publishOrder) {
    const item = packagesByTarget.get(targetName);
    assert(
      item,
      `Release publish order references missing package ${targetName}`,
    );
    const acceptedBytes = Buffer.from(
      readArtifactBytes(item, item.artifactPath),
    );
    await publishPackageBufferImpl(item, acceptedBytes, {
      acceptedTools: release.tools,
      authToken,
      provenance: false,
      registryUrl: registry.registryUrl,
      tag: release.release.tag,
    });
    verifyPackageArtifactBytes(item, acceptedBytes);
    const specifier = `${item.targetName}@${item.version}`;
    const dist = await readRegistryDistImpl(specifier, registry, fetchImpl);
    assert(
      dist.integrity === item.integrity,
      `${specifier} registry integrity mismatch after exact tarball publication`,
    );
    assert(
      dist.shasum === item.shasum,
      `${specifier} registry shasum mismatch after exact tarball publication`,
    );
    published.push({
      sourceName: item.sourceName,
      targetName: item.targetName,
      version: item.version,
      integrity: dist.integrity,
      shasum: dist.shasum,
    });
  }
  return published;
}

/** @param {string} releaseDir @param {Tools} acceptedTools @param {RegistryEndpoint} registry @param {string} authToken */
async function publishStagedSidecars(
  releaseDir,
  acceptedTools,
  registry,
  authToken,
  {
    loadRuntime = loadNpmPublishingRuntime,
    readRegistryDistImpl = readRegistryDistFromPackument,
    readSidecars = readStagedSidecars,
  } = {},
) {
  const { sidecars } = readSidecars(releaseDir);
  const runtime = loadRuntime();
  assertAcceptedPublishToolchain(acceptedTools, runtime);
  const registryUrl = new URL(registry.registryUrl);
  /** @type {`//${string}:_authToken`} */
  const authKey = `//${registryUrl.host}${registryUrl.pathname}:_authToken`;
  const published = [];

  for (const sidecar of sidecars) {
    /** @type {import('../../prepare-bleedingdev-packages/npm-buffer-publisher.mjs').PublishOptions} */
    const publishOptions = {
      access: 'public',
      defaultTag: 'latest',
      npmVersion: runtime.npmVersion,
      provenance: false,
      registry: registry.registryUrl,
    };
    publishOptions[authKey] = authToken;
    await runtime.publish(sidecar.packageJson, sidecar.bytes, publishOptions);
    const specifier = `${sidecar.name}@${sidecar.version}`;
    const dist = await readRegistryDistImpl(specifier, registry);
    assert(
      dist.integrity === sidecar.integrity,
      `${specifier} registry integrity mismatch after exact sidecar tarball publication`,
    );
    assert(
      dist.shasum === sidecar.shasum,
      `${specifier} registry shasum mismatch after exact sidecar tarball publication`,
    );
    published.push({
      name: sidecar.name,
      version: sidecar.version,
      integrity: sidecar.integrity,
      shasum: sidecar.shasum,
    });
  }

  return published;
}

/** @param {RegistryChild} child */
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill('SIGTERM');
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  try {
    await Promise.race([
      once(child, 'exit'),
      new Promise(resolve => {
        timer = setTimeout(resolve, 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
}

/** @param {{
 * release:SeedRelease,releaseDir:string,rootDir:string,storeDir?:string|undefined,pnpmExecutable?:string,
 * fetchImpl?:typeof fetch,runImpl?:IntegrityProbe,
 * spawnImpl?:(command:string,args:string[],options:LaunchOptions)=>RegistryChild,
 * leasePortImpl?:(host:string)=>Promise<{port:number,release:()=>Promise<number>}>,
 * publishReleaseTarballsImpl?:typeof publishReleaseTarballs,
 * publishStagedSidecarsImpl?:typeof publishStagedSidecars
 * }} options */
async function startEphemeralRegistry({
  release,
  releaseDir,
  rootDir,
  storeDir,
  pnpmExecutable = 'pnpm',
  fetchImpl = fetch,
  runImpl = runChecked,
  spawnImpl = spawn,
  leasePortImpl = leasePort,
  publishReleaseTarballsImpl = publishReleaseTarballs,
  publishStagedSidecarsImpl = publishStagedSidecars,
}) {
  const { targetScope } = release;
  assert(targetScope, 'Registry seed requires a release target scope');
  const packageManagerEnv =
    storeDir === undefined
      ? undefined
      : createAcceptancePackageManagerEnv(rootDir, {}, undefined, process.env, {
          storeDir,
        });
  assertVerdaccioDistributionIntegrity(runImpl, packageManagerEnv);
  const configPath = path.join(rootDir, 'verdaccio.yaml');
  const storageDir = path.join(rootDir, 'storage');
  const htpasswdPath = path.join(rootDir, 'htpasswd');
  const userConfigPath = path.join(rootDir, '.npmrc');
  const cacheDir = path.join(rootDir, 'npm-cache');
  fs.mkdirSync(rootDir, { recursive: true });
  const hasSidecars =
    release.sidecars !== null && release.sidecars !== undefined;
  const sidecarNames = hasSidecars
    ? readStagedSidecars(releaseDir).sidecars.map(sidecar => sidecar.name)
    : [];
  /** @param {string[]} cohortNames */
  const writeConfig = cohortNames =>
    fs.writeFileSync(
      configPath,
      createVerdaccioConfig({
        storageDir,
        htpasswdPath,
        scope: targetScope,
        sidecarNames,
        cohortNames,
      }),
    );
  // File staging does not use a port. Allocate only when ready to launch.
  writeConfig(release.packages.map(item => item.targetName));
  const portLease = await leasePortImpl(registryHost);
  const { port } = portLease;
  const registryUrl = `http://${registryHost}:${port}/`;
  /** @type {RegistryChild | undefined} */
  let child;
  const startChild = async () => {
    const startedChild = spawnImpl(
      pnpmExecutable,
      verdaccioDlxArgs(configPath, port),
      {
        cwd: rootDir,
        env: createProcessEnv(packageManagerEnv ?? {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child = startedChild;
    let output = '';
    for (const stream of [startedChild.stdout, startedChild.stderr]) {
      stream?.on('data', chunk => {
        output = (output + String(chunk)).slice(-65_536);
      });
    }
    const readiness = new AbortController();
    const { promise: exited, reject } = Promise.withResolvers();
    /** @param {number|null} code @param {NodeJS.Signals|null} signal */
    const onExit = (code, signal) =>
      reject(
        new Error(
          `Verdaccio exited before readiness (code ${code}, signal ${signal})\n${output}`,
        ),
      );
    startedChild.once('exit', onExit);
    startedChild.once('error', reject);
    try {
      await Promise.race([
        waitForRegistry(registryUrl, fetchImpl, readiness.signal),
        exited,
      ]);
    } finally {
      readiness.abort();
      startedChild.removeListener('exit', onExit);
      startedChild.removeListener('error', reject);
    }
    return startedChild;
  };

  try {
    await portLease.release();
    const seedChild = await startChild();
    const token = await createRegistryUser(registryUrl, fetchImpl);
    writeRegistryUserConfig(userConfigPath, registryUrl, token, targetScope);
    const registry = {
      registryUrl,
      userConfigPath,
      env: createRegistryEnv({ userConfigPath, cacheDir }),
      tool: {
        name: 'verdaccio',
        version: VERDACCIO_VERSION,
        specifier: VERDACCIO_SPECIFIER,
        integrity: VERDACCIO_INTEGRITY,
      },
    };
    // Stdout-only seed timing so the seed phase is attributable in job logs;
    // never routed into the receipt. Sidecars publish first because the staged
    // cohort image package aliases them by exact registry version.
    const seedStartedAt = Date.now();
    console.log('[registry] seed start');
    const sidecars = hasSidecars
      ? await publishStagedSidecarsImpl(
          releaseDir,
          release.tools,
          registry,
          token,
        )
      : [];
    const published = await publishReleaseTarballsImpl(
      release,
      registry,
      token,
      { fetchImpl },
    );
    // Publishing with an uplink would conflict with already published releases.
    // Once accepted bytes are local, restore history for the consumer install.
    await stopChild(seedChild);
    writeConfig([]);
    const consumerChild = await startChild();
    const env = createRegistryEnv({
      userConfigPath,
      cacheDir,
      verifiedPackages: release.packages,
    });
    console.log(`[registry] seed end (${Date.now() - seedStartedAt}ms)`);
    return {
      ...registry,
      env,
      sidecars,
      published,
      stop: () => stopChild(consumerChild),
    };
  } catch (error) {
    if (child !== undefined) await stopChild(child);
    throw error;
  }
}

export {
  assertVerdaccioDistributionIntegrity,
  createRegistryEnv,
  createVerdaccioConfig,
  publishReleaseTarballs,
  publishStagedSidecars,
  readRegistryDistFromPackument,
  startEphemeralRegistry,
  VERDACCIO_INTEGRITY,
  VERDACCIO_SPECIFIER,
  VERDACCIO_UPSTREAM,
  VERDACCIO_VERSION,
  verdaccioDlxArgs,
  writeRegistryUserConfig,
};
