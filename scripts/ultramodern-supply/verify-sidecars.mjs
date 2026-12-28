#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { packageMetadataRepository } from '../ultramodern-publish/lib/prepare-bleedingdev-packages/constants.mjs';

const workspace = new URL(
  '../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/',
  import.meta.url,
);
/** @type {typeof import('../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/patch-inventory.js')} */
const { default: inventory } = await import(
  new URL('patch-inventory.ts', workspace).href
);
/** @type {typeof import('../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.js')} */
const {
  MODULE_FEDERATION_NODE_VERSION,
  MODULE_FEDERATION_VERSION,
  ULTRAMODERN_PACKAGE_PINS,
  ULTRAMODERN_SIDECAR_OVERRIDES,
} = await import(new URL('versions.ts', workspace).href);

const root = fileURLToPath(new URL('../../', import.meta.url));
/**
 * @typedef {Record<string, string>} Pins
 * @typedef {Partial<Record<'dependencies'|'optionalDependencies'|'peerDependencies'|'devDependencies', Pins>>} Blocks
 * @typedef {Blocks & {name:string}} Manifest
 * @typedef {{name:string, version:string}} Identity
 * @typedef {{upstream:Identity, fork:Identity}} AliasTarget
 * @typedef {{inventory:string}|{path:string, sha256?:string}} Patch
 * @typedef {AliasTarget & {id:string, manifestChanges:Blocks, patch?:Patch|null}} Recipe
 * @typedef {Recipe & {upstream:{integrity:string, tarball?:string}, license:string, artifacts:readonly string[]}} ArtifactRecipe
 * @typedef {{artifactsDir?:string|undefined,materializeTo?:string|undefined}} OutputOptions
 * @typedef {{block:string,name:string,specifier:string,target:Recipe}} Edge
 */
/** @type {ArtifactRecipe[]} */
const recipes = JSON.parse(
  fs.readFileSync(new URL('./sidecars.json', import.meta.url), 'utf8'),
);
/** @type {Array<'dependencies'|'optionalDependencies'|'peerDependencies'>} */
const consumerBlocks = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
];
const forkSpecifier = /^npm:(@bleedingdev\/[\w.-]+)@(.+)$/u;

/**
 * Framework runtime edges that still name an upstream package with a recipe,
 * because the fork version they must declare is not on npm yet. The monorepo
 * cannot install an unpublished alias, so local qualification resolves the
 * recipe's exact upstream version. Redact's entry is qualification-only: a
 * published default runtime must declare the patched fork alias after its
 * publication has matured past the 24h release-age gate.
 *
 * `@bleedingdev/mf-runtime@2.9.2` reaches runtime-core's
 * resetFederationRuntime (module-federation/core#5152). Backend federation in
 * plugin-bff-extensions creates its own instance and never calls it.
 *
 * These framework edges declare reviewed sidecars that have not had their
 * first signed publication yet and resolve the patched upstream in the monorepo.
 */
export const unpublishedForkEdges = [
  // The SDK fork has not had its first signed release plus 24h admission.
  {
    importer: 'packages/runtime/federation-runtime',
    published: '@bleedingdev/modern-js-federation-runtime',
    dependency: '@module-federation/sdk',
  },
  {
    importer: 'packages/cli/plugin-bff-extensions',
    published: '@bleedingdev/modern-js-plugin-bff-extensions',
    dependency: '@module-federation/runtime',
  },
  // The merged 2.9.2 patch carries a renderer hunk the published 2.9.3
  // modern-js-v3 fork lacks; its fork version moves to 2.9.4 and this edge
  // declares it once published.
  {
    importer: 'packages/toolkit/ultramodern-create',
    published: '@bleedingdev/modern-js-ultramodern-create',
    dependency: '@module-federation/modern-js-v3',
  },
];

/**
 * Whether `consumer`'s `dependency` edge may still be the upstream `specifier`.
 * A lockfile version may carry its peer suffix, e.g. `2.2.11(core-js@3.50.0)`.
 * @param {string} consumer
 * @param {string} dependency
 * @param {string} specifier
 * @param {Pick<Recipe,"upstream">} recipe
 */
export const isUnpublishedForkEdge = (
  consumer,
  dependency,
  specifier,
  recipe,
) =>
  (specifier === recipe.upstream.version ||
    String(specifier).startsWith(`${recipe.upstream.version}(`)) &&
  unpublishedForkEdges.some(
    edge =>
      edge.dependency === dependency &&
      (edge.importer === consumer || edge.published === consumer),
  );

/**
 * Every recipe must be reachable from a generator runtime pin or an alias the
 * publisher emits into a runtime, optional or peer dependency of a published
 * cohort manifest, directly or through the alias edges of another reachable
 * recipe. Only exact aliases of the recipe's fork version count. A repository
 * patch never makes a consumer: it patches the upstream identity, not the
 * published fork. devDependencies never make a consumer either.
 * @param {Recipe[]} recipeList
 * @param {{generatorPins:Pins[],publishedManifests:Manifest[]}} options
 */
export function assertRecipeConsumers(
  recipeList,
  { generatorPins, publishedManifests },
) {
  const byFork = new Map(
    recipeList.map(item => [`${item.fork.name}@${item.fork.version}`, item]),
  );
  /** @type {Set<Recipe>} */
  const reached = new Set();
  /** @param {Recipe|undefined} recipe */
  const reach = recipe => {
    if (recipe !== undefined) reached.add(recipe);
  };
  /** @param {Pins|undefined} dependencies */
  const reachSpecifiers = dependencies => {
    for (const specifier of Object.values(dependencies ?? {})) {
      const [, fork, version] = forkSpecifier.exec(String(specifier)) ?? [];
      reach(byFork.get(`${fork}@${version}`));
    }
  };
  /** @param {Blocks} manifest */
  const reachBlocks = manifest => {
    for (const block of consumerBlocks) reachSpecifiers(manifest[block]);
  };
  // The publisher ships source edges unchanged, so a cohort package that names
  // an upstream package with a recipe would ship the uncorrected artifact.
  const recipesByUpstream = Map.groupBy(recipeList, item => item.upstream.name);
  for (const manifest of publishedManifests) {
    for (const block of consumerBlocks) {
      for (const [name, specifier] of Object.entries(manifest[block] ?? {})) {
        const candidates = recipesByUpstream.get(name);
        if (candidates === undefined) continue;
        const expected = candidates.map(
          recipe => `npm:${recipe.fork.name}@${recipe.fork.version}`,
        );
        const unpublished = candidates.find(recipe =>
          isUnpublishedForkEdge(manifest.name, name, specifier, recipe),
        );
        assert.ok(
          expected.includes(specifier) || unpublished !== undefined,
          `${manifest.name} ${block}.${name} is ${specifier}; declare ${expected.join(' or ')} in source`,
        );
        // A listed unpublished fork edge is the recipe's declared consumer
        // until the fork is on npm and the edge becomes its exact alias.
        reach(unpublished);
      }
    }
  }
  for (const pins of generatorPins) reachSpecifiers(pins);
  for (const manifest of publishedManifests) reachBlocks(manifest);
  for (const recipe of reached) reachBlocks(recipe.manifestChanges);
  const orphan = recipeList.find(item => !reached.has(item));
  assert.ok(
    orphan === undefined,
    `sidecar ${orphan?.id} has no runtime consumer; delete the recipe or wire a consumer`,
  );
}

/** Check the repository recipes against the generator's runtime pins and the published cohort manifests.
 * @param {Manifest[]} publishedManifests
 */
export function assertRepositoryRecipeConsumers(publishedManifests) {
  assertModuleFederationRelease(recipes);
  // These active recipe roots are qualified independently. Candidate profiles
  // must never introduce unpublished identities into the active consumer graph.
  const qualifiedProfilePins = ['mf-sdk', 'tanstack-redact'].map(id => {
    const recipe = recipes.find(item => item.id === id);
    assert.ok(recipe, `missing active qualification recipe: ${id}`);
    return {
      [recipe.fork.name]: `npm:${recipe.fork.name}@${recipe.fork.version}`,
    };
  });
  assertRecipeGraph(recipes, {
    generatorPins: [
      ...Object.values(ULTRAMODERN_PACKAGE_PINS),
      ULTRAMODERN_SIDECAR_OVERRIDES,
      ...qualifiedProfilePins,
    ],
  });
  assertRecipeConsumers(recipes, {
    // The standalone SDK and Redact qualifiers are direct installed public API
    // consumers. Their immutable profiles also drive the exact installer
    // dependencies.
    generatorPins: [
      ...Object.entries(ULTRAMODERN_PACKAGE_PINS)
        .filter(([block]) => !block.endsWith('DevDependencies'))
        .map(([, pins]) => pins),
      ULTRAMODERN_SIDECAR_OVERRIDES,
      ...qualifiedProfilePins,
    ],
    publishedManifests,
  });
}

// Fork publication versions are immutable correction identities; only their
// upstream source releases must follow the generator's MF release pins.
/**
 * @param {Pick<Recipe,"upstream">[]} recipeList
 */
export function assertModuleFederationRelease(recipeList) {
  for (const { upstream } of recipeList) {
    if (!upstream.name.startsWith('@module-federation/')) continue;
    const expected =
      upstream.name === '@module-federation/node'
        ? MODULE_FEDERATION_NODE_VERSION
        : MODULE_FEDERATION_VERSION;
    assert.equal(
      upstream.version,
      expected,
      `${upstream.name} source must use the generator release ${expected}`,
    );
  }
}

/**
 * Resolve the recipe graph. Every `npm:@bleedingdev/<fork>@<version>` alias in
 * a recipe or a generator pin must name a recipe at exactly that version, so
 * deleting a recipe fails here instead of publishing a dangling alias. A
 * runtime, optional or peer alias is a graph edge; any other manifest change
 * is a correction the recipe carries itself, like a patch.
 * @param {Recipe[]} recipeList
 * @param {Pins[]} generatorPins
 */
function recipeGraph(recipeList, generatorPins) {
  const byFork = new Map(
    recipeList.map(item => [`${item.fork.name}@${item.fork.version}`, item]),
  );
  /** @param {string} owner @param {string} specifier */
  const resolve = (owner, specifier) => {
    const [, fork, version] = forkSpecifier.exec(String(specifier)) ?? [];
    if (fork === undefined) return undefined;
    const target = byFork.get(`${fork}@${version}`);
    assert.ok(
      target,
      `${owner} aliases ${specifier}, which no sidecar recipe publishes; restore the recipe or drop the alias`,
    );
    return target;
  };
  for (const pins of generatorPins)
    for (const [name, specifier] of Object.entries(pins))
      resolve(`generator pin ${name}`, specifier);
  /** @type {Map<Recipe, Edge[]>} */
  const edges = new Map();
  /** @type {Set<Recipe>} */
  const corrections = new Set();
  for (const recipe of recipeList) {
    const aliases = [];
    for (const [block, changes] of Object.entries(recipe.manifestChanges)) {
      for (const [name, specifier] of Object.entries(changes)) {
        const target = resolve(
          `sidecar ${recipe.id} ${block}.${name}`,
          specifier,
        );
        if (target === undefined) corrections.add(recipe);
        else if (consumerBlocks.some(key => key === block))
          aliases.push({ block, name, specifier, target });
      }
    }
    edges.set(recipe, aliases);
  }
  return { corrections, edges };
}

/**
 * Split the recipes into those that still carry or reach a correction and the
 * retirable rest, treating the `upstreamed` recipes' patches as already
 * shipped by upstream.
 * @param {Recipe[]} recipeList
 * @param {{generatorPins:Pins[],upstreamed:Set<Recipe>}} options
 */
function partitionRecipes(recipeList, { generatorPins, upstreamed }) {
  const { corrections, edges } = recipeGraph(recipeList, generatorPins);
  /** @type {Map<Recipe, Recipe[]>} */
  const parents = new Map(recipeList.map(item => [item, []]));
  for (const [recipe, aliases] of edges)
    for (const { target } of aliases) {
      const list = parents.get(target);
      assert.ok(list);
      list.push(recipe);
    }
  const required = new Set(
    recipeList.filter(
      item =>
        corrections.has(item) || (item.patch != null && !upstreamed.has(item)),
    ),
  );
  for (const item of required) {
    const list = parents.get(item);
    assert.ok(list);
    for (const parent of list) {
      required.add(parent);
    }
  }
  return {
    edges,
    required,
    retirable: recipeList.filter(item => !required.has(item)),
  };
}

/**
 * A recipe without a patch exists only to rewire a runtime dependency onto a
 * corrected recipe. Reject any recipe that neither carries a correction nor
 * reaches one through its runtime aliases, and any alias whose recipe is gone.
 * @param {Recipe[]} recipeList
 * @param {{generatorPins?:Pins[]}} options
 */
export function assertRecipeGraph(recipeList, { generatorPins = [] } = {}) {
  const [orphan] = partitionRecipes(recipeList, {
    generatorPins,
    upstreamed: new Set(),
  }).retirable;
  assert.ok(
    orphan === undefined,
    `sidecar ${orphan?.id} has no patched descendant; delete recipe`,
  );
}

/**
 * Report what upstream releases make retirable: each upstreamed patch, every
 * recipe that no longer reaches a correction, and every alias a remaining
 * recipe must drop.
 * @param {Recipe[]} recipeList
 * @param {Map<Recipe,string>} upstreamed
 * @param {{generatorPins?:Pins[]}} options
 */
export function assertNoUpstreamedPatches(
  recipeList,
  upstreamed,
  { generatorPins = [] } = {},
) {
  const { edges, required, retirable } = partitionRecipes(recipeList, {
    generatorPins,
    upstreamed: new Set(upstreamed.keys()),
  });
  const lines = [...upstreamed].map(
    ([recipe, version]) =>
      `sidecar ${recipe.id} patch is already present in ${recipe.upstream.name}@${version}${required.has(recipe) ? '; drop the patch, the recipe still rewires to a patched recipe' : ''}`,
  );
  if (retirable.length > 0)
    lines.push(
      `retirable sidecars: ${retirable.map(item => item.id).join(', ')}; delete these recipes and move their consumers to the upstream release`,
    );
  for (const recipe of required) {
    const aliases = edges.get(recipe);
    assert.ok(aliases);
    for (const { block, name, specifier, target } of aliases)
      if (!required.has(target))
        lines.push(
          `sidecar ${recipe.id} must drop ${block}.${name} ${specifier} when ${target.id} is retired`,
        );
  }
  assert.ok(lines.length === 0, lines.join('\n'));
}

/**
 * @param {Recipe} recipe
 */
function recipePatch(recipe) {
  let patch = recipe.patch;
  assert.ok(patch);
  if ('inventory' in patch) {
    const key = patch.inventory;
    patch = inventory.find(
      item => `${item.packageName}@${item.version}` === key,
    );
    assert.ok(patch, `${recipe.id}: missing canonical patch`);
  }
  const patchBytes = fs.readFileSync(path.resolve(root, patch.path));
  assert.equal(
    createHash('sha256').update(patchBytes).digest('hex'),
    patch.sha256,
    `${recipe.id}: recipe patch integrity`,
  );
  return patchBytes;
}

/**
 * @param {string} left
 * @param {string} right
 */
function compareVersions(left, right) {
  /** @param {string} version */
  const parse = version => {
    const [release = ''] = version.split('+');
    const [core = '', pre] = release.split(/-(.*)/su);
    return { core: core.split('.').map(Number), pre: pre?.split('.') };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index++)
    if (a.core[index] !== b.core[index])
      return Number(a.core[index]) - Number(b.core[index]);
  if (a.pre === undefined || b.pre === undefined)
    return (a.pre !== undefined ? -1 : 0) + (b.pre !== undefined ? 1 : 0);
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const [x, y] = [a.pre[index], b.pre[index]];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const numeric = /^\d+$/u;
    if (numeric.test(x) && numeric.test(y)) return Number(x) - Number(y);
    if (numeric.test(x) !== numeric.test(y)) return numeric.test(x) ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Whether `version` lies inside a published manifest's declared dependency
 * range. Only the exact, caret and tilde forms that reviewed upstream
 * artifacts declare are understood; any other range fails closed.
 * @param {string} version
 * @param {string} range
 */
export function satisfiesDeclaredRange(version, range) {
  const match = /^([\^~]?)(\d+)\.(\d+)\.(\d+)$/u.exec(String(range));
  assert.ok(match, `unsupported declared dependency range ${range}`);
  const [, operator, ...floor] = match;
  const lower = floor.join('.');
  if (operator === '') return version === lower;
  const candidate = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (candidate === null) return false;
  const [major, minor] = floor.map(Number);
  const [candidateMajor, candidateMinor] = candidate.slice(1).map(Number);
  if (operator === '^' && major === 0 && minor === 0) return version === lower;
  return (
    candidateMajor === major &&
    ((operator === '^' && major !== 0) || candidateMinor === minor) &&
    compareVersions(version, lower) >= 0
  );
}

/**
 * Fetch the newest registry release of the recipe's upstream major.minor
 * (prereleases only when the pin is one), authenticated by its packument
 * integrity. Returns undefined when the pin is already that release.
 * @param {Recipe} recipe
 */
async function fetchLatestTarball(recipe) {
  const { name, version } = recipe.upstream;
  const response = await fetch(
    `https://registry.npmjs.org/${name.replace('/', '%2f')}`,
    { signal: AbortSignal.timeout(30_000) },
  );
  assert.ok(response.ok, `${name}: packument fetch failed: ${response.status}`);
  const packument = await response.json();
  const line = version.split('.').slice(0, 2).join('.');
  const [latest] = Object.keys(packument.versions)
    .filter(
      candidate =>
        candidate.split('.').slice(0, 2).join('.') === line &&
        (version.includes('-') || !candidate.includes('-')),
    )
    .sort((left, right) => compareVersions(right, left));
  if (latest === undefined || compareVersions(latest, version) <= 0)
    return undefined;
  const { tarball, integrity } = packument.versions[latest].dist;
  const tarballResponse = await fetch(tarball, {
    signal: AbortSignal.timeout(30_000),
  });
  assert.ok(
    tarballResponse.ok,
    `${name}@${latest}: tarball fetch failed: ${tarballResponse.status}`,
  );
  const bytes = Buffer.from(await tarballResponse.arrayBuffer());
  assert.equal(
    `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    integrity,
    `${name}@${latest}: tarball integrity`,
  );
  return { bytes, version: latest };
}

/**
 * Extract `name` inside `directory`. tar runs there with a relative archive
 * name: Git Bash's GNU tar on Windows reads `C:\...` as a remote `host:path`.
 * @param {string} directory
 * @param {string} name
 */
function extractTarball(directory, name) {
  execFileSync('tar', ['-xzf', name], { cwd: directory, stdio: 'pipe' });
}

/**
 * Map each patched recipe whose patch reverse-applies with zero fuzz to the
 * newest upstream release of its major.minor, i.e. upstream already ships it.
 * @param {Recipe[]} recipeList
 */
export async function findUpstreamedPatches(
  recipeList,
  { latestTarball = fetchLatestTarball } = {},
) {
  /** @type {Map<Recipe,string>} */
  const upstreamed = new Map();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-upstream-'));
  try {
    for (const recipe of recipeList.filter(item => item.patch != null)) {
      const latest = await latestTarball(recipe);
      if (latest === undefined) continue;
      const directory = path.join(temp, recipe.id);
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'upstream.tgz'), latest.bytes);
      extractTarball(directory, 'upstream.tgz');
      try {
        execFileSync('patch', ['-p1', '-R', '-f', '--dry-run', '--fuzz=0'], {
          cwd: path.join(directory, 'package'),
          input: recipePatch(recipe),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        upstreamed.set(recipe, latest.version);
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            'status' in error &&
            typeof error.status === 'number'
          )
        )
          throw error;
      }
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return upstreamed;
}

/**
 * @param {string} directory
 * @returns {string[]}
 */
function nestedNodeModules(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap(entry => {
      const absolute = path.join(directory, entry.name);
      return entry.name === 'node_modules'
        ? [absolute]
        : nestedNodeModules(absolute);
    });
}

/**
 * @param {string} url
 */
async function fetchPinnedTarball(url) {
  for (let attempt = 1; ; attempt++) {
    let response;
    let bytes;
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const code =
        cause !== null && typeof cause === 'object' && 'code' in cause
          ? cause.code
          : undefined;
      const reason =
        code ??
        (error instanceof Error && 'code' in error ? error.code : undefined);
      const transient =
        (error instanceof Error && error.name === 'TimeoutError') ||
        (typeof reason === 'string' &&
          [
            'ETIMEDOUT',
            'ECONNRESET',
            'EAI_AGAIN',
            'ENETUNREACH',
            'ECONNREFUSED',
            'UND_ERR_CONNECT_TIMEOUT',
            'UND_ERR_SOCKET',
          ].includes(reason));
      if (!transient || attempt === 3) {
        throw new Error(
          `Upstream tarball fetch failed for ${url} after ${attempt} attempt(s)`,
          { cause: error },
        );
      }
      continue;
    }
    assert.ok(response.ok, `upstream fetch failed: ${response.status}`);
    assert.ok(bytes);
    return bytes;
  }
}

/**
 * Reconstruct a recipe from its pinned tarball in an owned temporary directory,
 * or into `materializeTo` when given.
 * @param {string} id
 * @param {OutputOptions} options
 */
export async function verifySidecar(id, { artifactsDir, materializeTo } = {}) {
  const recipe = recipes.find(item => item.id === id);
  assert.ok(recipe, `unknown sidecar: ${id}`);
  return reconstructSidecarRecipe(recipe, {
    aliasTargets: recipes,
    artifactsDir,
    materializeTo,
  });
}

// Internal producer API: callers supply the already validated, source-bound recipe.
// No CLI or environment option can select an alternate recipe file. Every alias
// the recipe projects must name one of `aliasTargets`, the caller's reviewed set.
/**
 * @param {ArtifactRecipe} recipe
 * @param {OutputOptions & {aliasTargets?:readonly AliasTarget[]}} options
 */
export async function reconstructSidecarRecipe(
  recipe,
  { aliasTargets = [], artifactsDir, materializeTo } = {},
) {
  const { id } = recipe;
  assert.deepEqual(
    recipe.artifacts,
    ['*'],
    `${id}: reconstruction requires the complete upstream artifact`,
  );
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-sidecar-'));
  try {
    const target = materializeTo ?? path.join(temp, 'reconstructed');
    let bytes;
    if (artifactsDir !== undefined) {
      // Explicit offline input must exist and is held to the same integrity check.
      bytes = fs.readFileSync(path.join(artifactsDir, `${id}.tgz`));
    } else {
      assert.ok(recipe.upstream.tarball);
      bytes = await fetchPinnedTarball(recipe.upstream.tarball);
    }
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    assert.equal(
      integrity,
      recipe.upstream.integrity,
      `${id}: upstream tarball integrity`,
    );
    fs.writeFileSync(path.join(temp, 'upstream.tgz'), bytes);
    extractTarball(temp, 'upstream.tgz');
    const upstreamDir = path.join(temp, 'package');
    // pnpm never installs node_modules directories shipped inside a package
    // tarball, so they are not part of the installable artifact. Republishing
    // them would declare files no consumer can receive.
    for (const nested of nestedNodeModules(upstreamDir)) {
      fs.rmSync(nested, { recursive: true, force: true });
      console.log(
        `${id}: dropped uninstallable ${path.relative(upstreamDir, nested)}`,
      );
    }
    const upstream = JSON.parse(
      fs.readFileSync(path.join(upstreamDir, 'package.json'), 'utf8'),
    );
    assert.equal(upstream.name, recipe.upstream.name);
    assert.equal(upstream.version, recipe.upstream.version);
    assert.equal(upstream.license, recipe.license);
    if (recipe.patch != null) {
      // -E removes the files an upstream PR deletes; GNU and BSD patch both
      // otherwise leave them behind empty.
      execFileSync('patch', ['-p1', '-E', '--fuzz=0', '--batch'], {
        cwd: upstreamDir,
        input: recipePatch(recipe),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    // A carried upstream PR can change the manifest too (for example its
    // `exports`), so the publication manifest projects the patched one.
    const patched = JSON.parse(
      fs.readFileSync(path.join(upstreamDir, 'package.json'), 'utf8'),
    );
    assert.equal(patched.name, upstream.name);
    assert.equal(patched.version, upstream.version);
    const projected = {
      ...patched,
      name: recipe.fork.name,
      version: recipe.fork.version,
      publishConfig: {
        registry: 'https://registry.npmjs.org/',
        access: 'public',
      },
      repository: {
        type: 'git',
        // npm provenance must name the repository producing this artifact.
        url: `git+https://github.com/${packageMetadataRepository()}.git`,
        directory: 'scripts/ultramodern-supply',
      },
    };
    for (const [key, changes] of Object.entries(recipe.manifestChanges)) {
      for (const [dependencyName, specifier] of Object.entries(changes)) {
        assert.ok(
          Object.hasOwn(patched[key] ?? {}, dependencyName),
          `${id}: recipe changes absent upstream ${key}.${dependencyName}`,
        );
        const [, fork, version] = forkSpecifier.exec(String(specifier)) ?? [];
        if (fork === undefined) continue;
        // An alias swaps bytes, never the API line the upstream manifest declared.
        const target = aliasTargets.find(
          item => item.fork.name === fork && item.fork.version === version,
        );
        assert.ok(
          target,
          `${id}: ${key}.${dependencyName} aliases ${specifier}, which is not in the reviewed recipe set`,
        );
        const declared = patched[key][dependencyName];
        assert.ok(
          target.upstream.name === dependencyName &&
            satisfiesDeclaredRange(target.upstream.version, declared),
          `${id}: ${key}.${dependencyName} declares ${declared}; ${specifier} reconstructs ${target.upstream.name} ${target.upstream.version}, outside that API line`,
        );
      }
      projected[key] = { ...patched[key], ...changes };
    }
    fs.writeFileSync(
      path.join(upstreamDir, 'package.json'),
      `${JSON.stringify(projected, null, 2)}\n`,
    );
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(upstreamDir, target, { recursive: true });
    console.log(
      `Reconstructed ${id}: authenticated ${recipe.upstream.name}@${recipe.upstream.version}, exact patch and publication manifest.`,
    );
    return upstream;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const args = process.argv.slice(2);
  const generatorPins = [
    ...Object.values(ULTRAMODERN_PACKAGE_PINS),
    ULTRAMODERN_SIDECAR_OVERRIDES,
  ];
  if (args.includes('--upstream-latest')) {
    assert.equal(args.length, 1, '--upstream-latest takes no other argument');
    assertNoUpstreamedPatches(recipes, await findUpstreamedPatches(recipes), {
      generatorPins,
    });
    console.log('No sidecar patch is present in its newest upstream release.');
  } else {
    assertRecipeGraph(recipes, { generatorPins });
    const offline = args.indexOf('--artifacts');
    const artifactsDir = offline < 0 ? undefined : args.splice(offline, 2)[1];
    assert.ok(
      offline < 0 || (artifactsDir !== undefined && artifactsDir.length > 0),
      '--artifacts requires a directory',
    );
    for (const id of args.length > 0 ? args : recipes.map(item => item.id))
      await verifySidecar(id, { artifactsDir });
  }
}
