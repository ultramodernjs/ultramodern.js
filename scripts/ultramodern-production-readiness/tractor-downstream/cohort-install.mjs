import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stringify as dump, parse as load } from 'yaml';
import {
  EFFECT_VERSION,
  nativeRegistryVersion,
  RSLIB_CORE_VERSION,
  TYPESCRIPT_VERSION,
} from '../../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';
import {
  inspectNpmTarball,
  readVerifiedPackageArtifactBytes,
} from '../../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { validateDescriptor as validateNativeDescriptor } from '../../ultramodern-renderers/native-artifacts/protocol.mjs';
import { supportProtocol as shippedSupportProtocol } from '../../ultramodern-support-artifacts/admitted-cohort.mjs';
import { validateExactExclusions } from '../published-create-proof/dependency-closure-audit.mjs';
import {
  compilerBootstrapSelectors,
  expectedReleaseCohort,
  reviewedCompilerTrustExclusions,
} from '../published-create-proof/package-cohort.mjs';
import { collectPackageJsonFiles } from './contract.mjs';

/**
 * @typedef {Record<string, string>} Selections
 * @typedef {{version: string, request: string}} Pin
 * @typedef {{packages: Record<string, Pin>}} Descriptor
 * @typedef {{dependencies?: Selections, devDependencies?: Selections, optionalDependencies?: Selections, peerDependencies?: Selections, ultramodern?: {nativeArtifacts?: Descriptor, supportArtifacts?: Descriptor}}} Manifest
 * @typedef {{aliases: Selections, release: {version: string}, cohortProjection?: {value: unknown}}} Cohort
 * @typedef {Parameters<typeof readVerifiedPackageArtifactBytes>[0] & {artifactPath:string}} Archive
 * @typedef {Cohort & {publishOrder: readonly string[], createPackage?: Archive, packages?: readonly Archive[], tools: {node: string, pnpm: string}, sidecars?: null | {packages: readonly {name: string, version: string}[]}}} Bundle
 * @typedef {{pnpmOverrides?: Selections, pnpmPackageExtensions?: Record<string, unknown>, trustPolicy?: string, trustPolicyIgnoreAfter?: number, trustPolicyExclude?: readonly string[] | undefined, producerEffectDependencies?: Selections | undefined, producerReactDependencies?: Selections | undefined}} ProducerPolicy
 */
const dependencyBlocks = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

export const tractorEffectPackages = [
  'effect',
  '@effect/opentelemetry',
  '@effect/tsgo',
];

export const tractorReactPackages = [
  'react',
  'react-dom',
  '@types/react',
  '@types/react-dom',
];

/**
 * @param {Selections | undefined} dependencies
 */
export function assertTractorReactDependencies(dependencies) {
  if (
    dependencies == null ||
    typeof dependencies !== 'object' ||
    Object.keys(dependencies).length !== tractorReactPackages.length ||
    tractorReactPackages.some(
      name =>
        typeof dependencies[name] !== 'string' ||
        !/^\d+\.\d+\.\d+$/u.test(dependencies[name] ?? ''),
    ) ||
    dependencies['react'] !== dependencies['react-dom']
  ) {
    throw new Error(
      'Exact producer React dependencies must select paired React and React DOM and exact type versions',
    );
  }
  return dependencies;
}

/**
 * @param {unknown} metadata
 * @returns {Descriptor}
 */
function readSupportDescriptor(metadata) {
  try {
    if (
      metadata === null ||
      typeof metadata !== 'object' ||
      !('supportArtifacts' in metadata)
    ) {
      throw new Error('Missing support artifact descriptor');
    }
    return shippedSupportProtocol.validateDescriptor(metadata.supportArtifacts);
  } catch (cause) {
    throw new Error(
      'Release create package must ship a valid support artifact descriptor for its Effect selection',
      { cause },
    );
  }
}

// Match the native Effect pair to the release source and the compiler to the packed producer.
/**
 * @param {Selections | undefined} dependencies
 * @param {readonly string[]} compilerSelectors
 */
function admitTractorEffectDependencies(dependencies, compilerSelectors) {
  const compilerPrefix = '@effect/tsgo@';
  const compiler = compilerSelectors.filter(selector =>
    selector.startsWith(compilerPrefix),
  );
  const admitted = {
    effect: EFFECT_VERSION,
    '@effect/opentelemetry': EFFECT_VERSION,
    '@effect/tsgo':
      compiler.length === 1
        ? compiler[0]?.slice(compilerPrefix.length)
        : undefined,
  };
  if (
    !/^\d+\.\d+\.\d+$/u.test(admitted.effect) ||
    !/^\d+\.\d+\.\d+$/u.test(admitted['@effect/tsgo'] ?? '') ||
    !isDeepStrictEqual(dependencies, admitted)
  ) {
    throw new Error(
      'Exact producer Effect dependencies must select native stable Effect, the matching native OpenTelemetry version and the packed producer compiler version',
    );
  }
  return admitted;
}

// The metadata API (including ./ast) comes from stable TypeScript, not the
// independently versioned tsrs executable or the consumer's previous cohort.
/**
 * @param {Manifest} manifest
 */
function admitMetadataDependencies({ dependencies, optionalDependencies }) {
  const typescript = dependencies?.['typescript'];
  if (
    dependencies === undefined ||
    typescript !== TYPESCRIPT_VERSION ||
    Object.hasOwn(dependencies, '@typescript/native') ||
    Object.hasOwn(optionalDependencies ?? {}, 'typescript') ||
    Object.hasOwn(optionalDependencies ?? {}, '@typescript/native')
  ) {
    throw new Error(
      `Packed producer must select TypeScript ${TYPESCRIPT_VERSION} without an @typescript/native alias`,
    );
  }
  return { typescript };
}

// Match the packed generator's readBundledFrameworkManifests: only dependency
// and optional-dependency edges establish the create bundle's peer context.
// Read authenticated archives, never this checkout's sources or installed graph.
/**
 * @param {Bundle} release
 * @param {Manifest} createManifest
 */
function readPackedToolingManifests(release, createManifest) {
  const packages = new Map(
    release.packages?.map(item => [item.sourceName, item]),
  );
  const manifests = new Map([
    ['@modern-js/ultramodern-create', createManifest],
  ]);
  for (const [owner, manifest] of manifests) {
    for (const [name, request] of Object.entries({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
    })) {
      if (
        !name.startsWith('@modern-js/') ||
        Boolean(release.aliases[name]) === false
      )
        continue;
      const expected = `npm:${release.aliases[name]}@${release.release.version}`;
      if (request !== expected) {
        throw new Error(
          `Packed framework edge ${owner} -> ${name} must select ${expected}`,
        );
      }
      if (manifests.has(name)) continue;
      const item = packages.get(name);
      if (item === undefined) {
        throw new Error(
          `Packed create bundle is missing framework owner ${name}`,
        );
      }
      const packed = inspectNpmTarball(
        readVerifiedPackageArtifactBytes(item, item.artifactPath),
      );
      const metadata = packed.packageJson['ultramodern'];
      if (
        packed.packageJson.name !== release.aliases[name] ||
        packed.packageJson.version !== release.release.version ||
        metadata === null ||
        typeof metadata !== 'object' ||
        !('sourceName' in metadata) ||
        metadata.sourceName !== name
      ) {
        throw new Error(
          `Packed framework owner ${name} differs from the cohort`,
        );
      }
      manifests.set(name, packed.packageJson);
    }
  }
  return manifests;
}

// Match toolingSupportDependencies: walk installed bundle owners, including
// optional peer reuse, but never transitive devDependencies or unbundled peers.
/**
 * @param {Manifest} manifest
 * @param {Map<string, Manifest>} manifests
 * @param {Descriptor} support
 */
function importerToolingSupport(manifest, manifests, support) {
  /** @type {Selections} */
  const hosts = {};
  const seen = new Set();
  const queue = Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
  });
  for (const name of queue) {
    if (seen.has(name)) continue;
    seen.add(name);
    const owner = manifests.get(name);
    if (owner === undefined) continue;
    for (const [peer, request] of Object.entries(
      owner.peerDependencies ?? {},
    )) {
      const version = nativeRegistryVersion(peer);
      if (version !== undefined) {
        if (request !== version)
          throw new Error(
            `Packed tooling peer ${name} -> ${peer} differs from native release ${version}`,
          );
        hosts[peer] = request;
        continue;
      }
      const pin = support.packages[peer];
      if (pin === undefined) continue;
      if (request !== pin.version && request !== pin.request) {
        throw new Error(
          `Packed tooling peer ${name} -> ${peer} differs from the support descriptor`,
        );
      }
      hosts[peer] = pin.request;
    }
    queue.push(
      ...Object.keys({
        ...owner.dependencies,
        ...owner.optionalDependencies,
        ...owner.peerDependencies,
      }).filter(dependency => manifests.has(dependency)),
    );
  }
  return hosts;
}

const nativeCore = '@tanstack/router-core';
const nativeReleasePrefix =
  'https://github.com/ultramodernjs/ultramodern.js/releases/download/native-renderers-';

// The packed create descriptor is the one native authority. A packed owner
// that records native metadata must repeat it exactly.
/**
 * @param {Manifest} createManifest
 * @param {Map<string, Manifest>} manifests
 */
function admitTractorNativeArtifacts(createManifest, manifests) {
  const descriptor = createManifest.ultramodern?.nativeArtifacts;
  if (descriptor === undefined) return undefined;
  try {
    validateNativeDescriptor(descriptor);
  } catch (cause) {
    throw new Error(
      'Release create package ships an invalid native artifact descriptor',
      { cause },
    );
  }
  for (const [name, manifest] of manifests) {
    const recorded = manifest.ultramodern?.nativeArtifacts;
    if (recorded !== undefined && !isDeepStrictEqual(recorded, descriptor)) {
      throw new Error(
        `Packed framework owner ${name} records a different native artifact authority`,
      );
    }
  }
  return descriptor;
}

// Match nativeCoreDependencies: only installed edges reach an exact Core peer
// owner; an optional peer owner the importer does not declare is not installed.
/**
 * @param {string[]} names
 * @param {Map<string, Manifest>} manifests
 * @param {Descriptor} native
 */
function importerReachesNativeCore(names, manifests, native) {
  const pin = native.packages[nativeCore];
  if (pin === undefined) throw new Error('Missing native Core descriptor');
  const seen = new Set();
  const queue = [...names];
  let reached = false;
  for (const name of queue) {
    if (seen.has(name)) continue;
    seen.add(name);
    const owner = manifests.get(name);
    if (owner === undefined) continue;
    const peer = owner.peerDependencies?.[nativeCore];
    if (peer !== undefined) {
      if (peer !== pin.version && peer !== pin.request) {
        throw new Error(
          `Packed framework peer ${name} -> ${nativeCore} differs from the native descriptor`,
        );
      }
      reached = true;
    }
    queue.push(
      ...Object.keys({
        ...owner.dependencies,
        ...owner.optionalDependencies,
      }).filter(dependency => manifests.has(dependency)),
    );
  }
  return reached;
}

/** Select the exact supplied bundle through the consumer's native pnpm catalog. */
/**
 * @param {string} workspace
 * @param {Bundle} release
 * @param {ProducerPolicy} policy
 */
export function prepareTractorCohortInstallation(
  workspace,
  release,
  {
    pnpmOverrides = {},
    pnpmPackageExtensions = {},
    trustPolicy,
    trustPolicyIgnoreAfter,
    trustPolicyExclude,
    producerEffectDependencies,
    producerReactDependencies,
  } = {},
) {
  const reactDependencies = assertTractorReactDependencies(
    producerReactDependencies,
  );
  const cohort = expectedReleaseCohort(release);
  const version = release.release.version;
  const create = release.createPackage;
  if (create === undefined)
    throw new Error('Release create package is required');
  const packed = inspectNpmTarball(
    readVerifiedPackageArtifactBytes(create, create.artifactPath),
  );
  const cohortBytes = packed.fileContents.get('release-cohort.json');
  if (cohortBytes == null) {
    throw new Error(
      'Release create package is missing its producer-owned release-cohort.json',
    );
  }
  let installedCohort;
  try {
    installedCohort = JSON.parse(cohortBytes.toString('utf8'));
  } catch {
    throw new Error(
      'Release create package has an invalid release-cohort.json',
    );
  }
  if (
    !isDeepStrictEqual(installedCohort.aliases, cohort.aliases) ||
    installedCohort.release?.version !== version ||
    (Boolean(release.cohortProjection?.value) &&
      !isDeepStrictEqual(installedCohort, release.cohortProjection?.value))
  ) {
    throw new Error(
      'Installed producer release cohort disagrees with the authenticated bundle',
    );
  }
  const verifiedSidecars = (release.sidecars?.packages ?? [])
    .map(({ name, version }) => ({ name, version }))
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
  if (!isDeepStrictEqual(installedCohort.sidecars, verifiedSidecars)) {
    throw new Error(
      'Installed producer sidecars disagree with the authenticated bundle',
    );
  }
  const sidecars = new Map(
    verifiedSidecars.map(item => [item.name, item.version]),
  );
  /** @type {string[]} */
  const compilerSelectors = compilerBootstrapSelectors(packed.packageJson);
  const supportArtifacts = readSupportDescriptor(
    packed.packageJson['ultramodern'],
  );
  /** @type {Record<string, string | undefined>} */
  const nativeDependencies = {
    ...admitTractorEffectDependencies(
      producerEffectDependencies,
      compilerSelectors,
    ),
    ...admitMetadataDependencies(packed.packageJson),
    // Adopt the same compiler identities that the authenticated bootstrap
    // approves so tsrs/sync matches the official executable.
    ...Object.fromEntries(
      compilerSelectors.map(selector => {
        const separator = selector.lastIndexOf('@');
        return [selector.slice(0, separator), selector.slice(separator + 1)];
      }),
    ),
    ...reactDependencies,
  };
  /** @type {Record<string, Pin>} */
  const admittedArtifacts = {};
  for (const [name, artifact] of Object.entries(supportArtifacts.packages)) {
    const version = nativeRegistryVersion(name);
    if (version === undefined) admittedArtifacts[name] = artifact;
    nativeDependencies[name] = version ?? artifact.request;
  }
  const toolingManifests = readPackedToolingManifests(
    release,
    packed.packageJson,
  );
  const nativeArtifacts = admitTractorNativeArtifacts(
    packed.packageJson,
    toolingManifests,
  );
  if (nativeArtifacts !== undefined) {
    if (nativeArtifacts.packages[nativeCore] === undefined)
      throw new Error('Missing native Core descriptor');
    admittedArtifacts[nativeCore] = nativeArtifacts.packages[nativeCore];
    nativeDependencies[nativeCore] = admittedArtifacts[nativeCore].request;
  }
  const nativePackages = Object.keys(nativeDependencies);
  if (trustPolicy !== 'no-downgrade' || trustPolicyIgnoreAfter !== 1440) {
    throw new Error(
      'Producer pnpm trust policy must retain no-downgrade and its 24-hour window',
    );
  }
  const producerTrustExclusions = validateExactExclusions(
    trustPolicyExclude,
    'Producer pnpm trustPolicyExclude',
  );
  if (
    !isDeepStrictEqual(
      producerTrustExclusions,
      reviewedCompilerTrustExclusions(compilerSelectors),
    )
  ) {
    throw new Error(
      'Producer pnpm trustPolicyExclude must select exactly the reviewed packed producer compiler exceptions',
    );
  }
  const compiler = prepareTractorCompilerConfig(workspace);

  const workspaceFile = path.join(workspace, 'pnpm-workspace.yaml');
  const policy = load(fs.readFileSync(workspaceFile, 'utf8'));
  const trustOwnershipFile = path.join(
    workspace,
    'ultramodern.compiler-trust.json',
  );
  const trustExclusions = prepareTractorTrustExclusions(
    policy,
    trustOwnershipFile,
    producerTrustExclusions,
  );
  const catalog = policy?.catalogs?.ultramodern;
  if (
    catalog == null ||
    typeof catalog !== 'object' ||
    Array.isArray(catalog)
  ) {
    throw new Error('Tractor requires a native catalogs.ultramodern entry');
  }
  const requested = new Set();
  const consumerManifests = collectPackageJsonFiles(workspace).map(file => ({
    file,
    manifest: JSON.parse(fs.readFileSync(file, 'utf8')),
  }));
  let dependencyCount = 0;
  for (const { file, manifest } of consumerManifests) {
    if (
      nativeArtifacts === undefined &&
      manifest.ultramodern?.nativeArtifacts !== undefined
    )
      throw new Error(
        `Tractor ${path.relative(workspace, file) || 'package.json'} records a native artifact descriptor the packed producer does not admit`,
      );
    for (const block of dependencyBlocks) {
      for (const [name, specifier] of Object.entries(manifest[block] ?? {})) {
        if (
          Object.hasOwn(admittedArtifacts, name) &&
          block === 'optionalDependencies'
        ) {
          throw new Error(
            `Tractor support artifact ${name} must not be an optional dependency`,
          );
        }
        if (
          nativeArtifacts === undefined &&
          name === nativeCore &&
          typeof specifier === 'string' &&
          specifier.startsWith(nativeReleasePrefix)
        ) {
          throw new Error(
            `Tractor ${nativeCore} archive in ${path.relative(workspace, file)} requires the packed producer native descriptor`,
          );
        }
        if (!name.startsWith('@modern-js/')) continue;
        if (Boolean(cohort.aliases[name]) === false) {
          throw new Error(
            `Tractor dependency ${name} is absent from the release cohort`,
          );
        }
        if (specifier !== 'catalog:ultramodern') {
          throw new Error(
            `Tractor dependency ${name} in ${path.relative(workspace, file)} must use catalog:ultramodern`,
          );
        }
        requested.add(name);
        dependencyCount += 1;
      }
    }
  }
  if (dependencyCount === 0) {
    throw new Error('Tractor has no framework dependencies to install');
  }
  for (const name of Object.keys(catalog)) {
    if (Boolean(cohort.aliases[name]) === false) {
      throw new Error(
        `Tractor catalog entry ${name} is absent from the release cohort`,
      );
    }
  }
  for (const name of requested) {
    if (!Object.hasOwn(catalog, name)) {
      throw new Error(
        `Tractor catalog is missing requested framework dependency ${name}`,
      );
    }
  }
  for (const [name, target] of Object.entries(cohort.aliases)) {
    catalog[name] = `npm:${target}@${version}`;
  }
  // Consumers select sidecars directly (`npm:@bleedingdev/mf-modern-js-v3@…`
  // in manifests, the default and named catalogs, and overrides). The bundle ships its own sidecar
  // versions, so adopting it moves those selections too.
  for (const selections of [
    policy.catalog,
    ...Object.values(policy.catalogs),
    policy.overrides,
  ]) {
    delete selections?.['@typescript/native'];
    selectBundleSidecars(selections, sidecars);
    if (selections != null)
      for (const name of nativePackages) {
        if (Object.hasOwn(selections, name))
          selections[name] = nativeDependencies[name];
      }
  }
  const manifestUpdates = consumerManifests.flatMap(({ file, manifest }) => {
    let changed = false;
    let ownsSupport = false;
    let ownsNative = false;
    if (
      path.dirname(file) !== workspace &&
      ['ts', 'js', 'mjs'].some(extension =>
        fs.existsSync(
          path.join(path.dirname(file), `modern.config.${extension}`),
        ),
      )
    ) {
      const dependency = '@modern-js/backend-federation-contracts';
      if (Boolean(cohort.aliases[dependency]) === false)
        throw new Error(
          'Tractor native build identity dependency is absent from the exact release cohort',
        );
      manifest.dependencies ??= {};
      changed = manifest.dependencies[dependency] !== 'catalog:ultramodern';
      manifest.dependencies[dependency] = 'catalog:ultramodern';
    }
    for (const block of dependencyBlocks) {
      if (Object.hasOwn(manifest[block] ?? {}, '@typescript/native')) {
        manifest[block].typescript ??= nativeDependencies['typescript'];
        delete manifest[block]['@typescript/native'];
        changed = true;
      }
      changed = selectBundleSidecars(manifest[block], sidecars) || changed;
      for (const name of nativePackages) {
        if (
          Object.hasOwn(manifest[block] ?? {}, name) &&
          Object.hasOwn(admittedArtifacts, name)
        ) {
          const pin = admittedArtifacts[name];
          if (pin === undefined)
            throw new Error(`Missing admitted artifact ${name}`);
          const selected =
            block === 'peerDependencies' ? pin.version : pin.request;
          changed ||= manifest[block][name] !== selected;
          manifest[block][name] = selected;
          if (name === nativeCore) ownsNative ||= block !== 'peerDependencies';
          else ownsSupport = true;
        } else if (
          Object.hasOwn(manifest[block] ?? {}, name) &&
          manifest[block][name].startsWith('catalog:') === false
        ) {
          changed ||= manifest[block][name] !== nativeDependencies[name];
          manifest[block][name] = nativeDependencies[name];
        }
      }
    }
    for (const [name, request] of Object.entries(
      importerToolingSupport(manifest, toolingManifests, supportArtifacts),
    )) {
      // Application runtime ownership takes precedence over a tooling host.
      // The root has no renderer/runtime ownership in the generator contract.
      if (
        path.dirname(file) === workspace ||
        manifest.dependencies?.[name] !== request
      ) {
        manifest.devDependencies ??= {};
        changed ||=
          manifest.devDependencies[name] !== request ||
          Object.hasOwn(manifest.dependencies ?? {}, name);
        manifest.devDependencies[name] = request;
        if (manifest.dependencies != null) delete manifest.dependencies[name];
      }
      if (Object.hasOwn(manifest.peerDependencies ?? {}, name)) {
        delete manifest.peerDependencies[name];
        changed = true;
      }
      ownsSupport ||= Object.hasOwn(admittedArtifacts, name);
    }
    if (
      nativeArtifacts !== undefined &&
      importerReachesNativeCore(
        Object.keys({
          ...manifest.dependencies,
          ...manifest.devDependencies,
          ...manifest.optionalDependencies,
        }),
        toolingManifests,
        nativeArtifacts,
      )
    ) {
      // The application runtime owns Core when a runtime dependency installs
      // its peer owner; the root has no renderer/runtime ownership.
      const block =
        path.dirname(file) !== workspace &&
        importerReachesNativeCore(
          Object.keys(manifest.dependencies ?? {}),
          toolingManifests,
          nativeArtifacts,
        )
          ? 'dependencies'
          : 'devDependencies';
      const other =
        block === 'dependencies' ? 'devDependencies' : 'dependencies';
      const request = nativeArtifacts.packages[nativeCore]?.request;
      if (request === undefined) throw new Error('Missing native Core request');
      manifest[block] ??= {};
      changed ||= manifest[block][nativeCore] !== request;
      manifest[block][nativeCore] = request;
      if (
        manifest[other] != null &&
        Object.hasOwn(manifest[other], nativeCore)
      ) {
        delete manifest[other][nativeCore];
        changed = true;
      }
      ownsNative = true;
    }
    if (ownsSupport) {
      manifest.ultramodern = {
        ...manifest.ultramodern,
        supportArtifacts,
      };
      changed = true;
    }
    // A native descriptor is recorded exactly where its Core is hosted.
    if (ownsNative) {
      changed ||= !isDeepStrictEqual(
        manifest.ultramodern?.nativeArtifacts,
        nativeArtifacts,
      );
      manifest.ultramodern = { ...manifest.ultramodern, nativeArtifacts };
    } else if (manifest.ultramodern?.nativeArtifacts !== undefined) {
      const { nativeArtifacts: _stale, ...ultramodern } = manifest.ultramodern;
      if (Object.keys(ultramodern).length > 0)
        manifest.ultramodern = ultramodern;
      else delete manifest.ultramodern;
      changed = true;
    }
    return changed ? [[file, manifest]] : [];
  });
  const compilerHostSelector = `@rslib/core@${RSLIB_CORE_VERSION}`;
  const compilerHost = supportArtifacts.packages['rsbuild-plugin-dts'];
  if (compilerHost === undefined) throw new Error('Missing compiler host peer');
  const compilerHostExtension = {
    peerDependencies: {
      'rsbuild-plugin-dts': compilerHost.version,
    },
  };
  if (
    pnpmPackageExtensions === null ||
    typeof pnpmPackageExtensions !== 'object' ||
    Array.isArray(pnpmPackageExtensions) ||
    Object.entries(pnpmPackageExtensions).some(
      ([selector, extension]) =>
        selector !== compilerHostSelector ||
        !isDeepStrictEqual(extension, compilerHostExtension),
    )
  ) {
    throw new Error(
      'Producer support package extensions must match the shipped Rslib host and its exact required host peer',
    );
  }
  const supportOverrideSelector = new RegExp(
    `(?:^|>)\\s*(?:${[...Object.keys(supportArtifacts.packages), nativeCore, 'typescript', '@typescript/native'].map(RegExp.escape).join('|')})(?:@(?:[^>]|>(?=\\s*(?:=|\\d|v\\d)))*)?\\s*$`,
    'u',
  );
  for (const [selector, specifier] of Object.entries(pnpmOverrides)) {
    if (typeof specifier !== 'string') {
      throw new Error(
        'Producer pnpm overrides must be native string selections',
      );
    }
    if (supportOverrideSelector.test(selector)) {
      throw new Error(
        `Producer support override ${selector} conflicts with the descriptor-backed host policy`,
      );
    }
    if (!specifier.startsWith('npm:@bleedingdev/')) continue;
    const separator = specifier.lastIndexOf('@');
    const name = specifier.slice('npm:'.length, separator);
    if (sidecars.get(name) !== specifier.slice(separator + 1)) {
      throw new Error(
        `Producer pnpm override ${specifier} differs from the exact sidecar bundle`,
      );
    }
  }
  const managedPackages = [
    ...nativePackages,
    '@typescript/native',
    ...Object.keys(pnpmOverrides).map(selector => {
      const versionSeparator = selector.indexOf('@', 1);
      return versionSeparator === -1
        ? selector
        : selector.slice(0, versionSeparator);
    }),
  ];
  const managedSelector =
    managedPackages.length > 0
      ? new RegExp(
          `(?:^|>)\\s*(?:${managedPackages.map(RegExp.escape).join('|')})(?:@(?:[^>]|>(?=\\s*(?:=|\\d|v\\d)))*)?\\s*$`,
          'u',
        )
      : undefined;
  policy.overrides = {
    ...Object.fromEntries(
      Object.entries(policy.overrides ?? {}).filter(
        ([selector]) => managedSelector?.test(selector) !== true,
      ),
    ),
    ...pnpmOverrides,
  };
  policy.packageExtensions = {
    ...Object.fromEntries(
      Object.entries(policy.packageExtensions ?? {}).filter(
        ([selector, extension]) => {
          if (selector === compilerHostSelector) return false;
          if (
            [...dependencyBlocks, 'peerDependenciesMeta'].some(block =>
              Object.keys(extension[block] ?? {}).some(name =>
                Object.hasOwn(supportArtifacts.packages, name),
              ),
            )
          )
            throw new Error(
              `Tractor package extension ${selector} conflicts with the producer compiler host`,
            );
          return true;
        },
      ),
    ),
    ...pnpmPackageExtensions,
  };
  policy.minimumReleaseAge = 0;
  delete policy.minimumReleaseAgeStrict;
  delete policy.minimumReleaseAgeIgnoreMissingTime;
  delete policy.minimumReleaseAgeExclude;
  policy.trustPolicy = trustPolicy;
  policy.trustPolicyIgnoreAfter = trustPolicyIgnoreAfter;
  policy.trustPolicyExclude = trustExclusions;
  delete policy.ultramodernManagedCompilerTrustExclusions;
  const toolchain = prepareTractorToolchain(workspace, release.tools);
  fs.writeFileSync(workspaceFile, dump(policy, { lineWidth: 0 }));
  fs.writeFileSync(
    trustOwnershipFile,
    `${JSON.stringify(producerTrustExclusions, null, 2)}\n`,
  );
  fs.writeFileSync(toolchain.miseFile, toolchain.mise);
  fs.writeFileSync(
    compiler.file,
    `${JSON.stringify(compiler.config, null, 2)}\n`,
  );
  fs.writeFileSync(
    toolchain.manifestFile,
    `${JSON.stringify(toolchain.manifest, null, 2)}\n`,
  );
  for (const [file, manifest] of manifestUpdates) {
    if (file === toolchain.manifestFile) {
      manifest.packageManager = toolchain.manifest.packageManager;
    }
    fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return { catalogCount: Object.keys(cohort.aliases).length, dependencyCount };
}

// The ownership record declares which existing compiler approvals this tool may
// replace; it never authorizes new approvals. Those still come exclusively from
// the authenticated producer. Unmarked tsrs approvals could belong to the app,
// so require an explicit ownership decision rather than deleting or retaining
// potentially stale compiler trust. All unrelated application entries survive.
/**
 * @param {{trustPolicyExclude?: unknown}} policy
 * @param {string} trustOwnershipFile
 * @param {readonly string[]} producerTrustExclusions
 */
function prepareTractorTrustExclusions(
  policy,
  trustOwnershipFile,
  producerTrustExclusions,
) {
  const existing = policy?.trustPolicyExclude;
  /** @type {string[]} */
  const exclusions = validateExactExclusions(
    existing === undefined
      ? []
      : Array.isArray(existing)
        ? existing.toSorted()
        : existing,
    'Tractor pnpm trustPolicyExclude',
  );
  let ownership = [];
  try {
    ownership = JSON.parse(fs.readFileSync(trustOwnershipFile, 'utf8'));
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      error.code !== 'ENOENT'
    ) {
      throw new Error('Tractor compiler trust ownership must be valid JSON', {
        cause: error,
      });
    }
  }
  /** @type {string[]} */
  const managed = validateExactExclusions(
    ownership,
    'Tractor compiler trust ownership',
  );
  if (
    managed.some(
      selector =>
        !selector.startsWith('tsrs@') || !exclusions.includes(selector),
    )
  ) {
    throw new Error(
      'Tractor compiler trust ownership must name only existing exact tsrs approvals',
    );
  }
  const appExclusions = exclusions.filter(
    selector => !managed.includes(selector),
  );
  if (appExclusions.some(selector => selector.startsWith('tsrs@'))) {
    throw new Error(
      'Tractor compiler trust ownership is ambiguous: explicitly record framework-owned tsrs approvals in ultramodern.compiler-trust.json before adopting a cohort',
    );
  }
  return [...appExclusions, ...producerTrustExclusions].sort();
}

// Inherit the producer's compiler policy instead of retaining a copied Effect
// diagnostics table that becomes stale when the native compiler changes.
/**
 * @param {string} workspace
 */
function prepareTractorCompilerConfig(workspace) {
  const file = path.join(workspace, 'tsconfig.base.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (config == null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Tractor requires a native compiler configuration object');
  }
  const options = config.compilerOptions;
  if (
    options !== undefined &&
    (options === null || typeof options !== 'object' || Array.isArray(options))
  ) {
    throw new Error('Tractor requires a native compiler options object');
  }
  if (options?.plugins !== undefined) {
    if (
      !Array.isArray(options.plugins) ||
      options.plugins.some(
        /** @param {{name?: unknown}} plugin */ plugin =>
          plugin?.name !== '@effect/language-service',
      ) === true
    ) {
      throw new Error(
        'Tractor compiler plugins must contain only its copied Effect policy before adopting the native preset',
      );
    }
    delete options.plugins;
  }
  const preset = '@modern-js/ultramodern-create/tsconfig';
  const inherited =
    config.extends === undefined
      ? []
      : typeof config.extends === 'string'
        ? [config.extends]
        : config.extends;
  if (
    !Array.isArray(inherited) ||
    inherited.some(
      value => typeof value !== 'string' || value.trim().length === 0,
    )
  ) {
    throw new Error('Tractor compiler extends must select native config paths');
  }
  const parents = [...inherited.filter(value => value !== preset), preset];
  config.extends = parents.length === 1 ? preset : parents;
  return { file, config };
}

// Adopt the release's exact tools alongside its dependency catalog, so the
// committed consumer snapshot and its future mise-driven CI use the same tools.
/**
 * @param {string} workspace
 * @param {{node: string, pnpm: string}} tools
 */
function prepareTractorToolchain(workspace, tools) {
  const node =
    typeof tools?.node === 'string' ? tools.node.replace(/^v/u, '') : undefined;
  const pnpm = tools?.pnpm;
  for (const [name, version] of Object.entries({ node, pnpm })) {
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version)) {
      throw new Error(`Tractor requires an exact release ${name} version`);
    }
  }
  const miseFile = path.join(workspace, '.mise.toml');
  const mise = fs.readFileSync(miseFile, 'utf8');
  // Tractor's native toolchain file contains just these two pinned tools.
  // Reject an unfamiliar shape rather than silently deleting custom settings.
  if (
    !/^\[tools\]\r?\nnode = "[^"\r\n]+"\r?\npnpm = "[^"\r\n]+"\r?\n?$/u.test(
      mise,
    )
  ) {
    throw new Error('Tractor requires its native two-tool .mise.toml');
  }
  const manifestFile = path.join(workspace, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.packageManager = `pnpm@${pnpm}`;
  return {
    manifestFile,
    manifest,
    miseFile,
    mise: `[tools]\nnode = "${node}"\npnpm = "${pnpm}"\n`,
  };
}

/** Point every `npm:<sidecar>@<version>` selection at the bundle's version. */
/**
 * @param {Selections | undefined} selections
 * @param {Map<string, string>} sidecars
 */
function selectBundleSidecars(selections, sidecars) {
  let changed = false;
  if (selections == null) return false;
  for (const [name, specifier] of Object.entries(selections ?? {})) {
    if (typeof specifier !== 'string' || !specifier.startsWith('npm:')) {
      continue;
    }
    const separator = specifier.lastIndexOf('@');
    const sidecar = specifier.slice('npm:'.length, separator);
    const version = sidecars.get(sidecar);
    if (separator <= 'npm:'.length || version === undefined) continue;
    const selected = `npm:${sidecar}@${version}`;
    if (selected !== specifier) {
      selections[name] = selected;
      changed = true;
    }
  }
  return changed;
}

/**
 * @param {unknown} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assert(condition, message) {
  if (Boolean(condition) === false) {
    throw new Error(message);
  }
}

/**
 * @param {string} value
 */
function normalizePath(value) {
  return value.split(path.sep).join('/');
}

/**
 * @param {string} file
 */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * @param {string} workspace
 */
function readNativeCatalog(workspace) {
  const policy = load(
    fs.readFileSync(path.join(workspace, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const catalog = policy?.catalogs?.ultramodern;
  assert(
    catalog && typeof catalog === 'object' && !Array.isArray(catalog),
    'Tractor requires native catalogs.ultramodern',
  );
  return catalog;
}

/**
 * @param {string} workspace
 * @param {string} packageFile
 * @param {string} name
 */
function findInstalledManifest(workspace, packageFile, name) {
  let directory = path.dirname(packageFile);
  const root = path.resolve(workspace);
  while (directory === root || directory.startsWith(`${root}${path.sep}`)) {
    const candidate = path.join(
      directory,
      'node_modules',
      name,
      'package.json',
    );
    if (fs.existsSync(candidate)) return readJson(candidate);
    if (directory === root) break;
    directory = path.dirname(directory);
  }
  throw new Error(
    `${normalizePath(path.relative(workspace, packageFile))} ${name} is not installed`,
  );
}

/**
 * @param {string} workspace
 * @param {Cohort} release
 */
export function assertAuthenticatedTractorCohort(workspace, release) {
  for (const retired of [
    '.modernjs/ultramodern.json',
    '.modernjs/release-cohort.json',
  ]) {
    assert(
      !fs.existsSync(path.join(workspace, retired)),
      `Tractor still carries retired ${retired}`,
    );
  }
  const catalog = readNativeCatalog(workspace);
  const version = release.release?.version;
  const aliases = release.aliases;
  assert(
    typeof version === 'string' && version.length > 0,
    'Exact release version is required',
  );
  assert(
    aliases && typeof aliases === 'object',
    'Exact release aliases are required',
  );
  const cohortPath = path.join(
    workspace,
    'node_modules/@modern-js/ultramodern-create/release-cohort.json',
  );
  assert(
    fs.existsSync(cohortPath),
    'Installed producer release cohort is missing',
  );
  const observed = readJson(cohortPath);
  assert(
    observed.release?.version === version &&
      isDeepStrictEqual(observed.aliases, aliases) &&
      (Boolean(release.cohortProjection?.value) === false ||
        isDeepStrictEqual(observed, release.cohortProjection?.value)),
    'Installed producer release cohort differs from the exact release manifest',
  );
  for (const [name, target] of Object.entries(aliases)) {
    assert(
      catalog[name] === `npm:${target}@${version}`,
      `Tractor native catalog ${name} must select exact release ${version}`,
    );
  }
  return { catalogCount: Object.keys(aliases).length, version };
}

/**
 * @param {string} workspace
 * @param {Cohort} release
 */
export function assertExactModernDependencySpecifiers(workspace, release) {
  const catalog = readNativeCatalog(workspace);
  const version = release.release?.version;
  const aliases = release.aliases;
  assert(
    typeof version === 'string' && version.length > 0,
    'Release version is required for Tractor cohort validation',
  );
  assert(
    aliases && typeof aliases === 'object',
    'Release aliases are required for Tractor cohort validation',
  );
  const observations = [];
  for (const packageFile of collectPackageJsonFiles(workspace)) {
    const manifest = readJson(packageFile);
    for (const blockName of dependencyBlocks) {
      for (const [dependencyName, specifier] of Object.entries(
        manifest[blockName] ?? {},
      )) {
        if (!dependencyName.startsWith('@modern-js/')) continue;
        const targetName = aliases[dependencyName];
        assert(
          typeof targetName === 'string',
          `${normalizePath(path.relative(workspace, packageFile))} ${blockName}.${dependencyName} is absent from the exact release cohort`,
        );
        assert(
          specifier === 'catalog:ultramodern',
          `${normalizePath(path.relative(workspace, packageFile))} ${blockName}.${dependencyName} must use catalog:ultramodern`,
        );
        const expected = `npm:${targetName}@${version}`;
        assert(
          catalog[dependencyName] === expected,
          `${dependencyName} catalog request must be ${expected}`,
        );
        const installed = findInstalledManifest(
          workspace,
          packageFile,
          dependencyName,
        );
        assert(
          installed.name === targetName && installed.version === version,
          `${dependencyName} installed identity/version differs from the exact release`,
        );
        observations.push({
          blockName,
          dependencyName,
          packageFile: normalizePath(path.relative(workspace, packageFile)),
          specifier,
          targetName,
        });
      }
    }
  }
  assert(
    observations.length > 0,
    'Tractor workspace contains no Modern.js dependencies to bind to the release cohort',
  );
  return observations;
}
