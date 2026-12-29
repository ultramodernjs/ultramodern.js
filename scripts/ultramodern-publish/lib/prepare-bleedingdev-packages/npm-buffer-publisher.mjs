// Consumer: publish-bleedingdev.yml OIDC publication of accepted tarball bytes.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { sleep } from './commands.mjs';
import { npmRegistryOrigin, repoRoot } from './constants.mjs';
import validationKit from '../../../lib/validation-kit.js';
import { verifyPackageArtifactBytes } from './release-artifacts.mjs';

/** @type {(value:unknown, label:string) => asserts value is string} */
const assertNonEmptyString = validationKit.assertNonEmptyString;
const npmRegistryUrl = `${npmRegistryOrigin}/`;
const githubActionsOidcHostSuffix = '.actions.githubusercontent.com';
/**
 * @typedef {import('./release-artifacts.mjs').ReleasePackage} Artifact
 * @typedef {Record<string, string | undefined>} Environment
 * @typedef {{registryUrl?: string, publishConcurrency?: number | string}} PreflightOptions
 * @typedef {{acceptedTools?: unknown, tag: string, registryUrl?: string}} Publication
 * @typedef {{access:'public', defaultTag:string, npmVersion:string, provenance:boolean, registry:string, timeout?:number, [key:`//${string}:_authToken`]:string}} PublishOptions
 * @typedef {{libnpmpublishVersion:string, npmVersion:string, publish(manifest:ReturnType<typeof acceptedPackageManifest>, bytes:Buffer, options:PublishOptions):Promise<unknown>}} Runtime
 * @typedef {{env?:Environment, fetchImpl?:typeof fetch, registryUrl?:string}} TokenOptions
 * @typedef {{env?:Environment, fetchImpl?:typeof fetch, requestToken?:typeof requestTrustedPublishingToken}} TokenDependencies
 */
/** @type {Runtime | undefined} */
let cachedNpmPublishingRuntime;

/**
 * @param {string} value
 */
function assertPublishRegistryUrl(value) {
  let registry;
  try {
    registry = new URL(value);
  } catch (error) {
    throw new Error('Publish registry URL is invalid', { cause: error });
  }
  if (
    !['http:', 'https:'].includes(registry.protocol) ||
    registry.username !== '' ||
    registry.password !== '' ||
    registry.search !== '' ||
    registry.hash !== '' ||
    !registry.pathname.endsWith('/')
  ) {
    throw new Error(`Publish registry URL is unsafe: ${registry.href}`);
  }
  return registry;
}

/**
 * @param {string} value
 */
function assertNpmRegistryUrl(value) {
  const registry = assertPublishRegistryUrl(value);
  if (registry.href !== npmRegistryUrl) {
    throw new Error(`Trusted publishing requires registry ${npmRegistryUrl}`);
  }
  return registry;
}

/**
 * @param {string} packageName
 */
function escapedPackageName(packageName) {
  if (!/^@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*$/u.test(packageName)) {
    throw new Error(`Trusted publishing requires a valid scoped package name: ${packageName}`);
  }
  return packageName.replace('/', '%2f');
}

/**
 * @param {unknown} acceptedTools
 * @param {Pick<Runtime, 'npmVersion'>} runtime
 */
function assertAcceptedPublishToolchain(acceptedTools, runtime) {
  if (
    acceptedTools === null ||
    typeof acceptedTools !== 'object' ||
    Array.isArray(acceptedTools) ||
    JSON.stringify(Object.keys(acceptedTools).sort()) !==
      JSON.stringify(['node', 'npm', 'pnpm']) ||
    !('node' in acceptedTools) ||
    !('npm' in acceptedTools)
  ) {
    throw new Error('Trusted publishing requires the accepted release toolchain');
  }
  if (acceptedTools.node !== process.version) {
    throw new Error(
      `Trusted publishing Node.js drift: accepted ${String(acceptedTools.node)}, active ${process.version}`,
    );
  }
  if (acceptedTools.npm !== runtime.npmVersion) {
    throw new Error(
      `Trusted publishing npm drift: accepted ${String(acceptedTools.npm)}, active ${runtime.npmVersion}`,
    );
  }
}

/**
 * @param {Artifact} item
 * @param {Buffer} acceptedBytes
 */
function acceptedPackageManifest(item, acceptedBytes) {
  if (!Buffer.isBuffer(acceptedBytes)) {
    throw new Error(`${item.targetName} accepted publish input must be a Buffer`);
  }
  const manifest = verifyPackageArtifactBytes(item, acceptedBytes).packageJson;
  if (Object.hasOwn(manifest, 'tag')) {
    throw new Error(
      `${item.targetName} accepted package manifest must not declare top-level tag`,
    );
  }
  for (const key of ['registry', 'tag']) {
    if (Object.hasOwn(manifest.publishConfig ?? {}, key)) {
      throw new Error(
        `${item.targetName} accepted package publishConfig must not declare ${key}`,
      );
    }
  }
  return manifest;
}

/**
 * @param {typeof execFileSync} [runner]
 * @returns {Runtime}
 */
function loadNpmPublishingRuntime(runner = execFileSync) {
  if (runner === execFileSync && cachedNpmPublishingRuntime !== undefined) {
    return cachedNpmPublishingRuntime;
  }
  let globalRoot;
  try {
    globalRoot = String(
      runner('npm', ['root', '--global'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    ).trim();
  } catch (error) {
    throw new Error('Cannot resolve the active npm installation for publishing', {
      cause: error,
    });
  }
  assertNonEmptyString(globalRoot, 'Active npm global module root');
  const npmPackageJsonPath = path.join(globalRoot, 'npm', 'package.json');
  try {
    const requireFromNpm = createRequire(npmPackageJsonPath);
    const npmPackageJson = requireFromNpm(npmPackageJsonPath);
    const libnpmpublish = requireFromNpm('libnpmpublish');
    const libnpmpublishPackageJson = requireFromNpm(
      'libnpmpublish/package.json',
    );
    if (typeof libnpmpublish?.publish !== 'function') {
      throw new Error('libnpmpublish.publish is unavailable');
    }
    assertNonEmptyString(npmPackageJson?.version, 'Active npm version');
    assertNonEmptyString(
      libnpmpublishPackageJson?.version,
      'npm-bundled libnpmpublish version',
    );
    /** @type {Runtime} */
    const runtime = Object.freeze({
      libnpmpublishVersion: libnpmpublishPackageJson.version,
      npmVersion: npmPackageJson.version,
      publish: libnpmpublish.publish,
    });
    if (runner === execFileSync) {
      cachedNpmPublishingRuntime = runtime;
    }
    return runtime;
  } catch (error) {
    throw new Error(
      `The active npm installation at ${npmPackageJsonPath} does not provide a usable buffer publisher`,
      { cause: error },
    );
  }
}

/**
 * @param {Response} response
 * @param {string} label
 * @returns {Promise<unknown>}
 */
async function readJsonResponse(response, label) {
  if (!Boolean(response?.ok)) {
    throw new Error(`${label} returned HTTP ${String(response?.status ?? '<unknown>')}`);
  }
  if (typeof response.json !== 'function') {
    throw new Error(`${label} returned a malformed response`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${label} did not return valid JSON`, { cause: error });
  }
}

/**
 * @param {string | undefined} value
 * @param {URL} registry
 */
function githubOidcUrl(value, registry) {
  assertNonEmptyString(value, 'ACTIONS_ID_TOKEN_REQUEST_URL');
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw new Error('ACTIONS_ID_TOKEN_REQUEST_URL is invalid', { cause: error });
  }
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith(githubActionsOidcHostSuffix) ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== ''
  ) {
    throw new Error(
      'ACTIONS_ID_TOKEN_REQUEST_URL must be an authenticated GitHub Actions HTTPS endpoint',
    );
  }
  url.searchParams.set('audience', `npm:${registry.hostname}`);
  return url;
}

/**
 * @param {string} packageName
 * @param {TokenOptions} [options]
 */
async function requestTrustedPublishingToken(
  packageName,
  {
    env = process.env,
    fetchImpl = globalThis.fetch,
    registryUrl = npmRegistryUrl,
  } = {},
) {
  if (env['GITHUB_ACTIONS'] !== 'true') {
    throw new Error('npm trusted publishing token exchange requires GitHub Actions');
  }
  assertNonEmptyString(
    env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'],
    'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  );
  if (typeof fetchImpl !== 'function') {
    throw new Error('npm trusted publishing token exchange requires fetch');
  }
  const registry = assertNpmRegistryUrl(registryUrl);
  const oidcUrl = githubOidcUrl(env['ACTIONS_ID_TOKEN_REQUEST_URL'], registry);
  let oidcResponse;
  try {
    oidcResponse = await fetchImpl(oidcUrl, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${env['ACTIONS_ID_TOKEN_REQUEST_TOKEN']}`,
      },
      method: 'GET',
      redirect: 'error',
    });
  } catch (error) {
    throw new Error('GitHub Actions OIDC request failed', { cause: error });
  }
  const oidc = await readJsonResponse(
    oidcResponse,
    'GitHub Actions OIDC request',
  );
  const oidcToken = typeof oidc === 'object' && oidc !== null && 'value' in oidc ? oidc.value : undefined;
  assertNonEmptyString(oidcToken, 'GitHub Actions OIDC token');

  const exchangeUrl = new URL(
    `/-/npm/v1/oidc/token/exchange/package/${escapedPackageName(packageName)}`,
    registry,
  );
  let exchangeResponse;
  try {
    exchangeResponse = await fetchImpl(exchangeUrl, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${oidcToken}`,
      },
      method: 'POST',
      redirect: 'error',
    });
  } catch (error) {
    throw new Error(`npm trusted publishing exchange failed for ${packageName}`, {
      cause: error,
    });
  }
  const exchange = await readJsonResponse(
    exchangeResponse,
    `npm trusted publishing exchange for ${packageName}`,
  );
  const exchangeToken = typeof exchange === 'object' && exchange !== null && 'token' in exchange ? exchange.token : undefined;
  assertNonEmptyString(exchangeToken, 'npm trusted publishing token');
  return exchangeToken;
}

const maxPreflightConcurrency = 8;
const preflightTokenRetryAttempts = 2;
const preflightTokenRetryDelayMs = 1000;
const preflightTokenStatusPattern = /returned HTTP (\d{3})$/u;

/**
 * @param {PreflightOptions} options
 * @param {Environment} env
 */
function resolvePreflightConcurrency(options, env) {
  const requested = Number(
    options?.publishConcurrency ?? env?.['PUBLISH_CONCURRENCY'],
  );
  if (!Number.isInteger(requested) || requested < 1) {
    return 1;
  }
  return Math.min(requested, maxPreflightConcurrency);
}

// A throttled or unavailable registry says nothing about whether trusted
// publishing is configured, so it is retried and then reported as throttling.
/**
 * @param {unknown} error
 */
function isThrottledPreflightTokenError(error) {
  const match = preflightTokenStatusPattern.exec(
    error instanceof Error ? error.message : '',
  );
  if (match === null) {
    return false;
  }
  const status = Number(match[1]);
  return status === 429 || status >= 500;
}

/**
 * @param {Iterable<{targetName:string}>} items
 * @param {PreflightOptions} options
 * @param {TokenDependencies & {wait?: typeof sleep}} [dependencies]
 */
async function preflightTrustedPublishingPackages(
  items,
  options,
  {
    env = process.env,
    fetchImpl = globalThis.fetch,
    requestToken = requestTrustedPublishingToken,
    wait = sleep,
  } = {},
) {
  const registry = assertNpmRegistryUrl(options.registryUrl ?? npmRegistryUrl);
  const entries = [...items];
  /** @type {({error:unknown, throttled?:boolean} | undefined)[]} */
  const outcomes = new Array(entries.length);
  /** @param {{targetName:string}} item */
  const attemptToken = async item => {
    let lastError;
    for (let attempt = 1; attempt <= preflightTokenRetryAttempts; attempt += 1) {
      try {
        await requestToken(item.targetName, {
          env,
          fetchImpl,
          registryUrl: registry.href,
        });
        return undefined;
      } catch (error) {
        lastError = error;
        if (!isThrottledPreflightTokenError(error)) {
          return { error };
        }
        if (attempt < preflightTokenRetryAttempts) {
          await wait(preflightTokenRetryDelayMs * attempt);
        }
      }
    }
    return { error: lastError, throttled: true };
  };
  const workers = Math.min(
    resolvePreflightConcurrency(options, env),
    entries.length,
  );
  const pending = entries.entries();
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (const [index, item] of pending) {
        outcomes[index] = await attemptToken(item);
      }
    }),
  );

  const failures = [];
  for (const [index, item] of entries.entries()) {
    const outcome = outcomes[index];
    if (outcome === undefined) {
      continue;
    }
    const detail =
      outcome.error instanceof Error
        ? outcome.error.message
        : String(outcome.error);
    failures.push(
      `${item.targetName}: ${
        outcome.throttled === true
          ? `token exchange stayed throttled after ${preflightTokenRetryAttempts} attempts; ${detail}`
          : detail
      }`,
    );
  }
  if (failures.length > 0) {
    throw new Error(
      [
        `npm trusted publishing preflight failed for ${failures.length} of ${entries.length} package(s):`,
        ...failures,
      ].join('\n'),
    );
  }
}

/**
 * @param {Artifact} item
 * @param {Buffer} acceptedBytes
 * @param {Publication} options
 * @param {TokenDependencies & {loadRuntime?:()=>Runtime}} [dependencies]
 */
async function publishAcceptedPackage(
  item,
  acceptedBytes,
  options,
  {
    env = process.env,
    fetchImpl = globalThis.fetch,
    loadRuntime = loadNpmPublishingRuntime,
    requestToken = requestTrustedPublishingToken,
  } = {},
) {
  const registry = assertNpmRegistryUrl(options.registryUrl ?? npmRegistryUrl);
  const runtime = loadRuntime();
  assertAcceptedPublishToolchain(options.acceptedTools, runtime);
  assertNonEmptyString(options.tag, 'Publish dist-tag');
  acceptedPackageManifest(item, acceptedBytes);
  const token = await requestToken(item.targetName, {
    env,
    fetchImpl,
    registryUrl: registry.href,
  });
  return publishPackageBuffer(
    item,
    acceptedBytes,
    {
      acceptedTools: options.acceptedTools,
      authToken: token,
      provenance: true,
      registryUrl: registry.href,
      tag: options.tag,
    },
    { runtime },
  );
}

// libnpmpublish hands its options to sigstore.attest, whose Rekor and Fulcio
// requests otherwise time out after 5s. A Rekor that logs the entry but answers
// later makes the client retry its own entry into a fatal 409. Give signing the
// registry's own 5 minute default instead.
const npmPublishTimeoutMs = 5 * 60 * 1000;

/**
 * @param {Artifact} item
 * @param {Buffer} acceptedBytes
 * @param {{acceptedTools?:unknown, authToken:string, provenance:boolean, registryUrl:string, tag:string}} options
 * @param {{runtime?:Runtime}} [dependencies]
 */
async function publishPackageBuffer(
  item,
  acceptedBytes,
  { acceptedTools, authToken, provenance, registryUrl, tag },
  { runtime = loadNpmPublishingRuntime() } = {},
) {
  const registry = assertPublishRegistryUrl(registryUrl);
  assertAcceptedPublishToolchain(acceptedTools, runtime);
  assertNonEmptyString(authToken, 'Publish registry authentication token');
  assertNonEmptyString(tag, 'Publish dist-tag');
  if (typeof provenance !== 'boolean') {
    throw new Error('Publish provenance mode must be explicit');
  }
  const manifest = acceptedPackageManifest(item, acceptedBytes);
  /** @type {`//${string}:_authToken`} */
  const authKey = `//${registry.host}${registry.pathname}:_authToken`;
  /** @type {PublishOptions} */
  const publishOptions = {
    access: 'public',
    defaultTag: tag,
    npmVersion: runtime.npmVersion,
    provenance,
    registry: registry.href,
    timeout: npmPublishTimeoutMs,
  };
  publishOptions[authKey] = authToken;
  await runtime.publish(manifest, acceptedBytes, publishOptions);
  return {
    libnpmpublishVersion: runtime.libnpmpublishVersion,
    npmVersion: runtime.npmVersion,
  };
}

/**
 * @param {Artifact} item
 * @param {Buffer} acceptedBytes
 * @param {Publication} options
 * @param {{loadRuntime?:()=>Pick<Runtime, 'npmVersion'> & Partial<Omit<Runtime, 'npmVersion'>>}} [dependencies]
 */
function validateAcceptedPackageDryRun(
  item,
  acceptedBytes,
  options,
  { loadRuntime = loadNpmPublishingRuntime } = {},
) {
  const registry = assertNpmRegistryUrl(options.registryUrl ?? npmRegistryUrl);
  const runtime = loadRuntime();
  assertAcceptedPublishToolchain(options.acceptedTools, runtime);
  assertNonEmptyString(options.tag, 'Publish dist-tag');
  const manifest = acceptedPackageManifest(item, acceptedBytes);
  return {
    bytes: acceptedBytes.length,
    libnpmpublishVersion: runtime.libnpmpublishVersion,
    manifest: { name: manifest.name, version: manifest.version },
    npmVersion: runtime.npmVersion,
    registry: registry.href,
    tag: options.tag,
  };
}

export {
  assertAcceptedPublishToolchain,
  loadNpmPublishingRuntime,
  preflightTrustedPublishingPackages,
  publishAcceptedPackage,
  publishPackageBuffer,
  requestTrustedPublishingToken,
  validateAcceptedPackageDryRun,
};
