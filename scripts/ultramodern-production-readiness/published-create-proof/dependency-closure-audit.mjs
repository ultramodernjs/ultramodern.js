import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mergePnpmLockfileDocuments } from '../../lib/pnpm-lockfile-documents.mjs';
import { sleep } from '../../lib/process-kit.js';
import { run } from './process.mjs';

/**
 * @import {SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns} from 'node:child_process'
 * @typedef {(command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => Pick<SpawnSyncReturns<string>, 'error'|'status'|'stdout'|'stderr'>} YamlRunner
 * @typedef {Record<string, unknown>} Fields
 * @typedef {{name:string, version:string}} Identity
 * @typedef {Identity & {peers:PackageKey[]}} PackageKey
 * @typedef {Identity & {integrity:string}} Pin
 * @typedef {Pin & {path:string[]}} Candidate
 * @typedef {Pin & {url:string, path:string[]}} RuntimeBinary
 * @typedef {{package?:string, path:string[], reason:string}} Unresolved
 * @typedef {{parseYamlImpl?:((source:string)=>unknown)|undefined}} YamlOptions
 * @typedef {{packages:readonly {targetName:string, sourceName?:string}[], sidecars?:{packages:readonly {name:string}[]}|null, targetScope:string, manifestSha256:string}} Release
 */
const YAML_NAME = 'js-yaml';
const YAML_VERSION = '5.5.0';
const YAML_SPECIFIER = `${YAML_NAME}@${YAML_VERSION}`;
const YAML_INTEGRITY =
  'sha512-paNr4LFIFPjeeSmwNYdrb8FafLLG/Cr2Af3GjbsHJ5CxIjH4r0c2emlmRdAtpPAieP1gRVzk6buBbVP5gBMGAg==';
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const dependencyBlocks = Object.freeze([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'packageManagerDependencies',
  'configDependencies',
]);
const exactVersionPattern =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const exactPackageNamePattern =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*|[A-Za-z0-9][A-Za-z0-9._~-]*)$/u;
const integrityPattern = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
// pnpm records a `devEngines.runtime` Node.js as one binary per platform, each
// pinned by the SHA-256 Node.js publishes beside it.
const runtimeLocatorPattern = /^runtime:(\d+\.\d+\.\d+)$/u;
const runtimeIntegrityPattern = /^sha256-([A-Za-z0-9+/]{43}=)$/u;
const runtimeBinaryPattern =
  /^https:\/\/(?:unofficial-builds\.)?nodejs\.org\/download\/release\/v([\d.]+)\/node-v\1-[^/]+$/u;

/**
 * @param {boolean} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assertCondition(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/**
 * @param {string} left
 * @param {string} right
 */
function compareCodeUnits(left, right) {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/**
 * @param {unknown} value
 * @returns {value is Fields}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {asserts value is Fields}
 */
function assertPlainObject(value, label) {
  assertCondition(isPlainObject(value), `${label} must be a JSON object`);
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {asserts value is string}
 */
function assertNonEmptyString(value, label) {
  assertCondition(
    typeof value === 'string' && value !== '' && value.trim() === value,
    `${label} must be a non-empty trimmed string`,
  );
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function canonicalValue(value, label = 'value') {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    assertCondition(Number.isFinite(value), `${label} must be finite`);
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      canonicalValue(item, `${label}[${index}]`),
    );
  }
  assertPlainObject(value, label);
  return Object.fromEntries(
    Object.keys(value)
      .sort(compareCodeUnits)
      .map(key => [key, canonicalValue(value[key], `${label}.${key}`)]),
  );
}

/**
 * @param {unknown} value
 */
function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

/**
 * @param {string|Uint8Array} value
 */
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * @param {string[]} args
 * @param {{input?:string, spawnImpl?:YamlRunner}} options
 */
function runYamlCli(args, { input, spawnImpl = spawnSync } = {}) {
  const usesStdin = input !== undefined;
  const result = spawnImpl('pnpm', ['dlx', YAML_SPECIFIER, ...args], {
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
    ...(usesStdin ? { input } : {}),
    maxBuffer: 64 * 1024 * 1024,
    stdio: [usesStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (result.error !== undefined) {
    throw new Error(
      `Pinned YAML parser failed to start: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Pinned YAML parser exited ${String(result.status)}: ${String(
        result.stderr,
      ).trim()}`,
    );
  }
  return result.stdout;
}

/**
 * @param {string} source
 * @param {YamlRunner} [spawnImpl]
 */
function parseYaml(source, spawnImpl = spawnSync) {
  const output = runYamlCli([], { input: source, spawnImpl });
  try {
    return mergePnpmLockfileDocuments(JSON.parse(output));
  } catch (error) {
    throw new Error(
      `Pinned YAML parser returned invalid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * @param {string} filePath
 * @param {YamlRunner} [spawnImpl]
 */
function parseYamlFile(
  filePath,
  spawnImpl = spawnSync,
  { singleDocument = false } = {},
) {
  const output = runYamlCli([filePath], { spawnImpl });
  try {
    const value = JSON.parse(output);
    assertCondition(
      !singleDocument || !Array.isArray(value),
      `Expected one YAML document in ${filePath}`,
    );
    return mergePnpmLockfileDocuments(value);
  } catch (error) {
    throw new Error(
      `Pinned YAML parser returned invalid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function assertYamlDistributionIntegrity(runImpl = run) {
  const output = runImpl(
    'npm',
    [
      'view',
      YAML_SPECIFIER,
      'dist.integrity',
      '--json',
      '--registry',
      NPM_REGISTRY,
    ],
    { stdio: 'pipe' },
  );
  let integrity;
  try {
    integrity = JSON.parse(output);
  } catch {
    integrity = output;
  }
  assertCondition(
    integrity === YAML_INTEGRITY,
    `YAML ${YAML_VERSION} integrity mismatch: expected ${YAML_INTEGRITY}, found ${String(
      integrity,
    )}`,
  );
}

/**
 * @param {string} value
 */
function isHttpsTarballLocator(value) {
  if (
    !value.startsWith('https://') ||
    /[\s()]/u.test(value) ||
    !URL.canParse(value)
  )
    return false;
  const url = new URL(value);
  return (
    url.href === value &&
    url.username === '' &&
    url.password === '' &&
    url.hash === ''
  );
}

/**
 * @param {string} locator
 * @returns {{base:string, peers:PackageKey[]}|{unresolved:string}}
 */
function splitPeerContext(locator) {
  const peerStart = locator.indexOf('(');
  if (peerStart === -1) {
    return { base: locator, peers: [] };
  }
  const context = locator.slice(peerStart);
  const segments = [];
  let start = -1;
  let depth = 0;
  for (let index = 0; index < context.length; index += 1) {
    const character = context[index];
    if (character === '(') {
      if (depth === 0) {
        start = index + 1;
      }
      depth += 1;
      continue;
    }
    if (character !== ')' || depth === 0) {
      if (depth === 0) {
        return { unresolved: locator };
      }
      continue;
    }
    depth -= 1;
    if (depth === 0) {
      const segment = context.slice(start, index);
      if (segment === '') {
        return { unresolved: locator };
      }
      segments.push(segment);
      start = -1;
    }
  }
  if (depth !== 0 || start !== -1) {
    return { unresolved: locator };
  }

  const peers = [];
  for (const segment of segments) {
    if (
      /^patch_hash=[a-f0-9]{32,128}$/u.test(segment) ||
      /^[a-f0-9]{32,128}$/u.test(segment)
    ) {
      continue;
    }
    const peer = parsePackageKey(segment);
    if (peer === undefined) {
      return { unresolved: locator };
    }
    peers.push(peer);
  }
  return { base: locator.slice(0, peerStart), peers };
}

/**
 * @param {string} rawLocator
 */
function parseFullPackageLocator(rawLocator) {
  const locator = rawLocator.replace(/^\//u, '');
  const tarballSeparator = locator.indexOf('@https://');
  const separator =
    tarballSeparator > 0 ? tarballSeparator : locator.lastIndexOf('@');
  if (separator <= 0) {
    return undefined;
  }
  const name = locator.slice(0, separator);
  const version = locator.slice(separator + 1);
  if (
    !exactPackageNamePattern.test(name) ||
    (!exactVersionPattern.test(version) && !isHttpsTarballLocator(version))
  ) {
    return undefined;
  }
  return { name, version };
}

/**
 * @param {unknown} rawKey
 * @returns {PackageKey|undefined}
 */
function parsePackageKey(rawKey) {
  assertNonEmptyString(rawKey, 'pnpm package key');
  const peerContext = splitPeerContext(rawKey.replace(/^\//u, ''));
  if ('unresolved' in peerContext) {
    return undefined;
  }
  const { base, peers } = peerContext;
  const identity = parseFullPackageLocator(base);
  return identity !== undefined ? { ...identity, peers } : undefined;
}

/**
 * @param {string} value
 */
function localDependencyVersion(value) {
  return /^(?:file|link|workspace):/u.test(value);
}

/**
 * @param {unknown} specifier
 */
function aliasNameFromSpecifier(specifier) {
  if (typeof specifier !== 'string' || !specifier.startsWith('npm:')) {
    return undefined;
  }
  const alias = specifier.slice('npm:'.length);
  const separator = alias.lastIndexOf('@');
  return separator > 0 ? alias.slice(0, separator) : undefined;
}

/**
 * @param {string} dependencyName
 * @param {unknown} rawValue
 */
function dependencyIdentity(dependencyName, rawValue) {
  const { version, specifier } = isPlainObject(rawValue) ? rawValue : {};
  const value = version ?? rawValue;
  if (
    typeof value !== 'string' ||
    value === '' ||
    localDependencyVersion(value)
  ) {
    return undefined;
  }

  const npmAliasValue = value.startsWith('npm:')
    ? value.slice('npm:'.length)
    : value;
  const peerContext = splitPeerContext(npmAliasValue);
  if ('unresolved' in peerContext) {
    return { unresolved: value };
  }
  const { base, peers } = peerContext;
  if (
    isHttpsTarballLocator(base) &&
    exactPackageNamePattern.test(dependencyName)
  ) {
    return { name: dependencyName, version: base, peers };
  }
  const full = parseFullPackageLocator(base);
  if (full !== undefined) {
    return { ...full, peers };
  }
  if (!exactVersionPattern.test(base)) {
    return { unresolved: value };
  }
  const aliasName = aliasNameFromSpecifier(specifier);
  return { name: aliasName ?? dependencyName, version: base, peers };
}

/**
 * @param {Identity} identity
 */
function identityKey(identity) {
  const packageName = identity.name;
  return `${packageName}@${identity.version}`;
}

/**
 * @param {unknown} value
 */
function sortedEntries(value) {
  return Object.entries(isPlainObject(value) ? value : {}).sort(
    ([left], [right]) => compareCodeUnits(left, right),
  );
}

/**
 * @param {unknown} value
 */
function dependencyEdges(value) {
  const edges = [];
  for (const blockName of dependencyBlocks) {
    for (const [dependencyName, descriptor] of sortedEntries(
      isPlainObject(value) ? value[blockName] : undefined,
    )) {
      edges.push({ blockName, dependencyName, descriptor });
    }
  }
  return edges;
}

/**
 * @param {string} version
 * @param {unknown} packageRecord
 * @param {string[]} pathParts
 * @returns {RuntimeBinary[]}
 */
function nodeRuntimeBinaries(version, packageRecord, pathParts) {
  const label = `pnpm lock Node.js runtime ${version}`;
  assertPlainObject(packageRecord, label);
  const { resolution, version: recordedVersion } = packageRecord;
  assertPlainObject(resolution, `${label} resolution`);
  const { type, variants } = resolution;
  assertCondition(
    recordedVersion === version &&
      type === 'variations' &&
      Array.isArray(variants) &&
      variants.length > 0,
    `${label} must list its exact platform binaries`,
  );
  const urls = new Set();
  /** @type {RuntimeBinary[]} */
  const binaries = [];
  for (const variant of variants) {
    const binary = isPlainObject(variant) ? variant['resolution'] : undefined;
    const { url, integrity } = isPlainObject(binary) ? binary : {};
    assertCondition(
      typeof url === 'string' &&
        isHttpsTarballLocator(url) &&
        runtimeBinaryPattern.exec(url)?.[1] === version &&
        !urls.has(url) &&
        typeof integrity === 'string' &&
        runtimeIntegrityPattern.test(integrity),
      `${label} has an unofficial, duplicate or unpinned binary: ${String(url)}`,
    );
    urls.add(url);
    binaries.push({ name: 'node', version, url, integrity, path: pathParts });
  }
  return binaries;
}

/**
 * @param {unknown} lock
 */
function buildDependencyClosure(lock) {
  assertPlainObject(lock, 'pnpm lockfile');
  const { lockfileVersion, importers, packages, snapshots } = lock;
  assertCondition(
    typeof lockfileVersion === 'string' || typeof lockfileVersion === 'number',
    'pnpm lockfileVersion is missing',
  );
  assertPlainObject(importers, 'pnpm lockfile importers');
  assertPlainObject(packages, 'pnpm lockfile packages');
  assertPlainObject(snapshots, 'pnpm lockfile snapshots');

  /** @type {Map<string,Identity & {integrity:unknown}>} */
  const metadataByIdentity = new Map();
  /** @type {Map<string,Fields[]>} */
  const packageRecordsByIdentity = new Map();
  for (const [packageKey, packageRecord] of sortedEntries(packages)) {
    const identity = parsePackageKey(packageKey);
    if (identity === undefined) {
      continue;
    }
    assertPlainObject(packageRecord, packageKey);
    const { resolution } = packageRecord;
    const { integrity } = isPlainObject(resolution) ? resolution : {};
    const key = identityKey(identity);
    const records = packageRecordsByIdentity.get(key) ?? [];
    records.push(packageRecord);
    packageRecordsByIdentity.set(key, records);
    const existing = metadataByIdentity.get(key);
    if (existing !== undefined) {
      assertCondition(
        existing.integrity === integrity,
        `pnpm lock contains conflicting integrity values for ${key}`,
      );
      continue;
    }
    metadataByIdentity.set(key, {
      name: identity.name,
      version: identity.version,
      integrity,
    });
  }

  const snapshotRecords = new Map(sortedEntries(snapshots));
  /** @type {Map<string,{identity:PackageKey, packageRecords:Fields[], snapshotRecord:unknown}>} */
  const nodes = new Map();
  /** @type {Map<string,string[]>} */
  const nodeIdsByIdentity = new Map();
  for (const nodeId of [...snapshotRecords.keys()].sort(compareCodeUnits)) {
    const identity = parsePackageKey(nodeId);
    if (identity === undefined) {
      continue;
    }
    const key = identityKey(identity);
    const node = {
      id: nodeId,
      identity,
      packageRecords: packageRecordsByIdentity.get(key) ?? [],
      snapshotRecord: snapshotRecords.get(nodeId),
    };
    nodes.set(nodeId, node);
    const nodeIds = nodeIdsByIdentity.get(key) ?? [];
    nodeIds.push(nodeId);
    nodeIdsByIdentity.set(key, nodeIds);
  }

  /** @type {string[]} */
  const queue = [];
  /** @type {Map<string,string[]>} */
  const shortestNodePaths = new Map();
  /** @type {Unresolved[]} */
  const unresolved = [];
  /** @type {Map<string,RuntimeBinary[]>} */
  const runtimesByVersion = new Map();

  /**
   * @param {Identity|undefined} identity
   * @param {string[]} pathParts
   * @param {string} reason
   */
  function recordUnresolved(identity, pathParts, reason) {
    unresolved.push({
      ...(identity !== undefined ? { package: identityKey(identity) } : {}),
      path: pathParts,
      reason,
    });
  }

  /**
   * @param {Identity} identity
   * @param {string[]} pathParts
   */
  function enqueueIdentity(identity, pathParts) {
    const key = identityKey(identity);
    const targetNodeIds = nodeIdsByIdentity.get(key);
    if (targetNodeIds === undefined || targetNodeIds.length === 0) {
      recordUnresolved(identity, [...pathParts, key], 'missing lock snapshot');
      return;
    }
    for (const nodeId of targetNodeIds) {
      const nextPath = [...pathParts, key];
      const currentPath = shortestNodePaths.get(nodeId);
      if (currentPath !== undefined && currentPath.length <= nextPath.length) {
        continue;
      }
      shortestNodePaths.set(nodeId, nextPath);
      queue.push(nodeId);
    }
  }

  for (const [importerName, importer] of sortedEntries(importers)) {
    for (const edge of dependencyEdges(importer)) {
      const { version: locator } = isPlainObject(edge.descriptor)
        ? edge.descriptor
        : {};
      const runtimeVersion =
        edge.dependencyName === 'node' && typeof locator === 'string'
          ? runtimeLocatorPattern.exec(locator)?.[1]
          : undefined;
      if (runtimeVersion !== undefined) {
        if (!runtimesByVersion.has(runtimeVersion)) {
          const key = `node@runtime:${runtimeVersion}`;
          runtimesByVersion.set(
            runtimeVersion,
            nodeRuntimeBinaries(runtimeVersion, packages[key], [
              `importer:${importerName}`,
              key,
            ]),
          );
        }
        continue;
      }
      const identity = dependencyIdentity(edge.dependencyName, edge.descriptor);
      if (identity === undefined) {
        continue;
      }
      const rootPath = [`importer:${importerName}`];
      if ('unresolved' in identity) {
        recordUnresolved(
          undefined,
          [...rootPath, edge.dependencyName],
          `non-exact dependency locator ${identity.unresolved}`,
        );
        continue;
      }
      enqueueIdentity(identity, rootPath);
    }
  }

  while (queue.length > 0) {
    const nodeId = queue.shift();
    assertCondition(nodeId !== undefined, 'missing queued node');
    const node = nodes.get(nodeId);
    const nodePath = shortestNodePaths.get(nodeId);
    assertCondition(
      node !== undefined && nodePath !== undefined,
      'missing queued path',
    );
    if (node.packageRecords.length === 0) {
      recordUnresolved(node.identity, nodePath, 'missing lock package');
      continue;
    }
    for (const peer of node.identity.peers) {
      enqueueIdentity(peer, nodePath);
    }
    for (const record of [...node.packageRecords, node.snapshotRecord]) {
      for (const edge of dependencyEdges(record)) {
        const identity = dependencyIdentity(
          edge.dependencyName,
          edge.descriptor,
        );
        if (identity === undefined) {
          continue;
        }
        if ('unresolved' in identity) {
          recordUnresolved(
            undefined,
            [...nodePath, edge.dependencyName],
            `non-exact dependency locator ${identity.unresolved}`,
          );
          continue;
        }
        enqueueIdentity(identity, nodePath);
      }
    }
  }

  /** @type {Map<string,string[]>} */
  const shortestIdentityPaths = new Map();
  for (const [nodeId, nodePath] of shortestNodePaths) {
    const node = nodes.get(nodeId);
    assertCondition(node !== undefined, 'missing lock node');
    const key = identityKey(node.identity);
    const current = shortestIdentityPaths.get(key);
    if (current === undefined || nodePath.length < current.length) {
      shortestIdentityPaths.set(key, nodePath);
    }
  }

  /** @type {(Candidate & {url:string})[]} */
  const tarballs = [];
  const closure = [...shortestIdentityPaths.entries()]
    .map(([key, packagePath]) => {
      const metadata = metadataByIdentity.get(key);
      if (
        metadata === undefined ||
        typeof metadata.integrity !== 'string' ||
        !integrityPattern.test(metadata.integrity)
      ) {
        recordUnresolved(
          metadata,
          packagePath,
          'missing exact SHA-512 lock integrity',
        );
        return undefined;
      }
      if (isHttpsTarballLocator(metadata.version)) {
        let version;
        for (const {
          resolution,
          version: exactVersion,
        } of packageRecordsByIdentity.get(key) ?? []) {
          const { tarball } = isPlainObject(resolution) ? resolution : {};
          assertCondition(
            tarball === metadata.version &&
              typeof exactVersion === 'string' &&
              exactVersionPattern.test(exactVersion) &&
              (version === undefined || version === exactVersion),
            `pnpm lockfile package ${key} has uncertain tarball identity.`,
          );
          version = exactVersion;
        }
        assertCondition(
          version !== undefined,
          `Missing tarball version for ${key}`,
        );
        tarballs.push({
          name: metadata.name,
          version,
          url: metadata.version,
          integrity: metadata.integrity,
          path: packagePath,
        });
        return undefined;
      }
      return { ...metadata, integrity: metadata.integrity, path: packagePath };
    })
    .filter(item => item !== undefined)
    .sort((left, right) =>
      compareCodeUnits(identityKey(left), identityKey(right)),
    );

  unresolved.sort((left, right) =>
    compareCodeUnits(canonicalJson(left), canonicalJson(right)),
  );
  return {
    closure,
    tarballs,
    runtimes: [...runtimesByVersion.values()].flat(),
    importerCount: Object.keys(importers).length,
    lockfileVersion: String(lockfileVersion),
    unresolved,
  };
}

// What a lane resolved, reduced to the identity that pins the bytes it
// installs. Dependency paths are left out on purpose: two lanes that resolve
// the same packages yield the same digest however pnpm reached them.
/**
 * @param {{closure:Pin[], tarballs:Pin[], runtimes:Pin[]}} result
 */
function closureResolution({ closure, tarballs, runtimes }) {
  const closureIdentities = Array.from(
    [...closure, ...tarballs, ...runtimes],
    ({ name, version, integrity }) => ({ name, version, integrity }),
  ).sort(
    (left, right) =>
      compareCodeUnits(identityKey(left), identityKey(right)) ||
      compareCodeUnits(left.integrity, right.integrity),
  );
  return {
    closureIdentities,
    closureSha256: sha256(canonicalJson(closureIdentities)),
  };
}

/**
 * @param {Unresolved[]} unresolved
 */
function formatUnresolvedCandidates(unresolved) {
  return unresolved
    .slice(0, 20)
    .map(item => {
      const dependencyPath = item.path.join(' -> ');
      return `- ${item.package ?? 'unknown package'}: ${item.reason}; path ${dependencyPath}`;
    })
    .join('\n');
}

/**
 * @param {string} registryUrl
 * @param {string} packageName
 */
function packumentUrl(registryUrl, packageName) {
  const base = new URL(registryUrl);
  assertCondition(
    ['http:', 'https:'].includes(base.protocol),
    `Registry URL must use HTTP or HTTPS: ${registryUrl}`,
  );
  const encodedName = packageName.startsWith('@')
    ? packageName.replace('/', '%2f')
    : encodeURIComponent(packageName);
  return new URL(encodedName, base);
}

const registryFetchAttempts = 3;
const registryFetchRetryDelayMs = 250;

/**
 * @param {number} status
 */
function isTransientRegistryStatus(status) {
  return status === 429 || status >= 500;
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {URL} url
 */
async function fetchRegistryResponse(fetchImpl, url) {
  let lastError;
  for (let attempt = 0; attempt < registryFetchAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
      });
      if (
        response.ok ||
        !isTransientRegistryStatus(response.status) ||
        attempt === registryFetchAttempts - 1
      ) {
        return response;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt === registryFetchAttempts - 1) {
        throw error;
      }
    }
    await sleep(registryFetchRetryDelayMs * 2 ** attempt);
  }
  throw lastError;
}

/**
 * @param {Candidate[]} packages
 * @param {{registryUrlFor:(name:string)=>string, fetchImpl?:typeof fetch, concurrency?:number}} options
 */
async function fetchRegistryMetadata(
  packages,
  { registryUrlFor, fetchImpl = fetch, concurrency = 16 },
) {
  assertCondition(
    typeof registryUrlFor === 'function',
    'Registry metadata fetch requires a registryUrlFor resolver',
  );
  /** @type {(Candidate & {publishedAt:unknown})[]} */
  const results = new Array(packages.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < packages.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = packages[index];
      assertCondition(
        item !== undefined,
        `Missing registry candidate at index ${index}`,
      );
      const specifier = identityKey(item);
      let response;
      try {
        response = await fetchRegistryResponse(
          fetchImpl,
          packumentUrl(registryUrlFor(item.name), item.name),
        );
      } catch (error) {
        throw new Error(
          `Registry metadata is uncertain for ${specifier} (${item.path.join(
            ' -> ',
          )}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      assertCondition(
        response.ok,
        `Registry metadata is uncertain for ${specifier} (${item.path.join(
          ' -> ',
        )}): HTTP ${response.status}`,
      );
      let packument;
      try {
        packument = await response.json();
      } catch (error) {
        throw new Error(
          `Registry metadata is invalid JSON for ${specifier}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      const integrity = packument?.versions?.[item.version]?.dist?.integrity;
      assertCondition(
        integrityPattern.test(integrity ?? ''),
        `Registry metadata integrity is missing for ${specifier}`,
      );
      assertCondition(
        integrity === item.integrity,
        `Registry metadata integrity mismatch for ${specifier}: lock has ${item.integrity}, registry has ${integrity}`,
      );
      results[index] = {
        name: item.name,
        version: item.version,
        integrity,
        publishedAt: packument?.time?.[item.version] ?? null,
        path: item.path,
      };
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(packages.length, 1)) },
      () => worker(),
    ),
  );
  return results;
}

/**
 * Match every locked runtime binary against the checksums its publisher serves.
 * @param {RuntimeBinary[]} runtimes
 * @param {typeof fetch} fetchImpl
 */
function verifyRuntimeChecksums(runtimes, fetchImpl) {
  const directories = Map.groupBy(
    runtimes,
    ({ url }) => new URL('SHASUMS256.txt', url).href,
  );
  return Promise.all(
    Array.from(directories, ([checksumsUrl, binaries]) =>
      fetchRegistryResponse(fetchImpl, new URL(checksumsUrl))
        .then(response => {
          assertCondition(
            response.ok,
            `Node.js checksums are unavailable at ${checksumsUrl}: HTTP ${response.status}`,
          );
          return response.text();
        })
        .then(checksums => {
          for (const { url, integrity } of binaries) {
            const [, encoded = ''] =
              runtimeIntegrityPattern.exec(integrity) ?? [];
            const digest = Buffer.from(encoded, 'base64').toString('hex');
            const line = RegExp.escape(
              `${digest}  ${path.posix.basename(url)}`,
            );
            assertCondition(
              new RegExp(`^${line}$`, 'mu').test(checksums),
              `Node.js runtime checksum mismatch for ${url}`,
            );
          }
        }),
    ),
  );
}

/**
 * @param {string} filePath
 * @param {string} label
 */
function readRegularFile(filePath, label) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  assertCondition(
    stat !== undefined && stat.isFile() && !stat.isSymbolicLink(),
    `${label} is missing or is not a regular file: ${filePath}`,
  );
  return fs.readFileSync(filePath);
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function validateExactExclusions(value, label) {
  assertCondition(Array.isArray(value), `${label} must be an array`);
  const exclusions = [];
  const identities = new Set();
  for (const [index, exclusion] of value.entries()) {
    assertNonEmptyString(exclusion, `${label}[${index}]`);
    assertCondition(
      !/[?*[\]{}]/u.test(exclusion),
      `${label}[${index}] must not contain a glob`,
    );
    const identity = parseFullPackageLocator(exclusion);
    assertCondition(
      identity !== undefined && identityKey(identity) === exclusion,
      `${label}[${index}] must be one exact package@version selector, found ${exclusion}`,
    );
    assertCondition(
      !identities.has(exclusion),
      `${label} contains duplicate ${exclusion}`,
    );
    identities.add(exclusion);
    exclusions.push(exclusion);
  }
  const sorted = [...exclusions].sort(compareCodeUnits);
  assertCondition(
    JSON.stringify(exclusions) === JSON.stringify(sorted),
    `${label} must be sorted canonically`,
  );
  return exclusions;
}

/**
 * @param {string} workspacePath
 * @param {YamlOptions} options
 */
function readNativeWorkspacePolicy(workspacePath, { parseYamlImpl } = {}) {
  const bytes = readRegularFile(
    workspacePath,
    'Generated pnpm workspace policy',
  );
  const policy =
    parseYamlImpl !== undefined
      ? parseYamlImpl(bytes.toString('utf8'))
      : parseYamlFile(workspacePath);
  assertPlainObject(policy, 'Generated pnpm workspace policy');
  const { trustPolicy, trustPolicyIgnoreAfter } = policy;
  assertCondition(
    trustPolicy === 'no-downgrade' && trustPolicyIgnoreAfter === 1440,
    'Generated pnpm workspace policy must natively enforce no-downgrade trust for 1440 minutes',
  );
  return {
    bytes,
    policy,
    sha256: sha256(bytes),
  };
}

/**
 * @param {string} lockPath
 * @param {YamlOptions} options
 */
function readNativeLock(lockPath, { parseYamlImpl } = {}) {
  const bytes = readRegularFile(lockPath, 'Generated pnpm lockfile');
  return {
    bytes,
    lock:
      parseYamlImpl !== undefined
        ? parseYamlImpl(bytes.toString('utf8'))
        : parseYamlFile(lockPath),
    sha256: sha256(bytes),
  };
}

/**
 * @param {YamlOptions & {projectDir:string, release:Release, registryUrl:string, runImpl?:typeof run, fetchImpl?:typeof fetch, verifyYamlTool?:boolean}} options
 */
async function auditDependencyClosure({
  projectDir,
  release,
  registryUrl,
  runImpl = run,
  fetchImpl = fetch,
  parseYamlImpl,
  verifyYamlTool = true,
}) {
  if (verifyYamlTool) {
    assertYamlDistributionIntegrity(runImpl);
  }
  const workspacePath = path.join(projectDir, 'pnpm-workspace.yaml');
  const workspace = readNativeWorkspacePolicy(workspacePath, {
    parseYamlImpl,
  });
  const lockPath = path.join(projectDir, 'pnpm-lock.yaml');
  const nativeLock = readNativeLock(lockPath, { parseYamlImpl });
  const closureResult = buildDependencyClosure(nativeLock.lock);
  const resolution = closureResolution(closureResult);
  const cohortNames = new Set([
    ...release.packages.flatMap(item => [item.targetName, item.sourceName]),
    ...(release.sidecars?.packages ?? []).map(item => item.name),
  ]);
  for (const tarball of closureResult.tarballs) {
    assertCondition(
      !cohortNames.has(tarball.name),
      `First-party lock candidate ${tarball.name} must resolve through the authenticated release cohort, not a tarball URL.`,
    );
  }
  if (closureResult.unresolved.length > 0) {
    throw new Error(
      `Dependency closure has unresolved candidates:\n${formatUnresolvedCandidates(
        closureResult.unresolved,
      )}`,
    );
  }

  // First-party metadata comes from the controlled release registry.
  const cohortScopePrefix = `@${release.targetScope}/`;
  const sidecarNames = new Set(
    (release.sidecars?.packages ?? []).map(item => item.name),
  );
  /** @param {string} name */
  const registryUrlFor = name =>
    name.startsWith(cohortScopePrefix) || sidecarNames.has(name)
      ? registryUrl
      : NPM_REGISTRY;
  const metadata = await fetchRegistryMetadata(closureResult.closure, {
    registryUrlFor,
    fetchImpl,
  });
  await verifyRuntimeChecksums(closureResult.runtimes, fetchImpl);
  const metadataIdentity = metadata.map(item => ({
    name: item.name,
    version: item.version,
    integrity: item.integrity,
    publishedAt: item.publishedAt,
  }));
  const digests = {
    lockSha256: nativeLock.sha256,
    closureSha256: resolution.closureSha256,
    registryMetadataSha256: sha256(canonicalJson(metadataIdentity)),
    releaseManifestSha256: release.manifestSha256,
  };

  return {
    tarballs: closureResult.tarballs,
    closureCount: closureResult.closure.length,
    closureIdentities: resolution.closureIdentities,
    candidateDiscovery: {
      classification: 'quarantined-input-only',
      source: 'native-generated-pnpm-lock',
      workspaceMutation: false,
    },
    digests,
    importerCount: closureResult.importerCount,
    lockfileVersion: closureResult.lockfileVersion,
    registryMetadataCount: metadata.length,
    workspacePolicySha256: workspace.sha256,
  };
}

/**
 * @param {string} projectDir
 * @param {{digests:{lockSha256:string},workspacePolicySha256:string}} audit
 * @param {YamlOptions & {phase?:string}} options
 */
function verifyStrictInstallInputs(
  projectDir,
  audit,
  { parseYamlImpl, phase = 'frozen-install' } = {},
) {
  const lockPath = path.join(projectDir, 'pnpm-lock.yaml');
  const nativeLock = readNativeLock(lockPath, { parseYamlImpl });
  assertCondition(
    nativeLock.sha256 === audit.digests.lockSha256,
    `${phase} input pnpm lockfile differs from the audited native lock`,
  );
  const workspacePath = path.join(projectDir, 'pnpm-workspace.yaml');
  const workspace = readNativeWorkspacePolicy(workspacePath, {
    parseYamlImpl,
  });
  assertCondition(
    workspace.sha256 === audit.workspacePolicySha256,
    `${phase} input pnpm workspace policy differs from the audited native policy`,
  );
  return {
    lockSha256: audit.digests.lockSha256,
    phase,
    workspacePolicySha256: audit.workspacePolicySha256,
  };
}

export {
  auditDependencyClosure,
  buildDependencyClosure,
  canonicalJson,
  closureResolution,
  fetchRegistryMetadata,
  parsePackageKey,
  parseYaml,
  parseYamlFile,
  sha256,
  validateExactExclusions,
  verifyStrictInstallInputs,
  YAML_INTEGRITY,
  YAML_NAME,
  YAML_VERSION,
};
