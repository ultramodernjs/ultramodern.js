// Read-only registry transport and artifact checks. No publication credentials or writes.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import validationKit from '../../../lib/validation-kit.js';
import { sleep } from './commands.mjs';
import {
  npmRegistryOrigin,
  repoRoot,
  transientNpmPublishErrorPatterns,
} from './constants.mjs';
import { registryPropagationDelaysMs } from './registry-propagation.mjs';

const { assertNonEmptyString, isPlainObject } = validationKit;
const execFileAsync = promisify(execFile);

/**
 * @typedef {{fetchImpl?: typeof fetch, wait?: typeof sleep, retryDelayMs?: number}} ReadOptions
 * @typedef {{'dist-tags'?: Record<string,unknown>, versions?: Record<string,{dist?: Record<string,unknown>}>}} Packument
 * @typedef {{targetName:string,version:string} & Partial<Pick<Parameters<typeof import('./release-artifacts.mjs').readVerifiedPackageArtifactBytes>[0], 'integrity'|'sha256'|'shasum'|'size'>>} Candidate
 * @typedef {{integrity?:unknown, shasum?:unknown, tarball?:unknown}} Dist
 */

// Walks the cause chain: undici reports a reset as `TypeError: fetch failed`
// and keeps the ECONNRESET/ETIMEDOUT code on `cause`.
/**
 * @param {unknown} error
 */
function isTransientNpmPublishError(error) {
  const output = [];
  for (
    let current = error;
    current !== null && typeof current === 'object';
    current = 'cause' in current ? current.cause : undefined
  ) {
    output.push(
      current instanceof Error ? current.message : '',
      'code' in current && typeof current.code === 'string' ? current.code : '',
      'stdout' in current && typeof current.stdout === 'string'
        ? current.stdout
        : '',
      'stderr' in current && typeof current.stderr === 'string'
        ? current.stderr
        : '',
    );
  }
  const text = output.join('\n');
  return transientNpmPublishErrorPatterns.some(pattern => pattern.test(text));
}

/**
 * @template Input, Output
 * @param {Iterable<Input>} items
 * @param {number} limit
 * @param {(item: Input, index: number) => Promise<Output>} mapper
 * @returns {Promise<Output[]>}
 */
async function mapWithConcurrency(items, limit, mapper) {
  const entries = [...items];
  /** @type {Output[]} */
  const results = new Array(entries.length);
  const workers = Math.min(Math.max(1, limit), entries.length);
  /** @type {({error: unknown}|undefined)[]} */
  const failures = new Array(entries.length);
  const pending = entries.entries();
  const worker = async () => {
    for (const [index, item] of pending) {
      try {
        results[index] = await mapper(item, index);
      } catch (error) {
        failures[index] = { error };
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  const failure = failures.find(result => result !== undefined);
  if (failure !== undefined) throw failure.error;
  return results;
}

/**
 * @param {string} packageName
 * @param {string} version
 * @param {{
 *   registryUrl?: string, cwd?: string, env?: NodeJS.ProcessEnv, optional?: boolean,
 *   run?: (command: string, args: string[], options: {cwd: string, env: NodeJS.ProcessEnv | undefined, encoding: 'utf-8'}) => Promise<{stdout: string}>
 * }} [options]
 */
async function resolveRegistryPackageDist(
  packageName,
  version,
  {
    registryUrl,
    run = execFileAsync,
    cwd = repoRoot,
    env,
    optional = false,
  } = {},
) {
  const specifier = `${packageName}@${version}`;
  try {
    const { stdout } = await run(
      'npm',
      [
        'view',
        specifier,
        'dist',
        '--json',
        ...(registryUrl === undefined ? [] : ['--registry', registryUrl]),
      ],
      { cwd, env, encoding: 'utf-8' },
    );
    /** @type {unknown} */
    const value = JSON.parse(stdout);
    if (typeof value !== 'object' || value === null || !isPlainObject(value)) {
      throw new Error(`${specifier} returned invalid registry dist metadata`);
    }
    return value;
  } catch (error) {
    if (optional && isRegistryNotFoundError(error)) return null;
    throw new Error(
      `Registry dist state is uncertain for ${specifier}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * @param {unknown} error
 */
function isRegistryNotFoundError(error) {
  const output = [
    error instanceof Error ? error.message : '',
    typeof error === 'object' &&
    error !== null &&
    'stdout' in error &&
    typeof error.stdout === 'string'
      ? error.stdout
      : '',
    typeof error === 'object' &&
    error !== null &&
    'stderr' in error &&
    typeof error.stderr === 'string'
      ? error.stderr
      : '',
  ].join('\n');
  return (
    /\bE404\b/u.test(output) ||
    /404 Not Found/u.test(output) ||
    /is not in this registry/u.test(output)
  );
}

// Every registry read must see the origin, not a CDN or npm-cache copy: the
// post-publish poll is waiting for a version that a cached packument (or a
// cached 404 on the attestations endpoint) would never show. The request
// headers alone do not reach it: registry.npmjs.org answers a plain packument
// GET from its CDN copy (cf-cache-status HIT, up to max-age=300 old) whatever
// cache-control the client sends. `?write=true` is the packument the npm CLI
// reads before it writes, and the CDN passes it to the origin
// (cf-cache-status DYNAMIC). The attestations endpoint is already DYNAMIC.
const registryOriginRequestInit = Object.freeze({
  cache: 'no-store',
  headers: Object.freeze({
    accept: 'application/json',
    'cache-control': 'no-cache',
  }),
  method: 'GET',
  redirect: 'error',
});

/**
 * @param {string} packageName
 */
function pinnedRegistryPackageMetadataUrl(packageName) {
  assertNonEmptyString(packageName, 'Registry package name');
  return `${npmRegistryOrigin}/${encodeURIComponent(packageName)}?write=true`;
}

/**
 * @param {string} packageName
 * @param {typeof fetch} [fetchImpl]
 */
async function fetchRegistryPackageMetadata(
  packageName,
  fetchImpl = globalThis.fetch,
) {
  const metadataUrl = pinnedRegistryPackageMetadataUrl(packageName);
  if (typeof fetchImpl !== 'function') {
    throw new Error(`${packageName} registry metadata fetch is unavailable`);
  }
  let response;
  try {
    response = await fetchImpl(metadataUrl, registryOriginRequestInit);
  } catch (error) {
    throw new Error(
      `${packageName} registry metadata request failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (!response?.ok) {
    throw new Error(
      `${packageName} registry metadata returned HTTP ${String(
        response?.status ?? '<unknown>',
      )}`,
    );
  }
  if (typeof response.json !== 'function') {
    throw new Error(`${packageName} registry metadata response is malformed`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${packageName} registry metadata is not valid JSON`, {
      cause: error,
    });
  }
}

const registryPackumentAttempts = 4;
const registryPackumentRetryDelayMs = 1000;
const throttledRegistryMetadataMarker = 'registry metadata stayed throttled';
const registryMetadataStatusPattern =
  /registry metadata returned HTTP (\d{3})$/u;

/**
 * @param {unknown} error
 */
function registryMetadataStatus(error) {
  const match = registryMetadataStatusPattern.exec(
    error instanceof Error ? error.message : '',
  );
  return match !== null ? Number(match[1]) : undefined;
}

/**
 * @param {unknown} error
 */
function isRegistryMetadataNotFoundError(error) {
  return registryMetadataStatus(error) === 404;
}

/**
 * @param {unknown} error
 */
function isTransientRegistryMetadataError(error) {
  const status = registryMetadataStatus(error);
  if (status === 429 || (status !== undefined && status >= 500)) {
    return true;
  }
  return isTransientNpmPublishError(error);
}

/**
 * @param {unknown} error
 */
function isThrottledRegistryMetadataError(error) {
  return (
    error instanceof Error &&
    error.message.includes(throttledRegistryMetadataMarker)
  );
}

/**
 * @param {string} packageName
 * @param {ReadOptions} overrides
 */
async function fetchRegistryPackumentWithRetry(packageName, overrides) {
  const wait = overrides.wait ?? sleep;
  const retryDelayMs = overrides.retryDelayMs ?? registryPackumentRetryDelayMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetchRegistryPackageMetadata(
        packageName,
        overrides.fetchImpl,
      );
    } catch (error) {
      if (attempt >= registryPackumentAttempts) {
        if (registryMetadataStatus(error) === 429) {
          throw new Error(
            `${packageName} ${throttledRegistryMetadataMarker} after ${registryPackumentAttempts} attempts`,
            { cause: error },
          );
        }
        throw error;
      }
      if (!isTransientRegistryMetadataError(error)) {
        throw error;
      }
      await wait(retryDelayMs * attempt);
    }
  }
}

// Memoized for the process so one packument answers both preflight phases. The
// post-publish propagation poll must keep using lookupRegistryPackageDist:
// a memoized packument would never observe the version it is waiting for.
/** @type {Map<string,ReturnType<typeof fetchRegistryPackumentWithRetry>>} */
const registryPackumentCache = new Map();

/**
 * @param {string} packageName
 * @param {ReadOptions} [overrides]
 */
async function lookupRegistryPackument(packageName, overrides = {}) {
  if (overrides.fetchImpl != null) {
    return fetchRegistryPackumentWithRetry(packageName, overrides);
  }
  let pending = registryPackumentCache.get(packageName);
  if (pending === undefined) {
    pending = fetchRegistryPackumentWithRetry(packageName, overrides).catch(
      error => {
        registryPackumentCache.delete(packageName);
        throw error;
      },
    );
    registryPackumentCache.set(packageName, pending);
  }
  return pending;
}

/**
 * @param {Packument} packument
 * @param {string} packageName
 * @param {string} tag
 */
function registryPackumentDistTag(packument, packageName, tag) {
  const distTags = packument?.['dist-tags'];
  if (distTags === undefined || !isPlainObject(distTags)) {
    throw new Error(`${packageName} returned invalid registry dist-tags`);
  }
  return typeof distTags[tag] === 'string' ? distTags[tag] : undefined;
}

// `null` is reserved for a genuinely absent version; a malformed versions map
// or a version entry without usable dist metadata must throw so it can never
// be mistaken for "not published yet".
/**
 * @param {Packument} packument
 * @param {string} packageName
 * @param {string} version
 */
function registryPackumentDist(packument, packageName, version) {
  const versions = packument?.versions;
  if (versions === undefined || !isPlainObject(versions)) {
    throw new Error(
      `${packageName} returned invalid registry versions metadata`,
    );
  }
  if (!Object.hasOwn(versions, version)) {
    return null;
  }
  const dist = versions[version]?.dist;
  if (dist === undefined || !isPlainObject(dist)) {
    throw new Error(
      `${packageName}@${version} registry version entry has no dist metadata`,
    );
  }
  return dist;
}

// The abbreviated document pnpm and npm install from, read exactly as they read
// it: the plain packument URL with their accept header, so it is the CDN copy
// (cf-cache-status HIT, `vary: accept`, max-age=300), not the origin. Only
// this view says whether an install started now resolves the new version.
const registryInstallViewRequestInit = Object.freeze({
  headers: Object.freeze({
    accept:
      'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*',
  }),
  method: 'GET',
  redirect: 'error',
});

/**
 * @param {string} packageName
 * @param {string} tag
 * @param {string} version
 * @param {typeof fetch} [fetchImpl]
 */
async function readRegistryInstallView(
  packageName,
  tag,
  version,
  fetchImpl = globalThis.fetch,
) {
  assertNonEmptyString(packageName, 'Registry package name');
  const url = `${npmRegistryOrigin}/${encodeURIComponent(packageName)}`;
  let document;
  try {
    const response = await fetchImpl(url, registryInstallViewRequestInit);
    if (!response?.ok) {
      throw new Error(`HTTP ${String(response?.status ?? '<unknown>')}`);
    }
    document = await response.json();
  } catch (error) {
    // The origin already serves this version, so a failed read of the cached
    // copy is a pending state the caller's bounded schedule waits out.
    return {
      settled: false,
      detail: `${packageName} install metadata read failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const listed = isPlainObject(document?.versions?.[version]);
  const tagged = document?.['dist-tags']?.[tag];
  return listed && tagged === version
    ? { settled: true, value: version }
    : {
        settled: false,
        detail: `${packageName} install metadata ${listed ? 'lists' : 'does not list'} ${version} and tags ${tag} as ${String(tagged)}`,
      };
}

// Uncached origin reads, never memoized: `null` means the package is absent.
/**
 * @param {string} packageName
 * @param {ReadOptions} [overrides]
 */
async function readFreshRegistryPackument(packageName, overrides = {}) {
  try {
    return await fetchRegistryPackumentWithRetry(packageName, overrides);
  } catch (error) {
    if (isRegistryMetadataNotFoundError(error)) return null;
    throw error;
  }
}

/**
 * @param {string} packageName
 * @param {string} tag
 * @param {ReadOptions} [overrides]
 */
async function lookupRegistryDistTag(packageName, tag, overrides) {
  const packument = await readFreshRegistryPackument(packageName, overrides);
  return packument === null
    ? undefined
    : registryPackumentDistTag(packument, packageName, tag);
}

/**
 * @param {string} packageName
 * @param {string} version
 * @param {ReadOptions} [overrides]
 */
async function lookupRegistryPackageDist(packageName, version, overrides) {
  const packument = await readFreshRegistryPackument(packageName, overrides);
  return packument === null
    ? null
    : registryPackumentDist(packument, packageName, version);
}

/**
 * @param {Candidate} item
 * @param {Dist|null} dist
 */
function assertRegistryDistMatches(item, dist) {
  const mismatches = [];
  if (typeof item.integrity !== 'string' || dist?.integrity !== item.integrity) {
    mismatches.push(
      `integrity expected ${item.integrity}, found ${String(dist?.integrity)}`,
    );
  }
  if (typeof item.shasum !== 'string' || dist?.shasum !== item.shasum) {
    mismatches.push(
      `shasum expected ${item.shasum}, found ${String(dist?.shasum)}`,
    );
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Registry artifact identity mismatch for ${item.targetName}@${item.version}: ${mismatches.join(
        '; ',
      )}`,
    );
  }
}

/**
 * @param {Candidate} item
 * @param {unknown} value
 */
function pinnedRegistryTarballUrl(item, value) {
  if (typeof value !== 'string' || value.trim() !== value || value === '') {
    throw new Error(
      `${item.targetName}@${item.version} is missing dist.tarball`,
    );
  }
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw new Error(
      `${item.targetName}@${item.version} registry tarball URL is invalid`,
      { cause: error },
    );
  }
  const packageBaseName = item.targetName.slice(
    item.targetName.lastIndexOf('/') + 1,
  );
  const expectedPath = `/${item.targetName}/-/${packageBaseName}-${item.version}.tgz`;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch (error) {
    throw new Error(
      `${item.targetName}@${item.version} registry tarball URL has invalid encoding`,
      { cause: error },
    );
  }
  if (
    url.origin !== npmRegistryOrigin ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    decodedPath !== expectedPath
  ) {
    throw new Error(
      `${item.targetName}@${item.version} registry tarball URL is not the pinned npm endpoint ${npmRegistryOrigin}${expectedPath}`,
    );
  }
  return url.href;
}

const registryTarballStatusPattern =
  /registry tarball \S+ returned HTTP (\d{3})$/u;

// The only tarball states npm reaches on its own: the version is listed but its
// tarball is not served yet (404), the read is throttled (429), the origin is
// failing (5xx), or the request never completed. A byte mismatch, an unpinned
// URL and every other status (403 included) are decisive answers about the
// published artifact and never wait.
/**
 * @param {unknown} error
 */
function isTransientRegistryTarballError(error) {
  const message = error instanceof Error ? error.message : '';
  if (/ registry tarball request failed: /u.test(message)) {
    return true;
  }
  const status = Number(registryTarballStatusPattern.exec(message)?.[1]);
  return status === 404 || status === 429 || status >= 500;
}

// npm can list a freshly published version before its tarball is served, by
// minutes (402.9s and 331.4s measured in run 43780469169). The wait therefore
// runs until the publish set's shared propagation deadline expires, never for a
// fresh window per package: see createRegistryPropagationDeadline. The caller
// owns the deadline, so 50 cohort members at concurrency 8 and the sequential
// sidecar loop together add at most one propagation window of wall clock.
/**
 * @param {Candidate} item
 * @param {Dist} dist
 * @param {{deadline?: ReturnType<typeof import('./registry-propagation.mjs').createRegistryPropagationDeadline> | undefined, fetchImpl?: typeof fetch, wait?: typeof sleep}} [options]
 */
async function verifyRegistryTarball(
  item,
  dist,
  { deadline, fetchImpl = globalThis.fetch, wait = sleep } = {},
) {
  if (typeof deadline?.remainingMs !== 'function') {
    throw new Error(
      `Registry tarball verification for ${item?.targetName ?? '<unknown>'}@${
        item?.version ?? '<unknown>'
      } requires the publish set's propagation deadline`,
    );
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await verifyRegistryTarballOnce(item, dist, fetchImpl);
    } catch (error) {
      if (!isTransientRegistryTarballError(error)) {
        throw error;
      }
      // Consulted only once a wait is genuinely needed, which is where the
      // set's budget starts.
      const remainingMs = deadline.remainingMs();
      if (remainingMs <= 0) {
        throw error;
      }
      // Front-loaded like the packument schedule, so a tarball that is already
      // served is accepted in seconds; the deadline, not this index, ends the
      // wait, and the last delay repeats until it does.
      const index = Math.min(attempt, registryPropagationDelaysMs.length) - 1;
      const delay = registryPropagationDelaysMs[index];
      if (delay === undefined) throw error;
      await wait(Math.min(delay, remainingMs));
    }
  }
}

/**
 * @param {Candidate} item
 * @param {Dist} dist
 * @param {typeof fetch} fetchImpl
 */
async function verifyRegistryTarballOnce(item, dist, fetchImpl) {
  const packageLabel = `${item.targetName}@${item.version}`;
  const tarballUrl = pinnedRegistryTarballUrl(item, dist?.tarball);
  if (typeof fetchImpl !== 'function') {
    throw new Error(`${packageLabel} registry tarball fetch is unavailable`);
  }
  let response;
  try {
    response = await fetchImpl(tarballUrl, {
      headers: { accept: 'application/octet-stream' },
      method: 'GET',
      redirect: 'error',
    });
  } catch (error) {
    throw new Error(
      `${packageLabel} registry tarball request failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (!response?.ok) {
    throw new Error(
      `${packageLabel} registry tarball ${tarballUrl} returned HTTP ${String(
        response?.status ?? '<unknown>',
      )}`,
    );
  }
  if (typeof response.arrayBuffer !== 'function') {
    throw new Error(`${packageLabel} registry tarball response is malformed`);
  }
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(`${packageLabel} registry tarball body could not be read`, {
      cause: error,
    });
  }

  const actual = assertRegistryTarballBytes(item, bytes);
  return { ...actual, tarballUrl };
}

/**
 * @param {Candidate} item
 * @param {Buffer} bytes
 */
function assertRegistryTarballBytes(item, bytes) {
  const packageLabel = `${item.targetName}@${item.version}`;
  const actual = {
    integrity: `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    shasum: crypto.createHash('sha1').update(bytes).digest('hex'),
    size: bytes.length,
  };
  const mismatches = [];
  /** @type {(keyof typeof actual)[]} */
  const fields = ['size', 'sha256', 'shasum', 'integrity'];
  for (const field of fields) {
    if (actual[field] !== item[field]) {
      mismatches.push(
        `${field} expected ${String(item[field])}, found ${String(actual[field])}`,
      );
    }
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Registry tarball byte mismatch for ${packageLabel}: ${mismatches.join(
        '; ',
      )}`,
    );
  }
  return actual;
}

export {
  assertRegistryDistMatches,
  assertRegistryTarballBytes,
  fetchRegistryPackageMetadata,
  isRegistryMetadataNotFoundError,
  isRegistryNotFoundError,
  isThrottledRegistryMetadataError,
  isTransientNpmPublishError,
  lookupRegistryDistTag,
  lookupRegistryPackageDist,
  lookupRegistryPackument,
  mapWithConcurrency,
  pinnedRegistryTarballUrl,
  readRegistryInstallView,
  registryInstallViewRequestInit,
  registryOriginRequestInit,
  registryPackumentDist,
  registryPackumentDistTag,
  resolveRegistryPackageDist,
  verifyRegistryTarball,
};
