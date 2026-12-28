#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import semver from 'semver';
import { parse as parseYaml } from 'yaml';
import { packFiles } from '../ultramodern-artifacts/reconstruct.mjs';
import { readBytes } from '../ultramodern-artifacts/transport.mjs';
import {
  githubReader,
  inspectSupportTarball,
  isNativeRegistryRequest,
  nativeRegistryVersion,
  supportProtocol as protocol,
} from '../ultramodern-support-artifacts/admitted-cohort.mjs';
import { isDirectRun } from './lib/direct-run.mjs';
import { verifySupportInputs } from './lib/support-artifact-inputs.mjs';

/**
 * @typedef {'dependencies'|'devDependencies'|'optionalDependencies'|'peerDependencies'} Block
 * @typedef {Partial<Record<Block, Record<string,string>>> & {
 *   name?: string, version?: string, exports?: unknown,
 *   peerDependenciesMeta?: Record<string,{optional?: boolean}>,
 *   ultramodern?: {sourceName?: string, supportArtifacts?: unknown}
 * }} Manifest
 * @typedef {ReturnType<typeof manifestAt>} Owner
 * @typedef {{catalog?: Record<string,string>, catalogs?: Record<string,Record<string,string>>, overrides?: Record<string,string>}} Policy
 * @typedef {Map<string,{bytes: Buffer, policy: Policy | undefined}>} Catalogs
 * @typedef {{owner:Owner, name:string, resolved:Owner & {entry:string|null}}} Edge
 * @typedef {Edge & {request:string|undefined}} Peer
 */

const names = Object.keys(protocol.cohort);
/** @type {Block[]} */
const directBlocks = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
];
/** @type {Block[]} */
const runtimeBlocks = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
];
/** @type {Block[]} */
const allBlocks = [...directBlocks, 'peerDependencies'];
/** @param {Manifest} manifest @param {Block|'peerDependenciesMeta'} block @param {string} name */
const has = (manifest, block, name) =>
  Object.hasOwn(manifest[block] ?? {}, name);
/** @param {Manifest} manifest */
const supportEdges = manifest =>
  names.filter(
    name =>
      !isNativeRegistryRequest(manifest, name) &&
      (allBlocks.some(block => has(manifest, block, name)) ||
        has(manifest, 'peerDependenciesMeta', name)),
  );
/** @param {Manifest} manifest */
const frameworkOwner = manifest =>
  [manifest.name, manifest.ultramodern?.sourceName].some(
    name => typeof name === 'string' && name.startsWith('@modern-js/'),
  );
/** @param {Manifest} manifest */
const commitsDescriptor = manifest =>
  Object.hasOwn(manifest.ultramodern ?? {}, 'supportArtifacts');
/** @param {string} root @param {string} directory */
const contained = (root, directory) => {
  const relative = path.relative(root, directory);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};
/** @param {string} root */
export function supportWorkspaceImporters(root) {
  root = fs.realpathSync(root);
  const workspace = path.join(root, 'pnpm-workspace.yaml');
  /** @type {unknown} */
  const patterns = fs.existsSync(workspace)
    ? (parseYaml(fs.readFileSync(workspace, 'utf8')).packages ?? [])
    : [];
  assert(Array.isArray(patterns), 'Workspace packages must be an array');
  assert(
    patterns.every(
      /** @returns {pattern is string} */
      pattern =>
        typeof pattern === 'string' &&
        !path.isAbsolute(pattern) &&
        !pattern.split('/').includes('..'),
    ),
    'Invalid workspace package pattern',
  );
  const included = patterns
    .filter(pattern => !pattern.startsWith('!'))
    .map(pattern => `${pattern.replace(/\/$/u, '')}/package.json`);
  const excluded = [
    '**/node_modules/**',
    '**/.git/**',
    ...patterns
      .filter(pattern => pattern.startsWith('!'))
      .map(pattern => `${pattern.slice(1).replace(/\/$/u, '')}/package.json`),
  ];
  const members = fs
    .globSync(included, { cwd: root, exclude: excluded })
    .map(filename => fs.realpathSync(path.dirname(path.join(root, filename))));
  for (const member of members)
    assert(
      contained(root, member) &&
        !path
          .relative(root, member)
          .split(path.sep)
          .some(part => ['node_modules', '.git'].includes(part)),
      `Workspace importer escapes consumer boundary: ${member}`,
    );
  return [...new Set([root, ...members])].sort();
}
/** @param {string} directory */
function manifestAt(directory) {
  directory = fs.realpathSync(directory);
  const filename = path.join(directory, 'package.json');
  const bytes = fs.readFileSync(filename);
  /** @type {Manifest} */
  const manifest = JSON.parse(bytes.toString());
  return {
    directory: fs.realpathSync(directory),
    filename,
    bytes,
    manifest,
  };
}
/** @param {string} entry @param {string} expectedName @param {string} filename */
function owningManifest(entry, expectedName, filename) {
  const owner = manifestAt(path.dirname(filename));
  assert.equal(
    owner.manifest.name,
    expectedName,
    `Wrong owning manifest for ${entry}`,
  );
  const resolved = fs.realpathSync(entry);
  const relative = path.relative(owner.directory, resolved);
  assert(
    relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
    `Resolved entry escapes owning package ${expectedName}: ${entry}`,
  );
  return { ...owner, entry: resolved };
}
/** @param {Owner} owner @param {string} name */
function installedManifest(owner, name) {
  assert.match(
    name,
    /^(?:@[\w.-]+\/)?[\w.-]+$/u,
    'Invalid installed dependency name',
  );
  assert(!['.', '..'].includes(name), 'Invalid installed dependency name');
  return (
    createRequire(owner.filename)
      // A manifest subpath always denotes an npm package, even when its name
      // also denotes a Node builtin (events, buffer, util, ...).
      .resolve.paths(`${name}/package.json`)
      ?.map(directory => path.join(directory, name, 'package.json'))
      .find(filename => fs.existsSync(filename))
  );
}
// Resolution only: no require(), import(), lifecycle scripts, or package execution.
/** @param {string} directory @param {Catalogs} catalogs */
function workspacePolicy(directory, catalogs) {
  while (true) {
    const filename = path.join(directory, 'pnpm-workspace.yaml');
    if (fs.existsSync(filename)) {
      if (!catalogs.has(filename)) {
        const bytes = fs.readFileSync(filename);
        catalogs.set(filename, { bytes, policy: parseYaml(bytes.toString()) });
      }
      return catalogs.get(filename)?.policy;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
/** @param {string|undefined} request */
function npmAlias(request) {
  const match = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/u.exec(request ?? '');
  if (match === null) return null;
  const [, name, range] = match;
  assert(name !== undefined && range !== undefined, 'Incomplete npm alias');
  return { name, range };
}
/** @param {string|undefined} selector @param {string|undefined} request */
const intersects = (selector, request) =>
  selector === undefined ||
  selector === '' ||
  selector === request ||
  (request !== undefined &&
    semver.validRange(selector) !== null &&
    semver.validRange(request) !== null &&
    semver.intersects(selector, request));
/** @param {Owner} owner @param {string} name @param {Catalogs} catalogs @param {Policy|undefined} policy */
function effectiveRequest(owner, name, catalogs, policy) {
  // Linked packages can belong to another installation (including a shared
  // pnpm store). Its nearest workspace, not the caller's, owns that policy.
  policy = workspacePolicy(owner.directory, catalogs) ?? policy;
  let request = allBlocks
    .map(block => owner.manifest[block]?.[name])
    .find(value => typeof value === 'string');
  if (request?.startsWith('catalog:') === true) {
    policy ??= workspacePolicy(owner.directory, catalogs);
    assert(policy, `No pnpm workspace for ${name}`);
    const catalogName = request.slice('catalog:'.length);
    const catalog =
      catalogName !== '' ? policy?.catalogs?.[catalogName] : policy?.catalog;
    request = catalog?.[name];
    assert(
      typeof request === 'string' && !request.startsWith('catalog:'),
      `pnpm catalog ${catalogName || 'default'} omits ${name}`,
    );
  }
  // Support cohort authority is never rewritten by installer policy.
  if (names.includes(name)) return request;
  const matches = [];
  for (const [selector, replacement] of Object.entries(
    policy?.overrides ?? {},
  )) {
    // pnpm's parent delimiter excludes comparator ">"/">=" in ranges.
    const delimiter = selector.search(/[^ |@]>/u);
    const parent = delimiter < 0 ? null : selector.slice(0, delimiter + 1);
    const target = delimiter < 0 ? selector : selector.slice(delimiter + 2);
    const split = /** @param {string} value */ value =>
      /^((?:@[^/]+\/)?[^@]+)(?:@(.+))?$/u.exec(value);
    const parentMatch = parent === null ? null : split(parent);
    const targetMatch = split(target.replace(/:peer$/u, ''));
    if (
      parent !== null &&
      (parentMatch === null ||
        parentMatch[1] !== owner.manifest.name ||
        (parentMatch[2] !== undefined &&
          (owner.manifest.version === undefined ||
            !semver.satisfies(owner.manifest.version, parentMatch[2]))))
    )
      continue;
    if (targetMatch === null || targetMatch[1] !== name) continue;
    if (
      target.endsWith(':peer') &&
      !has(owner.manifest, 'peerDependencies', name)
    )
      continue;
    const range = targetMatch[2];
    if (!intersects(range, request)) continue;
    matches.push({ parent: parent !== null, range, replacement });
  }
  const scoped = matches.some(match => match.parent)
    ? matches.filter(match => match.parent)
    : matches;
  // pnpm orders intersecting selectors last-first within the parent scope.
  const chosen = scoped.sort((a, b) =>
    intersects(b.range ?? '', a.range ?? '') ? -1 : 1,
  )[0];
  return chosen?.replacement ?? request;
}
/** @param {Owner} owner @param {string} name @param {string} specifier @param {Catalogs} catalogs @param {Policy|undefined} policy @param {Peer[]} [peerChecks] */
function resolvePackage(owner, name, specifier, catalogs, policy, peerChecks) {
  const require = createRequire(owner.filename);
  let entry;
  try {
    entry = require.resolve(specifier);
  } catch (error) {
    // Declaration-only packages need not expose a runtime entry. This fallback
    // still uses Node's public resolution and respects package exports.
    try {
      assert(specifier === name);
      assert(!names.includes(name) || name === '@types/ioredis-mock');
      entry = require.resolve(`${name}/package.json`);
    } catch {
      throw error;
    }
  }
  const candidate = installedManifest(owner, name);
  assert(candidate, `No owning manifest for ${name} at ${owner.directory}`);
  return resolvedManifest(
    owner,
    name,
    entry,
    candidate,
    catalogs,
    policy,
    peerChecks,
  );
}
/** @param {Owner} owner @param {string} name @param {string|null} entry @param {string} candidate @param {Catalogs} catalogs @param {Policy|undefined} policy @param {Peer[]} [peerChecks] */
function resolvedManifest(
  owner,
  name,
  entry,
  candidate,
  catalogs,
  policy,
  peerChecks,
) {
  const request = effectiveRequest(owner, name, catalogs, policy);
  const alias = npmAlias(request);
  let expectedName = alias?.name ?? name;
  const actual = manifestAt(path.dirname(candidate));
  const deferredPeer =
    peerChecks !== undefined &&
    !names.includes(name) &&
    expectedName === name &&
    actual.manifest.name !== name &&
    has(owner.manifest, 'peerDependencies', name) &&
    !directBlocks.some(block => has(owner.manifest, block, name));
  if (deferredPeer) {
    assert(
      actual.manifest.name !== undefined,
      `Wrong owning manifest for ${name}`,
    );
    expectedName = actual.manifest.name;
  }
  const publicEntry =
    entry === null || entry === '' || isBuiltin(entry) ? null : entry;
  const resolved = owningManifest(
    publicEntry ?? candidate,
    expectedName,
    candidate,
  );
  if (alias !== null)
    assert(
      semver.validRange(alias.range) !== null &&
        resolved.manifest.version !== undefined &&
        semver.satisfies(resolved.manifest.version, alias.range),
      `${name}: installed alias version differs from installer authority`,
    );
  if (deferredPeer) peerChecks.push({ owner, name, resolved, request });
  // Node's public entry is the builtin, not the separately installed npm
  // package. Its physical manifest still owns the declared dependency graph,
  // just as an import-only package does without a CommonJS entry.
  return publicEntry === null ? { ...resolved, entry: null } : resolved;
}
/** @param {Owner} owner @param {string} name @param {Catalogs} catalogs @param {Policy|undefined} policy @param {Peer[]} [peerChecks] */
function resolveDependency(owner, name, catalogs, policy, peerChecks) {
  // Node supplies the search paths, so this works for ordinary and pnpm-linked
  // layouts without knowing store names. Import-only / subpath-only packages
  // may hide both "." and "./package.json"; their real manifest still owns the
  // dependency edges being traversed, but is not reported as a public entry.
  const candidate = installedManifest(owner, name);
  if (candidate === undefined) {
    const optional =
      has(owner.manifest, 'optionalDependencies', name) ||
      owner.manifest.peerDependenciesMeta?.[name]?.optional === true;
    assert(
      optional,
      `${name}: required installed dependency is missing at ${owner.directory}`,
    );
    return null;
  }
  try {
    return resolvePackage(owner, name, name, catalogs, policy, peerChecks);
  } catch (error) {
    assert(
      error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        ['ERR_PACKAGE_PATH_NOT_EXPORTED', 'MODULE_NOT_FOUND'].includes(
          error.code,
        ),
      error instanceof Error ? error.message : String(error),
    );
    return resolvedManifest(
      owner,
      name,
      null,
      candidate,
      catalogs,
      policy,
      peerChecks,
    );
  }
}
/** @param {string} name */
function publicSpecifiers(name) {
  if (name === '@effect/opentelemetry')
    return [name, `${name}/NodeSdk`, `${name}/WebSdk`];
  return [name];
}
/** @param {Owner} owner @param {'root-direct'|'framework-peer'} [role] */
function snapshot(owner, role = 'root-direct') {
  return {
    role,
    bytes: packFiles(
      new Map([['package.json', { bytes: owner.bytes, mode: 0o644 }]]),
    ),
    supportPackages: supportEdges(owner.manifest),
  };
}
/** @param {Owner} owner @param {Buffer} archive */
function inspectInstalled(owner, archive) {
  const expected = inspectSupportTarball(archive);
  /** @type {string[]} */
  const actual = [];
  function walk(relative = '') {
    for (const entry of fs.readdirSync(path.join(owner.directory, relative), {
      withFileTypes: true,
    })) {
      // Installed dependency links are not archive members. Nothing else may be
      // hidden here: extra runtime files and symlinks fail the exact inventory.
      if (relative === '' && entry.name === 'node_modules') continue;
      const file = path.posix.join(relative, entry.name);
      assert(
        !entry.isSymbolicLink(),
        `${owner.manifest.name}: installed symlink ${file}`,
      );
      if (entry.isDirectory()) walk(file);
      else {
        assert(entry.isFile(), `${owner.manifest.name}: non-file ${file}`);
        actual.push(file);
        const bytes = expected.fileContents.get(file);
        assert(
          bytes,
          `${owner.manifest.name}: unexpected installed file ${file}`,
        );
        assert(
          fs.readFileSync(path.join(owner.directory, file)).equals(bytes),
          `${owner.manifest.name}: installed bytes differ: ${file}`,
        );
      }
    }
  }
  walk();
  assert.deepEqual(
    actual.sort(),
    expected.files.map(file => file.path).sort(),
    `${owner.manifest.name}: installed file inventory differs`,
  );
  for (const file of expected.files)
    assert.equal(
      fs.statSync(path.join(owner.directory, file.path)).mode & 0o777,
      file.mode & 0o777,
      `${owner.manifest.name}: installed mode differs: ${file.path}`,
    );
  assert.equal(owner.manifest.name, expected.packageJson.name);
  assert.equal(owner.manifest.version, expected.packageJson.version);
  assert.deepEqual(owner.manifest.exports, expected.packageJson['exports']);
  return expected.fileCount;
}
/** @template T @param {T} value */
function freeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

/**
 * Read-only acceptance of an already installed consumer importer and its reachable
 * installed graph, not an installer or a workspace discovery / runtime qualifier.
 * Call once per release-acceptance importer; root is its actual package directory.
 * All network injection is transport-only; reviewed pins,
 * policy, authenticators and archive reconstruction cannot be replaced.
 * Run through owned-temp-dir (required by verifySupportInputs).
 * @param {{root:string, workspaceRoot?:string, descriptor:{producer:unknown, packages:Record<string,{request:string}>}, selectedPackages?:string[], fetchArtifact?: typeof fetch, readGithub?: ReturnType<typeof githubReader>, signal?:AbortSignal}} options
 */
export async function verifySupportConsumer({
  root,
  workspaceRoot,
  descriptor,
  selectedPackages,
  fetchArtifact = fetch,
  readGithub,
  signal,
}) {
  assert(typeof root === 'string' && root !== '', 'Consumer root required');
  assert(
    descriptor,
    'Support descriptor required; hosted acceptance is pending',
  );
  protocol.validateDescriptor(descriptor);
  // Snapshot caller JSON before awaiting network work.
  descriptor = structuredClone(descriptor);
  /** @param {string} name */
  function supportRequest(name) {
    const artifact = descriptor.packages[name];
    assert(
      artifact !== undefined,
      `Missing support descriptor package: ${name}`,
    );
    return artifact.request;
  }
  const consumer = manifestAt(path.resolve(root));
  const memberRoots = new Set(
    workspaceRoot === undefined
      ? [consumer.directory]
      : supportWorkspaceImporters(workspaceRoot),
  );
  assert(
    memberRoots.has(consumer.directory),
    'Consumer is not a workspace importer',
  );
  const direct = names.filter(
    name =>
      !isNativeRegistryRequest(consumer.manifest, name) &&
      directBlocks.some(block => has(consumer.manifest, block, name)),
  );
  const selected = selectedPackages === undefined ? direct : selectedPackages;
  assert(
    Array.isArray(selected) && selected.length > 0,
    'Nonempty selected support subset required',
  );
  assert.equal(
    new Set(selected).size,
    selected.length,
    'Duplicate selected support name',
  );
  for (const name of selected) {
    assert(names.includes(name), `Unknown selected support package: ${name}`);
    assert(
      direct.includes(name),
      `${name}: selected support must be a direct consumer request`,
    );
  }
  // An explicit list is not a skip list for other real direct support inputs.
  assert.deepEqual(
    [...selected].sort(),
    direct.sort(),
    'Selected support names omit actual direct inputs',
  );
  const selectedNames = [...selected].sort();
  const packedOwners = [snapshot(consumer)];
  const queue = [consumer];
  /** @type {Map<string,Owner>} */
  const seen = new Map();
  const owners = [];
  const resolutions = [];
  /** @type {Catalogs} */
  const catalogs = new Map();
  const policy = workspacePolicy(
    workspaceRoot === undefined
      ? consumer.directory
      : fs.realpathSync(workspaceRoot),
    catalogs,
  );
  /** @type {Edge[]} */
  const graphEdges = [];
  /** @type {Peer[]} */
  const peerChecks = [];
  const selectedRoots = new Map(
    selectedNames.map(name => [
      name,
      resolvePackage(consumer, name, name, catalogs, policy),
    ]),
  );
  // Only an installed upstream peer can use a range. Importers and published
  // framework owners must declare the native release exactly in every block.
  /** @param {Owner} owner @param {string} name */
  function nativePeer(owner, name) {
    const version = nativeRegistryVersion(name);
    const range = owner.manifest.peerDependencies?.[name];
    return (
      version !== undefined &&
      !selectedRoots.has(name) &&
      !memberRoots.has(owner.directory) &&
      !frameworkOwner(owner.manifest) &&
      !commitsDescriptor(owner.manifest) &&
      !has(owner.manifest, 'dependencies', name) &&
      !has(owner.manifest, 'optionalDependencies', name) &&
      typeof range === 'string' &&
      semver.satisfies(version, range) &&
      installedManifest(owner, name) !== undefined
    );
  }
  /** @param {Owner} owner @param {string} name @param {Owner[]} pending */
  function enqueueDependency(owner, name, pending) {
    const native =
      isNativeRegistryRequest(owner.manifest, name) || nativePeer(owner, name);
    if (names.includes(name) && !native) return;
    const resolved = resolveDependency(
      owner,
      name,
      catalogs,
      policy,
      peerChecks,
    );
    if (resolved === null) return;
    if (
      native ||
      (resolved.manifest.name !== undefined &&
        names.includes(resolved.manifest.name))
    )
      assert(
        native &&
          resolved.manifest.name === name &&
          resolved.manifest.version === nativeRegistryVersion(name),
        `${name}: private support correction alias is forbidden`,
      );
    graphEdges.push({ owner, name, resolved });
    pending.push(resolved);
  }
  while (queue.length > 0) {
    signal?.throwIfAborted();
    const owner = queue.shift();
    assert(owner !== undefined);
    if (seen.has(owner.directory)) continue;
    seen.set(owner.directory, owner);
    assert(
      seen.size <= 20000,
      'Installed consumer graph exceeds bounded review size',
    );
    const importer =
      owner.directory === consumer.directory ||
      (memberRoots.has(owner.directory) && !frameworkOwner(owner.manifest));
    const strictOwner =
      importer ||
      frameworkOwner(owner.manifest) ||
      commitsDescriptor(owner.manifest);
    // A descriptor-bearing manifest commits even without a support edge. Upstream
    // devDependencies do not participate in a consumer's installed runtime graph.
    const edges = supportEdges(owner.manifest).filter(
      name =>
        strictOwner ||
        (!nativePeer(owner, name) &&
          runtimeBlocks.some(block => has(owner.manifest, block, name))),
    );
    if (
      commitsDescriptor(owner.manifest) ||
      (strictOwner && edges.length > 0)
    ) {
      assert.deepEqual(
        owner.manifest.ultramodern?.supportArtifacts,
        descriptor,
        `${owner.manifest.name}: owner must commit to exact support descriptor`,
      );
    }
    if (edges.length > 0) {
      for (const name of edges) {
        const runtime =
          has(owner.manifest, 'dependencies', name) ||
          has(owner.manifest, 'optionalDependencies', name) ||
          has(owner.manifest, 'peerDependencies', name) ||
          has(owner.manifest, 'peerDependenciesMeta', name);
        // Published dev-only tooling is not a public peer requirement and is
        // not installed transitively. Its declared authority is still checked.
        if (strictOwner && !importer) {
          assert(
            !has(owner.manifest, 'dependencies', name) &&
              !has(owner.manifest, 'optionalDependencies', name),
            `${name}: framework owner must use a peer, not a private correction dependency`,
          );
          /** @type {string|undefined} */
          const development = owner.manifest.devDependencies?.[name];
          if (development !== undefined)
            assert(
              development === protocol.cohort[name] ||
                development === supportRequest(name),
              `${name}: wrong framework development authority`,
            );
          if (runtime) {
            assert.equal(
              owner.manifest.peerDependencies?.[name],
              protocol.cohort[name],
              `${name}: wrong framework peer`,
            );
            if (owner.manifest.peerDependenciesMeta?.[name]?.optional === true)
              assert.equal(
                name,
                '@effect/opentelemetry',
                'Only Effect support integration may be optional',
              );
          }
        }
        if (importer || runtime) {
          const optionalUpstream =
            !strictOwner &&
            (has(owner.manifest, 'optionalDependencies', name) ||
              (!has(owner.manifest, 'dependencies', name) &&
                owner.manifest.peerDependenciesMeta?.[name]?.optional ===
                  true));
          if (optionalUpstream && !selectedRoots.has(name)) continue;
          const selectedRoot = selectedRoots.get(name);
          assert(
            selectedRoot !== undefined,
            `${name}: owner closure requires a selected direct host`,
          );
          if (!strictOwner) {
            for (const block of runtimeBlocks) {
              if (!has(owner.manifest, block, name)) continue;
              /** @type {string|undefined} */
              const range = owner.manifest[block]?.[name];
              assert(
                typeof range === 'string' &&
                  semver.validRange(range) !== null &&
                  semver.satisfies(protocol.cohort[name], range),
                `${name}: upstream ${block} range does not admit selected support version`,
              );
            }
            if (
              optionalUpstream &&
              resolveDependency(owner, name, catalogs, policy) === null
            )
              continue;
          }
          for (const specifier of publicSpecifiers(name)) {
            const resolved = resolvePackage(
              owner,
              name,
              specifier,
              catalogs,
              policy,
            );
            assert.equal(
              resolved.manifest.version,
              protocol.cohort[name],
              `${name}: wrong installed support version`,
            );
            assert.equal(
              resolved.directory,
              selectedRoot.directory,
              `${name}: wrong physical peer / duplicate support correction at ${owner.directory}`,
            );
            resolutions.push({
              owner: owner.directory,
              name,
              specifier,
              entry: resolved.entry,
              directory: resolved.directory,
            });
          }
        }
      }
      if (owner.directory !== consumer.directory && strictOwner)
        packedOwners.push(
          snapshot(owner, importer ? 'root-direct' : 'framework-peer'),
        );
      owners.push({
        directory: owner.directory,
        name: owner.manifest.name,
        role: importer
          ? 'root-direct'
          : strictOwner
            ? 'framework-peer'
            : 'upstream-runtime',
        supportPackages: edges,
      });
    }
    // Actual installed dependency closure, not a built-in guess about historical
    // framework package names. Transitive development edges are not installed.
    const blocks = importer ? allBlocks : runtimeBlocks;
    for (const name of new Set(
      blocks.flatMap(block => Object.keys(owner.manifest[block] ?? {})),
    )) {
      enqueueDependency(owner, name, queue);
    }
  }
  // A plain peer range may be supplied under an npm alias, but only by an
  // actual installer context that resolves this consumer and declares the host
  // identity. Ordinary npm copies may differ physically; support hosts may not.
  // Resolve the complete graph first: provider traversal order is not authority.
  /** @param {Peer} peer */
  const peerProven = peer =>
    graphEdges.some(edge => {
      if (edge.resolved.directory !== peer.owner.directory) return false;
      const providerEdge = graphEdges.find(
        candidate =>
          candidate.owner.directory === edge.owner.directory &&
          candidate.name === peer.name &&
          candidate.resolved.manifest.name === peer.resolved.manifest.name &&
          candidate.resolved.manifest.version ===
            peer.resolved.manifest.version &&
          (memberRoots.has(candidate.owner.directory)
            ? directBlocks
            : runtimeBlocks.filter(block => block !== 'peerDependencies')
          ).some(block => has(candidate.owner.manifest, block, peer.name)),
      );
      if (providerEdge === undefined) return false;
      const alias = npmAlias(
        effectiveRequest(edge.owner, peer.name, catalogs, policy),
      );
      return (
        alias !== null &&
        alias.name === peer.resolved.manifest.name &&
        semver.validRange(alias.range) !== null &&
        peer.resolved.manifest.version !== undefined &&
        semver.satisfies(peer.resolved.manifest.version, alias.range) &&
        peer.request !== undefined &&
        semver.validRange(peer.request) !== null &&
        semver.satisfies(peer.resolved.manifest.version, peer.request)
      );
    });
  // A nested importer may inherit peers from the workspace's installation
  // without itself depending on the package that supplies the alias. Consult
  // that actual root's installed graph, not unrelated packages in node_modules.
  if (
    workspaceRoot !== undefined &&
    peerChecks.some(peer => !peerProven(peer))
  ) {
    const contextQueue = [manifestAt(workspaceRoot)];
    const contextSeen = new Set();
    while (contextQueue.length > 0) {
      signal?.throwIfAborted();
      const owner = contextQueue.shift();
      assert(owner !== undefined);
      if (contextSeen.has(owner.directory)) continue;
      contextSeen.add(owner.directory);
      if (seen.has(owner.directory)) {
        contextQueue.push(
          ...graphEdges
            .filter(edge => edge.owner.directory === owner.directory)
            .map(edge => edge.resolved),
        );
        continue;
      }
      seen.set(owner.directory, owner);
      assert(
        seen.size <= 20000,
        'Installed consumer graph exceeds bounded review size',
      );
      if (
        commitsDescriptor(owner.manifest) ||
        (frameworkOwner(owner.manifest) &&
          supportEdges(owner.manifest).length > 0)
      )
        assert.deepEqual(
          owner.manifest.ultramodern?.supportArtifacts,
          descriptor,
          `${owner.manifest.name}: owner must commit to exact support descriptor`,
        );
      const blocks = memberRoots.has(owner.directory)
        ? allBlocks
        : runtimeBlocks;
      for (const name of new Set(
        blocks.flatMap(block => Object.keys(owner.manifest[block] ?? {})),
      )) {
        enqueueDependency(owner, name, contextQueue);
      }
    }
  }
  for (const peer of peerChecks)
    assert(
      peerProven(peer),
      `Wrong owning manifest for ${peer.name}: no installed peer provider alias authority`,
    );
  // Owners came from real manifest bytes; no caller manifest projections.
  /** @type {Map<string,Buffer>} */
  const payloads = new Map();
  /** @type {typeof fetch} */
  const transport = async (url, options) => {
    const bytes = await readBytes(url, { ...options, fetchArtifact });
    if (
      typeof url === 'string' &&
      selectedNames.some(name => supportRequest(name) === url)
    )
      payloads.set(url, bytes);
    return new Response(bytes);
  };
  const pins = await verifySupportInputs({
    descriptor,
    owningPackages: packedOwners,
    readGithub: readGithub ?? githubReader({ fetchArtifact, signal }),
    fetchArtifact: transport,
    signal,
  });
  const packages = selectedNames.map(name => {
    const owner = selectedRoots.get(name);
    assert(owner !== undefined, `Missing selected root: ${name}`);
    const pin = pins[name];
    assert(pin !== undefined, `Missing verified support pin: ${name}`);
    const archive = payloads.get(pin.request);
    assert(archive !== undefined, `Missing support archive: ${name}`);
    const files = inspectInstalled(owner, archive);
    return {
      name,
      version: pin.version,
      directory: owner.directory,
      entry: owner.entry,
      files,
      request: pin.request,
      integrity: pin.integrity,
    };
  });
  // Detect manifest/resolution changes during authentication before issuing proof.
  for (const owner of seen.values())
    assert(
      fs.readFileSync(owner.filename).equals(owner.bytes),
      `Installed owner manifest changed during verification: ${owner.filename}`,
    );
  for (const [filename, { bytes }] of catalogs)
    assert(
      fs.readFileSync(filename).equals(bytes),
      `Installed workspace catalog changed during verification: ${filename}`,
    );
  if (workspaceRoot !== undefined)
    assert.deepEqual(
      supportWorkspaceImporters(workspaceRoot),
      [...memberRoots].sort(),
      'Workspace importer membership changed during verification',
    );
  for (const { owner, name, resolved } of graphEdges) {
    const current = resolveDependency(owner, name, catalogs, policy, []);
    assert.equal(
      current?.directory,
      resolved.directory,
      'Installed dependency resolution changed during verification',
    );
    assert.equal(
      current?.entry,
      resolved.entry,
      'Installed dependency entry changed during verification',
    );
  }
  for (const resolution of resolutions) {
    const owner = manifestAt(resolution.owner);
    const current = resolvePackage(
      owner,
      resolution.name,
      resolution.specifier,
      catalogs,
      policy,
    );
    assert.equal(
      current.directory,
      resolution.directory,
      'Support resolution changed during verification',
    );
    assert.equal(
      current.entry,
      resolution.entry,
      'Support entry changed during verification',
    );
  }
  signal?.throwIfAborted();
  return freeze({
    schema: 'ultramodern.support-consumer.v1',
    root: consumer.directory,
    producer: descriptor.producer,
    selectedPackages: selectedNames,
    packages,
    owners,
    resolutions,
    validation: 'static-installed-bytes-and-resolution-only',
  });
}

/** @param {string[]} argv */
export function parseSupportConsumerArgs(argv) {
  /** @type {Partial<Record<'--root'|'--descriptor'|'--select',string>>} */
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    assert(
      option === '--root' || option === '--descriptor' || option === '--select',
      `Unknown option: ${option}`,
    );
    assert(!Object.hasOwn(result, option), `Duplicate option: ${option}`);
    const value = argv[++i];
    assert(
      typeof value === 'string' && value !== '' && !value.startsWith('--'),
      `Missing value for ${option}`,
    );
    result[option] = value;
  }
  assert(
    result['--root'] !== undefined && result['--descriptor'] !== undefined,
    'Usage: --root <installed consumer> --descriptor <JSON file> [--select <comma-separated names>]',
  );
  return {
    root: result['--root'],
    descriptorPath: result['--descriptor'],
    ...(result['--select'] !== undefined
      ? { selectedPackages: result['--select'].split(',') }
      : {}),
  };
}
if (isDirectRun(import.meta.url)) {
  try {
    const { descriptorPath, ...options } = parseSupportConsumerArgs(
      process.argv.slice(2),
    );
    const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
    console.log(
      JSON.stringify(
        await verifySupportConsumer({ ...options, descriptor }),
        null,
        2,
      ),
    );
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    console.error(error.message);
    process.exitCode = 1;
  }
}
