import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SHELL_RELEASE_ENVELOPE_KIND } from '../../../packages/solutions/app-tools-extensions/src/release-envelope/contract.mjs';
import {
  assertReleaseEnvelopeRendererBinding,
  assertRendererReleaseArtifactBinding,
  releaseEnvelopePayload,
  staticDocumentPath,
} from '../../ultramodern-publish/lib/renderer-release-binding.mjs';

import { isBrowserConsumer, isBrowserProducer } from './contract.mjs';
import { isolationAppIds } from './failure-isolation.mjs';
import {
  verifyBrowserPublication,
  verifyStagedDocuments,
} from './staged-documents.mjs';

const PROMOTABLE_SOURCE_REVISION_PATTERN = /^(?:[a-f\d]{40}|[a-f\d]{64})$/u;
const dependencyBlocks = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const workerRuntimeManifestProbe = [
  "import { pathToFileURL } from 'node:url';",
  'const url = pathToFileURL(process.argv[1]);',
  "url.searchParams.set('runtimeEvidence', Date.now().toString());",
  'const entry = await import(url.href);',
  'process.stdout.write(JSON.stringify(entry.modernWorkerManifest));',
].join('\n');

/**
 * @typedef {Record<string, unknown>} Fields
 * @typedef {{id:string,method?:string,route:string,body?:unknown,expect?:unknown}} Check
 * @typedef {import('./staged-documents.mjs').StaticDocuments} StaticDocuments
 * @typedef {{mode:StaticDocuments['mode'],documents:import('./staged-documents.mjs').DocumentEvidence[]}} StaticDelivery
 * @typedef {import('./contract.mjs').BrowserApp & {staticDelivery?:StaticDelivery, surfaceProfile?:string, api?:{protocol?:string,prefix?:string,bff?:{prefix?:string}},deploy?:{cloudflare?:{distributedSsrProofRoutes?:string[],routes?:{rpc?:string,mfManifest?:string,ssr?:string},jsonSmokeChecks?:Check[]}}}} ApiApp
 * @typedef {ApiApp & {path:string,kind?:string,domain?:string,deliveryUnit?:unknown,marker?:{build?:string,appId?:string}}} App
 * @typedef {{apps:(ApiApp & {kind:string,path?:string,deliveryUnit?:unknown})[]}} Contract
 * @typedef {{projectDir:string,platform?:string|undefined,contract:unknown}} Binding
 * @typedef {{type:string,status:string}} Assertion
 * @typedef {{appId:string,assertions:unknown[]}} Result
 * @typedef {{artifactMode?:string|undefined,platform?:string|undefined}} Mode
 * @typedef {{root:string}} Root
 * @typedef {{envelope:{identity:Fields,envelopeDigest:string,artifacts:{logicalPath:string,kind:string,byteLength?:number,sha256?:string}[],surfaces:{uiClient:string[],apiBackend:string[],ssr:string[],staticDocuments?: StaticDocuments}}}} WorkerLocation
 */

/** @param {unknown} value @param {string} label @returns {Fields[]} */
function records(value, label) {
  if (!Array.isArray(value) || !value.every(isRecord))
    throw new Error(`${label} must be an array of objects`);
  return value;
}

/** @param {unknown} value @returns {string} */
function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * @param {string|Uint8Array} bytes
 */
function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * @param {unknown} value
 * @returns {value is Fields}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string[]} expected
 * @param {string} label
 */
function assertExactKeys(value, expected, label) {
  if (!isRecord(value)) {
    throw new Error(`${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(sortedExpected)) {
    throw new Error(`${label} has invalid fields`);
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function assertNonEmptyString(value, label) {
  if (
    typeof value !== 'string' ||
    value.trim() !== value ||
    value.length === 0
  ) {
    throw new Error(`${label} must be a non-empty trimmed string`);
  }
  return value;
}

/**
 * @param {App} app
 */
function configuredDeliveryUnit(app) {
  if (!isRecord(app.deliveryUnit)) {
    throw new Error(`${app.id} strict release binding requires deliveryUnit`);
  }
  return {
    buildMarker: assertNonEmptyString(
      app.deliveryUnit['buildMarker'],
      `${app.id} deliveryUnit.buildMarker`,
    ),
    unitId: assertNonEmptyString(
      app.deliveryUnit['unitId'],
      `${app.id} deliveryUnit.unitId`,
    ),
    version: assertNonEmptyString(
      app.deliveryUnit['version'],
      `${app.id} deliveryUnit.version`,
    ),
  };
}

/**
 * @param {string} projectDir
 */
function promotableProjectRevision(projectDir) {
  let revision;
  let status;
  try {
    revision = execFileSync('git', ['-C', projectDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    status = execFileSync(
      'git',
      ['-C', projectDir, 'status', '--porcelain=v1', '--untracked-files=all'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
  } catch {
    throw new Error(
      'Strict release binding requires a clean Git application snapshot',
    );
  }
  if (!PROMOTABLE_SOURCE_REVISION_PATTERN.test(revision) || status.length > 0) {
    throw new Error(
      'Strict release binding requires a clean promotable Git application snapshot',
    );
  }
  return revision;
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function assertLogicalPath(value, label) {
  const logicalPath = assertNonEmptyString(value, label);
  if (
    logicalPath.includes('\\') ||
    path.posix.isAbsolute(logicalPath) ||
    path.posix.normalize(logicalPath) !== logicalPath ||
    logicalPath.split('/').some(segment => segment === '.' || segment === '..')
  ) {
    throw new Error(`${label} must be a normalized relative POSIX path`);
  }
  return logicalPath;
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function assertSortedUniquePaths(value, label, allowEmpty = false) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(`${label} must be a non-empty array`);
  }
  const paths = value.map((item, index) =>
    assertLogicalPath(item, `${label}[${index}]`),
  );
  const sorted = [...paths].sort((left, right) => left.localeCompare(right));
  if (
    new Set(paths).size !== paths.length ||
    paths.some((item, index) => item !== sorted[index])
  ) {
    throw new Error(`${label} must contain sorted unique paths`);
  }
  return paths;
}

/**
 * @param {string} root
 * @param {string} candidate
 */
function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

/**
 * @param {string} specifier
 */
function exactVersion(specifier) {
  const alias = /^npm:(?:@[^/]+\/[^@]+|[^@]+)@(?<version>.+)$/u.exec(specifier);
  return alias?.groups?.['version'] ?? specifier;
}

/**
 * @param {string} projectDir
 * @param {App} app
 */
function readModuleFederationCohort(projectDir, app) {
  const packageJson = readAppPackageJson(projectDir, app);
  /** @type {Map<string,string>} */
  const versions = new Map();
  for (const blockName of dependencyBlocks) {
    for (const [packageName, specifier] of Object.entries(
      packageJson[blockName] ?? {},
    )) {
      if (packageName === '@module-federation/runtime') {
        versions.set(
          packageName,
          exactVersion(assertNonEmptyString(specifier, packageName)),
        );
      }
    }
  }
  const cohort = [...versions]
    .map(([packageName, version]) => ({ packageName, version }))
    .sort((left, right) => left.packageName.localeCompare(right.packageName));
  if (cohort.length !== 1) {
    throw new Error(
      `${app.id} must declare one exact @module-federation/runtime version`,
    );
  }
  return cohort;
}

/**
 * @param {string} projectDir
 * @param {App} app
 */
function readAppPackageJson(projectDir, app) {
  return JSON.parse(
    fs.readFileSync(path.join(projectDir, app.path, 'package.json'), 'utf8'),
  );
}

/**
 * @param {string} projectDir
 * @param {App} app
 */
function readModuleFederationManifestProducer(projectDir, app) {
  const appRequire = createRequire(
    path.join(projectDir, app.path, 'package.json'),
  );
  const pluginRequire = createRequire(
    appRequire.resolve('@module-federation/modern-js-v3'),
  );
  // The native Rspack entrypoint stamps its plugin version, independently of
  // the runtime fork's publication version.
  const enhancedRequire = createRequire(
    pluginRequire.resolve('@module-federation/enhanced/rspack'),
  );
  let directory = path.dirname(
    enhancedRequire.resolve('@module-federation/rspack/plugin'),
  );
  while (true) {
    const filename = path.join(directory, 'package.json');
    if (fs.existsSync(filename)) {
      const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (typeof manifest.name === 'string') {
        if (
          typeof manifest.version !== 'string' ||
          !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(
            manifest.version,
          )
        ) {
          throw new Error(
            `${app.id} installed Module Federation producer version is invalid`,
          );
        }
        const recipes = JSON.parse(
          fs.readFileSync(
            new URL('../../ultramodern-supply/sidecars.json', import.meta.url),
            'utf8',
          ),
        );
        const producers = records(recipes, 'sidecar recipes').filter(
          recipe => recipe['id'] === 'mf-rspack',
        );
        const fork = producers[0]?.['fork'];
        const upstream = producers[0]?.['upstream'];
        if (
          producers.length !== 1 ||
          !isRecord(fork) ||
          !isRecord(upstream) ||
          typeof upstream['version'] !== 'string' ||
          upstream['name'] !== '@module-federation/rspack' ||
          !(
            (manifest.name === fork['name'] &&
              manifest.version === fork['version']) ||
            (manifest.name === upstream['name'] &&
              manifest.version === upstream['version'])
          )
        ) {
          throw new Error(
            `${app.id} installed Module Federation producer differs from its exact sidecar recipe`,
          );
        }
        return {
          packageName: upstream['name'],
          version: upstream['version'],
        };
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error(
        `${app.id} installed Module Federation producer package is missing`,
      );
    }
    directory = parent;
  }
}

/**
 * @param {string} root
 * @param {string} logicalPath
 * @param {string} label
 */
function readRegularJson(root, logicalPath, label) {
  const segments = assertLogicalPath(logicalPath, label).split('/');
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
    throw new Error(`${label} must use an ordinary artifact root`);
  let filename = fs.realpathSync(root);
  for (const [index, segment] of segments.entries()) {
    filename = path.join(filename, segment);
    const stat = fs.lstatSync(filename);
    if (
      stat.isSymbolicLink() ||
      (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory())
    )
      throw new Error(`${label} must use an ordinary file and directory path`);
  }
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}

/**
 * @param {string} projectDir
 * @param {App} app
 * @param {string} sourceRevision
 * @param {string|undefined} platform
 */
function finalizedBuildArtifact(projectDir, app, sourceRevision, platform) {
  const appRoot = path.join(projectDir, app.path);
  const appRequire = createRequire(path.join(appRoot, 'package.json'));
  const sdkEntry = appRequire.resolve('@modern-js/ultramodern-app-tools');
  const sdk = appRequire(sdkEntry);
  const ownerRequire = createRequire(sdkEntry);
  const contracts = ownerRequire('@modern-js/backend-federation-contracts');
  const source = readRegularJson(
    appRoot,
    contracts.ULTRAMODERN_BUILD_ARTIFACT_PATH,
    `${app.id} original build artifact`,
  );
  contracts.assertUltramodernBuildArtifact(source);
  const deliveryUnit = configuredDeliveryUnit(app);
  const packageJson = readAppPackageJson(projectDir, app);
  if (
    source.deliveryUnit.appId !== app.id ||
    source.deliveryUnit.packageName !== packageJson.name ||
    source.deliveryUnit.unitId !== deliveryUnit.unitId ||
    source.deliveryUnit.version !== deliveryUnit.version ||
    source.deliveryUnit.version !== packageJson.version ||
    source.deliveryUnit.buildMarker !== deliveryUnit.buildMarker
  )
    throw new Error(
      `${app.id} original build artifact conflicts with its configured delivery unit`,
    );
  if (!PROMOTABLE_SOURCE_REVISION_PATTERN.test(sourceRevision))
    throw new Error(
      `${app.id} finalized build requires a promotable source revision`,
    );
  if (source.surfaces.ui === undefined) {
    if (app.kind === 'shell')
      throw new Error(
        `${app.id} finalized shell requires its declared UI artifact`,
      );
    const { createUltramodernReleaseBuildMarker } = ownerRequire(
      '@modern-js/app-tools-extensions/release-identity',
    );
    return contracts.stampUltramodernBuildArtifactIdentity(source, {
      buildMarker: createUltramodernReleaseBuildMarker({
        generationBuildMarker: deliveryUnit.buildMarker,
        sourceRevision,
        unitId: deliveryUnit.unitId,
      }),
      sourceRevision,
    });
  }
  if (sdk.RENDERER_BUILD_MANIFEST_FILE !== 'renderer-build.json')
    throw new Error(
      `${app.id} selected SDK has no canonical renderer build manifest`,
    );
  const renderer = source.surfaces.ui.rendererIdentity.renderer;
  const outputRoot = path.join(
    appRoot,
    '.output',
    platform === 'workerd' ? 'cloudflare' : 'node',
  );
  // This is the compiler's finalized authority. Envelope verification below
  // independently checks its immutable build carriers and executed artifacts.
  const manifest = sdk.validateRendererBuildManifest(
    readRegularJson(
      outputRoot,
      platform === 'workerd'
        ? `server/${sdk.RENDERER_BUILD_MANIFEST_FILE}`
        : sdk.RENDERER_BUILD_MANIFEST_FILE,
      `${app.id} finalized renderer manifest`,
    ),
    sdk.resolveRendererProfile(renderer),
  );
  if (
    manifest.sourceRevision !== sourceRevision ||
    Object.values(manifest.entries).some(identity => identity.appId !== app.id)
  )
    throw new Error(
      `${app.id} finalized renderer provenance conflicts with its release`,
    );
  const primaryEntryName = source.surfaces.ui.rendererIdentity.entryName;
  const primary = manifest.entries[primaryEntryName];
  if (!isRecord(primary))
    throw new Error(
      `${app.id} finalized renderer has no configured primary entry`,
    );
  const {
    renderer: selected,
    protocolVersion,
    compiler,
    hydration,
    router,
  } = manifest.profile;
  const { stampFinalizedRendererBuildArtifact } = ownerRequire(
    '@modern-js/app-tools-extensions/release-envelope/renderer-output-stamp',
  );
  return stampFinalizedRendererBuildArtifact(
    source,
    {
      buildMarker: manifest.buildId,
      sourceRevision: manifest.sourceRevision,
      ui: {
        rendererIdentity: primary,
        rendererProfile: {
          renderer: selected,
          protocolVersion,
          compiler,
          hydration,
          router,
        },
        routerBindings: manifest.routerBindings,
      },
    },
    {
      appDirectory: appRoot,
      distDirectory: outputRoot,
      entrypoints: Object.keys(manifest.entries).map(entryName => ({
        entryName,
        isMainEntry: entryName === primaryEntryName,
      })),
    },
  );
}

/**
 * @param {Root} location
 * @param {App} app
 * @param {unknown} expected
 * @param {readonly {logicalPath:string}[]} carriers
 */
function assertFinalizedBuildCarriers(location, app, expected, carriers) {
  for (const artifact of carriers) {
    const built = JSON.parse(
      fs.readFileSync(artifactPath(location, artifact.logicalPath), 'utf8'),
    );
    if (canonical(built) !== canonical(expected))
      throw new Error(
        `${app.id} executed build artifact conflicts with its finalized compiler identity`,
      );
  }
}

/**
 * @param {string} projectDir
 * @param {App} app
 * @param {string|undefined} platform
 */
function envelopeLocation(projectDir, app, platform) {
  const appRoot = path.join(projectDir, app.path);
  const expectedTarget = platform === 'workerd' ? 'cloudflare' : 'node';
  const location = { root: path.join(appRoot, '.output', expectedTarget) };
  const envelopePath = path.join(
    location.root,
    'release/microvertical-release-envelope.json',
  );
  if (!fs.existsSync(envelopePath)) {
    throw new Error(
      `${app.id} is missing target-specific ${expectedTarget} release envelope in executed artifact root`,
    );
  }
  const realRoot = fs.realpathSync(location.root);
  const realEnvelopePath = fs.realpathSync(envelopePath);
  if (
    !isInside(realRoot, realEnvelopePath) ||
    !fs.statSync(realEnvelopePath).isFile()
  ) {
    throw new Error(`${app.id} release envelope escapes target root`);
  }
  const envelope = JSON.parse(fs.readFileSync(realEnvelopePath, 'utf8'));
  if (envelope.target !== expectedTarget) {
    throw new Error(
      `${app.id} executed artifact root contains ${String(envelope.target)} release envelope instead of ${expectedTarget}`,
    );
  }
  return {
    ...location,
    envelope,
    envelopePath: realEnvelopePath,
  };
}

/**
 * @param {Root} location
 * @param {string} logicalPath
 */
function artifactPath(location, logicalPath) {
  return path.join(location.root, logicalPath);
}

/**
 * @param {Root} location
 * @param {string} appId
 * @param {unknown} value
 * @param {number} index
 */
function readAndVerifyEnvelopeArtifact(location, appId, value, index) {
  const label = `${appId} artifacts[${index}]`;
  const artifact = value;
  if (!isRecord(artifact)) {
    throw new Error(`${label} must be an object`);
  }
  const kind = assertNonEmptyString(artifact['kind'], `${label}.kind`);
  const expectedKeys =
    kind === 'file'
      ? ['kind', 'logicalPath', 'runtime', 'byteLength', 'sha256']
      : kind === 'symbolic-link'
        ? [
            'kind',
            'logicalPath',
            'runtime',
            'linkTarget',
            'targetKind',
            'targetLogicalPath',
          ]
        : undefined;
  if (expectedKeys === undefined) {
    throw new Error(`${label}.kind must be file or symbolic-link`);
  }
  assertExactKeys(artifact, expectedKeys, label);

  const logicalPath = assertLogicalPath(
    artifact['logicalPath'],
    `${label}.logicalPath`,
  );
  const runtime = assertNonEmptyString(artifact['runtime'], `${label}.runtime`);
  const realRoot = fs.realpathSync(location.root);
  const lexicalPath = path.resolve(realRoot, ...logicalPath.split('/'));
  if (!isInside(realRoot, lexicalPath)) {
    throw new Error(
      `${appId} release artifact escapes target root: ${logicalPath}`,
    );
  }
  let lexicalStat;
  try {
    lexicalStat = fs.lstatSync(lexicalPath);
  } catch {
    throw new Error(`${appId} release artifact is missing: ${logicalPath}`);
  }

  if (kind === 'file') {
    if (lexicalStat.isSymbolicLink() || !lexicalStat.isFile()) {
      throw new Error(
        `${appId} file artifact must be a non-symlink regular file: ${logicalPath}`,
      );
    }
    let ancestor = realRoot;
    for (const segment of logicalPath.split('/').slice(0, -1)) {
      ancestor = path.join(ancestor, segment);
      if (fs.lstatSync(ancestor).isSymbolicLink()) {
        throw new Error(
          `${appId} file artifact has a symbolic-link ancestor: ${logicalPath}`,
        );
      }
    }
    const realArtifact = fs.realpathSync(lexicalPath);
    if (!isInside(realRoot, realArtifact)) {
      throw new Error(
        `${appId} release artifact escapes target root: ${logicalPath}`,
      );
    }
    if (
      typeof artifact['byteLength'] !== 'number' ||
      typeof artifact['sha256'] !== 'string' ||
      !Number.isSafeInteger(artifact['byteLength']) ||
      artifact['byteLength'] < 0 ||
      !/^[a-f\d]{64}$/u.test(artifact['sha256'])
    ) {
      throw new Error(`${appId} artifact metadata is invalid`);
    }
    const bytes = fs.readFileSync(lexicalPath);
    if (
      bytes.byteLength !== artifact['byteLength'] ||
      sha256(bytes) !== artifact['sha256']
    ) {
      throw new Error(
        `${appId} release envelope artifact mismatch for ${logicalPath}`,
      );
    }
    return {
      byteLength: artifact['byteLength'],
      sha256: artifact['sha256'],
      kind,
      logicalPath,
      runtime,
    };
  }

  if (!lexicalStat.isSymbolicLink()) {
    throw new Error(
      `${appId} symbolic-link artifact must remain a symbolic link: ${logicalPath}`,
    );
  }
  if (
    typeof artifact['linkTarget'] !== 'string' ||
    artifact['linkTarget'].length === 0
  ) {
    throw new Error(`${label}.linkTarget must be a non-empty string`);
  }
  if (fs.readlinkSync(lexicalPath) !== artifact['linkTarget']) {
    throw new Error(
      `${appId} symbolic-link artifact linkTarget mismatch for ${logicalPath}`,
    );
  }
  const targetKind =
    artifact['targetKind'] === 'file' || artifact['targetKind'] === 'directory'
      ? artifact['targetKind']
      : undefined;
  if (targetKind === undefined) {
    throw new Error(`${label}.targetKind must be file or directory`);
  }
  const targetLogicalPath = assertLogicalPath(
    artifact['targetLogicalPath'],
    `${label}.targetLogicalPath`,
  );
  let realTarget;
  try {
    realTarget = fs.realpathSync(lexicalPath);
  } catch {
    throw new Error(
      `${appId} symbolic-link artifact cannot be resolved: ${logicalPath}`,
    );
  }
  if (!isInside(realRoot, realTarget)) {
    throw new Error(
      `${appId} symbolic-link artifact escapes target root: ${logicalPath}`,
    );
  }
  const actualTargetLogicalPath = path
    .relative(realRoot, realTarget)
    .split(path.sep)
    .join('/');
  if (actualTargetLogicalPath !== targetLogicalPath) {
    throw new Error(
      `${appId} symbolic-link artifact targetLogicalPath mismatch for ${logicalPath}`,
    );
  }
  if (
    actualTargetLogicalPath === 'release' ||
    actualTargetLogicalPath.startsWith('release/')
  ) {
    throw new Error(
      `${appId} symbolic-link artifact targets private release metadata: ${logicalPath}`,
    );
  }
  const targetStat = fs.statSync(realTarget);
  const actualTargetKind = targetStat.isFile()
    ? 'file'
    : targetStat.isDirectory()
      ? 'directory'
      : undefined;
  if (actualTargetKind !== targetKind) {
    throw new Error(
      `${appId} symbolic-link artifact targetKind mismatch for ${logicalPath}`,
    );
  }
  const realParent = fs.realpathSync(path.dirname(lexicalPath));
  if (!isInside(realRoot, realParent)) {
    throw new Error(
      `${appId} symbolic-link artifact is stored outside target root: ${logicalPath}`,
    );
  }
  if (targetKind === 'directory' && isInside(realTarget, realParent)) {
    throw new Error(
      `${appId} symbolic-link artifact targets an ancestor directory: ${logicalPath}`,
    );
  }
  return {
    kind,
    logicalPath,
    runtime,
    linkTarget: artifact['linkTarget'],
    targetKind,
    targetLogicalPath,
  };
}

/**
 * @param {ReturnType<typeof envelopeLocation>} location
 * @param {string} appId
 */
function verifyEnvelope(location, appId, apiOnly = false) {
  const { envelope } = location;
  const bindingOptions = {
    label: `${appId} release envelope`,
    expectedAppId: appId,
  };
  const renderer = assertReleaseEnvelopeRendererBinding(
    envelope,
    bindingOptions,
  );
  assertExactKeys(
    envelope.identity,
    ['unitId', 'buildMarker', 'sourceRevision', 'releaseVersion'],
    `${appId} release identity`,
  );
  for (const field of [
    'unitId',
    'buildMarker',
    'sourceRevision',
    'releaseVersion',
  ]) {
    assertNonEmptyString(
      envelope.identity[field],
      `${appId} release identity.${field}`,
    );
  }
  if (
    typeof envelope.envelopeDigest !== 'string' ||
    !/^[a-f\d]{64}$/u.test(envelope.envelopeDigest)
  ) {
    throw new Error(`${appId} release envelope digest is invalid`);
  }
  const envelopeDigest = envelope.envelopeDigest;
  const payload = releaseEnvelopePayload(envelope);
  if (sha256(canonical(payload)) !== envelopeDigest) {
    throw new Error(`${appId} release envelope digest mismatch`);
  }
  if (!Array.isArray(envelope.artifacts) || envelope.artifacts.length === 0) {
    throw new Error(`${appId} release envelope has no artifacts`);
  }
  const artifacts = records(envelope.artifacts, 'artifacts').map(
    (artifact, index) =>
      readAndVerifyEnvelopeArtifact(location, appId, artifact, index),
  );
  const artifactLogicalPaths = artifacts.map(artifact => artifact.logicalPath);
  const sortedArtifactPaths = [...artifactLogicalPaths].sort((left, right) =>
    left.localeCompare(right),
  );
  if (
    new Set(artifactLogicalPaths).size !== artifactLogicalPaths.length ||
    artifactLogicalPaths.some(
      (logicalPath, index) => logicalPath !== sortedArtifactPaths[index],
    )
  ) {
    throw new Error(`${appId} release artifacts must be sorted and unique`);
  }

  assertExactKeys(
    envelope.surfaces,
    [
      'uiClient',
      'ssr',
      'apiBackend',
      ...(Object.hasOwn(envelope.surfaces, 'staticDocuments')
        ? ['staticDocuments']
        : []),
      ...(Object.hasOwn(envelope.surfaces, 'backendFederation')
        ? ['backendFederation']
        : []),
    ],
    `${appId} release surfaces`,
  );
  if (Object.hasOwn(envelope.surfaces, 'backendFederation'))
    assertExactKeys(
      envelope.surfaces.backendFederation,
      ['manifest', 'container'],
      `${appId} backend federation surfaces`,
    );
  const surfaces = {
    uiClient: assertSortedUniquePaths(
      envelope.surfaces.uiClient,
      `${appId} surfaces.uiClient`,
      apiOnly,
    ),
    ssr: assertSortedUniquePaths(
      envelope.surfaces.ssr,
      `${appId} surfaces.ssr`,
      apiOnly || envelope.surfaces.staticDocuments !== undefined,
    ),
    apiBackend: assertSortedUniquePaths(
      envelope.surfaces.apiBackend,
      `${appId} surfaces.apiBackend`,
      !apiOnly,
    ),
    backendManifest:
      envelope.surfaces.backendFederation !== undefined
        ? assertLogicalPath(
            envelope.surfaces.backendFederation.manifest,
            `${appId} surfaces.backendFederation.manifest`,
          )
        : undefined,
    backendContainer:
      envelope.surfaces.backendFederation !== undefined
        ? assertLogicalPath(
            envelope.surfaces.backendFederation.container,
            `${appId} surfaces.backendFederation.container`,
          )
        : undefined,
  };
  if (apiOnly && (surfaces.uiClient.length > 0 || surfaces.ssr.length > 0)) {
    throw new Error(
      `${appId} API-only release declares an unexpected UI or SSR surface`,
    );
  }
  const artifactByPath = new Map(
    artifacts.map(artifact => [artifact.logicalPath, artifact]),
  );
  const buildCarriers = artifacts.filter(artifact =>
    ['ultramodern-build.json', 'public/ultramodern-build.json'].includes(
      artifact.logicalPath,
    ),
  );
  if (buildCarriers.length === 0) {
    throw new Error(
      `${appId} release envelope must bind an immutable build artifact`,
    );
  }
  for (const artifact of buildCarriers) {
    if (
      artifact.kind !== 'file' ||
      artifact.runtime !== 'release-identity-metadata'
    ) {
      throw new Error(
        `${appId} immutable build artifact must be release-identity-metadata file evidence`,
      );
    }
    assertRendererReleaseArtifactBinding(
      envelope,
      JSON.parse(
        fs.readFileSync(artifactPath(location, artifact.logicalPath), 'utf8'),
      ),
      { ...bindingOptions, label: `${appId} ${artifact.logicalPath}` },
    );
  }
  /** @type {Record<string,string>} */
  const expectedRuntimes = {
    uiClient: 'browser',
    ssr: envelope.target === 'node' ? 'nodejs' : 'workerd',
    apiBackend: envelope.target === 'node' ? 'nodejs' : 'workerd-effect',
    backendManifest: 'module-federation-manifest',
    backendContainer: envelope.target === 'node' ? 'nodejs' : 'commonjs-module',
  };
  for (const [surface, logicalPaths] of Object.entries({
    uiClient: surfaces.uiClient,
    ssr: surfaces.ssr,
    apiBackend: surfaces.apiBackend,
    backendManifest:
      surfaces.backendManifest !== undefined ? [surfaces.backendManifest] : [],
    backendContainer:
      surfaces.backendContainer !== undefined
        ? [surfaces.backendContainer]
        : [],
  })) {
    for (const logicalPath of logicalPaths) {
      const artifact = artifactByPath.get(logicalPath);
      if (artifact === undefined) {
        throw new Error(
          `${appId} surface ${surface} references unbound artifact ${logicalPath}`,
        );
      }
      if (artifact.kind !== 'file') {
        throw new Error(
          `${appId} surface ${surface} references symbolic-link artifact ${logicalPath} instead of a file artifact`,
        );
      }
      if (artifact.runtime !== expectedRuntimes[surface]) {
        throw new Error(
          `${appId} surface ${surface} has invalid runtime ${artifact.runtime}`,
        );
      }
    }
  }
  const { marker, documents } = verifyStagedDocuments({
    root: location.root,
    target: envelope.target,
    identity: envelope.identity,
    artifacts,
    surfaces: envelope.surfaces,
    renderer,
  });
  if (
    !apiOnly &&
    marker === undefined &&
    (!surfaces.uiClient.some(file => /\.[cm]?js$/u.test(file)) ||
      !surfaces.ssr.some(
        file =>
          /\.[cm]?js$/u.test(file) &&
          file !== 'index.js' &&
          file !== 'server/index.mjs',
      ))
  )
    throw new Error(
      `${appId} live UI requires compiled client and SSR execution modules`,
    );
  return {
    buildCarriers,
    surfaces: {
      ...surfaces,
      ...(marker !== undefined ? { staticDocuments: marker } : {}),
    },
    artifacts,
    documents,
  };
}

/**
 * @param {Root} location
 * @param {string} logicalPath
 * @param {string} appId
 * @param {ReturnType<typeof readModuleFederationCohort>} configuredCohort
 * @param {ReturnType<typeof readModuleFederationManifestProducer>} producer
 */
function manifestModuleFederationCohort(
  location,
  logicalPath,
  appId,
  configuredCohort,
  producer,
) {
  const manifest = JSON.parse(
    fs.readFileSync(artifactPath(location, logicalPath), 'utf8'),
  );
  const pluginVersion =
    manifest.pluginVersion ??
    manifest.metaData?.pluginVersion ??
    manifest.backendFederation?.moduleFederationVersion;
  if (typeof pluginVersion !== 'string' || pluginVersion.length === 0) {
    throw new Error(
      `${appId} SHA-bound Module Federation manifest has no pluginVersion`,
    );
  }
  if (producer.version !== pluginVersion) {
    throw new Error(
      `${appId} manifest Module Federation plugin ${pluginVersion} differs from installed producer ${producer.packageName}@${producer.version}`,
    );
  }
  return configuredCohort;
}

/**
 * @param {unknown} value
 * @param {string} key
 */
function jsonPathValue(value, key) {
  for (const segment of key.split('.')) {
    if (Array.isArray(value) && /^(?:0|[1-9]\d*)$/u.test(segment))
      value = value[Number(segment)];
    else if (isRecord(value) && Object.hasOwn(value, segment))
      value = value[segment];
    else return undefined;
  }
  return value;
}

/**
 * @param {unknown} response
 * @param {ApiApp} app
 * @param {Fields} identity
 * @param {string} label
 * @param {Omit<Check,"id">} check
 */
function verifyWorkerdResponse(response, app, identity, label, check) {
  if (
    !isRecord(response) ||
    typeof response['bodyBase64'] !== 'string' ||
    !Number.isSafeInteger(response['byteLength']) ||
    typeof response['sha256'] !== 'string' ||
    typeof response['status'] !== 'number' ||
    !Number.isInteger(response['status']) ||
    response['status'] < 200 ||
    response['status'] >= 300
  ) {
    throw new Error(`${app.id} ${label} API response evidence is invalid`);
  }
  const bytes = Buffer.from(response['bodyBase64'], 'base64');
  if (
    bytes.toString('base64') !== response['bodyBase64'] ||
    bytes.byteLength !== response['byteLength'] ||
    sha256(bytes) !== response['sha256']
  ) {
    throw new Error(`${app.id} ${label} API response digest mismatch`);
  }
  const body = JSON.parse(bytes.toString('utf8'));
  const rpcRoute = app.deploy?.cloudflare?.routes?.rpc;
  if (app.api?.protocol === 'rpc') {
    if (
      typeof rpcRoute !== 'string' ||
      !rpcRoute.startsWith('/') ||
      check?.route !== rpcRoute ||
      typeof check.method !== 'string' ||
      check.method.toUpperCase() !== 'POST' ||
      !isRecord(check.body) ||
      check.body['jsonrpc'] !== '2.0' ||
      (typeof check.body['id'] !== 'string' &&
        typeof check.body['id'] !== 'number') ||
      body?.jsonrpc !== '2.0' ||
      body.error !== undefined ||
      body.id !== check.body['id'] ||
      !isRecord(check.expect) ||
      Object.keys(check.expect).length === 0 ||
      Object.entries(check.expect).some(
        ([key, expected]) =>
          JSON.stringify(jsonPathValue(body, key)) !== JSON.stringify(expected),
      ) ||
      response['releaseMarker'] !== undefined
    ) {
      throw new Error(
        `${app.id} ${label} RPC response is not bound to its declared POST smoke check`,
      );
    }
    return response['sha256'];
  }
  const marker = response['releaseMarker'];
  if (
    !isRecord(marker) ||
    typeof identity['buildMarker'] !== 'string' ||
    typeof identity['releaseVersion'] !== 'string' ||
    marker['appId'] !== app.id ||
    marker['build'] !== identity['buildMarker'] ||
    marker['version'] !== identity['releaseVersion']
  ) {
    throw new Error(
      `${app.id} ${label} API response is not tied to its release identity`,
    );
  }
  return response['sha256'];
}

/**
 * @param {Fields} proof
 * @param {ApiApp} app
 * @param {string} worker
 * @param {string} envelopeDigest
 * @param {Fields} [shellBinding]
 */
function assertWorkerdApiProofTarget(
  proof,
  app,
  worker,
  envelopeDigest,
  shellBinding,
) {
  const target =
    shellBinding !== undefined ? proof['bindingTarget'] : proof['directTarget'];
  if (
    !isRecord(target) ||
    target['appId'] !== app.id ||
    target['envelopeDigest'] !== envelopeDigest ||
    target['worker'] !== worker
  ) {
    throw new Error(
      `${app.id} API proof target is not tied to its Miniflare worker identity`,
    );
  }
  if (shellBinding !== undefined) {
    if (
      typeof shellBinding['binding'] !== 'string' ||
      shellBinding['binding'].length === 0 ||
      proof['binding'] !== shellBinding['binding'] ||
      proof['directTarget'] !== undefined
    ) {
      throw new Error(
        `${app.id} service binding does not match its deployed worker configuration`,
      );
    }
    return 'service-binding';
  }
  if (
    app.surfaceProfile !== 'api-only' ||
    proof['binding'] !== undefined ||
    proof['bindingTarget'] !== undefined ||
    proof['throughShell'] !== undefined
  ) {
    throw new Error(`${app.id} API proof omitted a required service binding`);
  }
  return 'direct';
}

/**
 * @param {string} projectDir
 * @param {App} app
 * @param {WorkerLocation} location
 */
function verifyWorkerdRuntimeCorrelation(projectDir, app, location) {
  const reportPath = path.join(
    projectDir,
    '.codex/reports/cloudflare-workerd-ssr/composition-proof.json',
  );
  if (!fs.existsSync(reportPath)) {
    throw new Error(
      `${app.id} workerd execution correlation report is missing`,
    );
  }
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  if (
    report.schemaVersion !== 3 ||
    report.runtime !== 'workerd' ||
    !Array.isArray(report.executions) ||
    !Array.isArray(report.apiProofs) ||
    !Array.isArray(report.staticProofs) ||
    !Array.isArray(report.verticalProofs)
  ) {
    throw new Error(
      `${app.id} workerd execution correlation report is invalid`,
    );
  }
  const executions = records(report.executions, 'executions').filter(
    item => item['appId'] === app.id,
  );
  const expectedRoot = path.posix.join(app.path, '.output/cloudflare');
  const envelopePath = `${expectedRoot}/release/microvertical-release-envelope.json`;
  const { envelope } = location;
  const { staticDocuments, ssr, apiBackend } = envelope.surfaces;
  const staticProofs = records(report.staticProofs, 'staticProofs').filter(
    item => item['appId'] === app.id,
  );
  const verticalProofs = records(
    report.verticalProofs,
    'verticalProofs',
  ).filter(item => item['appId'] === app.id);
  const apiProofs = records(report.apiProofs, 'apiProofs').filter(
    item => item['appId'] === app.id,
  );
  const artifactByPath = new Map(
    envelope.artifacts.map(artifact => [artifact.logicalPath, artifact]),
  );
  if (staticDocuments !== undefined) {
    const { mode, documents } = staticDocuments;
    if (
      app.surfaceProfile !== 'ui-only' ||
      staticDocuments.phase !== 'staged' ||
      mode === 'node' ||
      documents.length === 0 ||
      ssr.length > 0 ||
      apiBackend.length > 0 ||
      apiProofs.length > 0 ||
      verticalProofs.length > 0 ||
      (app.deploy?.cloudflare?.distributedSsrProofRoutes?.length ?? 0) > 0
    )
      throw new Error(
        `${app.id} static delivery conflicts with live runtime evidence`,
      );
    const expected = documents.map(document => {
      const logicalPath = staticDocumentPath(document, staticDocuments);
      const artifact = artifactByPath.get(logicalPath);
      if (
        artifact?.kind !== 'file' ||
        !envelope.surfaces.uiClient.includes(logicalPath) ||
        artifact.byteLength === undefined ||
        artifact.byteLength <= 0 ||
        artifact.sha256 === undefined ||
        artifact.sha256 === ''
      )
        throw new Error(
          `${app.id} static document is not envelope-bound: ${logicalPath}`,
        );
      return {
        ...document,
        logicalPath,
        byteLength: artifact.byteLength,
        sha256: artifact.sha256,
        status: 200,
      };
    });
    if (
      !isDeepStrictEqual(staticProofs, [
        {
          appId: app.id,
          mode,
          envelopeDigest: envelope.envelopeDigest,
          envelopePath,
          identity: envelope.identity,
          documents: expected,
        },
      ])
    )
      throw new Error(
        `${app.id} static response evidence does not match the deployed release`,
      );
    if (mode === 'assets-only') {
      if (executions.length > 0)
        throw new Error(
          `${app.id} assets-only release cannot claim Worker execution`,
        );
      return { mode, documentCount: documents.length, apiProofCount: 0 };
    }
  } else if (
    staticProofs.length > 0 ||
    (ssr.length === 0 && verticalProofs.length > 0)
  ) {
    throw new Error(
      `${app.id} workerd report claims an undeclared document surface`,
    );
  }
  const execution = executions[0];
  if (execution === undefined || executions.length !== 1) {
    throw new Error(
      `${app.id} workerd execution metadata is missing or ambiguous`,
    );
  }
  const { modulesRoot, envelopeDigest, identity, worker, modules, main } =
    execution;
  if (
    modulesRoot !== expectedRoot ||
    (artifactByPath.has('wrangler.json') &&
      readRegularJson(
        path.join(projectDir, expectedRoot),
        'wrangler.json',
        `${app.id} deployed Wrangler config`,
      ).name !== worker) ||
    execution['envelopePath'] !== envelopePath ||
    !isDeepStrictEqual(execution['apiBackend'], apiBackend) ||
    envelopeDigest !== location.envelope.envelopeDigest ||
    !isDeepStrictEqual(identity, location.envelope.identity) ||
    typeof worker !== 'string' ||
    worker.length === 0 ||
    main !== 'server/index.mjs' ||
    !Array.isArray(modules) ||
    modules.length === 0
  ) {
    throw new Error(`${app.id} workerd execution identity is invalid`);
  }
  /** @type {Set<string>} */
  const selectedPaths = new Set();
  for (const module of records(modules, 'modules')) {
    const logicalPath = assertLogicalPath(
      module['logicalPath'],
      'workerd module',
    );
    const artifact = artifactByPath.get(logicalPath);
    if (
      artifact === undefined ||
      selectedPaths.has(logicalPath) ||
      artifact.kind !== 'file' ||
      typeof artifact.byteLength !== 'number' ||
      !Number.isSafeInteger(artifact.byteLength) ||
      artifact.byteLength < 0 ||
      typeof artifact.sha256 !== 'string' ||
      !/^[a-f\d]{64}$/u.test(artifact.sha256) ||
      module['byteLength'] !== artifact.byteLength ||
      module['sha256'] !== artifact.sha256 ||
      (module['type'] !== 'ESModule' && module['type'] !== 'CommonJS') ||
      (logicalPath === main && module['type'] !== 'ESModule')
    ) {
      throw new Error(
        `${app.id} selected workerd module ${logicalPath} is not envelope-bound`,
      );
    }
    selectedPaths.add(logicalPath);
  }
  if (
    !selectedPaths.has(main) ||
    selectedPaths.size !== new Set([main, ...ssr, ...apiBackend]).size ||
    (ssr.length > 0 && !ssr.includes(main)) ||
    !location.envelope.surfaces.ssr.every(logicalPath =>
      selectedPaths.has(logicalPath),
    ) ||
    !location.envelope.surfaces.apiBackend.every(logicalPath =>
      selectedPaths.has(logicalPath),
    )
  ) {
    throw new Error(
      `${app.id} workerd main/SSR/BFF surfaces are not all selected`,
    );
  }
  if (
    app.surfaceProfile === 'api-only' &&
    (main !== 'server/index.mjs' ||
      location.envelope.surfaces.uiClient.length !== 0 ||
      location.envelope.surfaces.ssr.length !== 0 ||
      [...selectedPaths].some(
        logicalPath =>
          logicalPath !== main &&
          !location.envelope.surfaces.apiBackend.includes(logicalPath),
      ))
  ) {
    throw new Error(
      `${app.id} headless workerd selected an undeclared UI or SSR module`,
    );
  }

  const runtime = {
    main,
    moduleCount: modules.length,
    modulesRoot,
    worker,
    apiProofCount: apiProofs.length,
  };
  if (ssr.length > 0) {
    const configured = app.deploy?.cloudflare;
    const routes = new Set([
      ...(configured?.distributedSsrProofRoutes ?? []),
      configured?.routes?.ssr,
    ]);
    for (const proof of verticalProofs) {
      const route = proof['route'];
      if (
        typeof route !== 'string' ||
        !routes.delete(route) ||
        proof['worker'] !== worker ||
        proof['status'] !== 200 ||
        proof['degradedBoundaryCount'] !== 0 ||
        typeof proof['htmlBytes'] !== 'number' ||
        !Number.isSafeInteger(proof['htmlBytes']) ||
        proof['htmlBytes'] <= 0
      )
        throw new Error(`${app.id} invalid live Worker SSR proof`);
    }
    if (routes.size > 0)
      throw new Error(`${app.id} missing live Worker SSR proof`);
  }
  if (apiBackend.length === 0) {
    if (apiProofs.length > 0 || app.surfaceProfile !== 'ui-only')
      throw new Error(`${app.id} unexpected API evidence for UI-only Worker`);
    return {
      ...runtime,
      ...(staticDocuments !== undefined
        ? {
            mode: staticDocuments.mode,
            documentCount: staticDocuments.documents.length,
          }
        : {}),
    };
  }

  const topology = JSON.parse(
    fs.readFileSync(
      path.join(projectDir, 'topology/reference-topology.json'),
      'utf8',
    ),
  );
  const shellBindings = records(
    [
      ...(topology.shell === undefined ? [] : [topology.shell]),
      ...records(topology.shells ?? [], 'shells'),
    ],
    'topology shells',
  ).map(shell => {
    const { id, path: shellPath, verticalRefs, cloudflare } = shell;
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      typeof shellPath !== 'string' ||
      (verticalRefs !== undefined && !Array.isArray(verticalRefs)) ||
      (cloudflare !== undefined && !isRecord(cloudflare))
    )
      throw new Error('Invalid workerd shell configuration');
    const wrangler = JSON.parse(
      fs.readFileSync(
        path.join(projectDir, shellPath, '.output/cloudflare/wrangler.json'),
        'utf8',
      ),
    );
    const bindings = records(wrangler.services ?? [], 'services').filter(
      service => service['service'] === worker,
    );
    if (bindings.length > 1) {
      throw new Error(`${id} has ambiguous service bindings for ${app.id}`);
    }
    if (verticalRefs?.includes(app.id) === true && bindings.length === 0) {
      throw new Error(
        `${id} is missing its declared ${app.id} service binding`,
      );
    }
    return { shell: { id, cloudflare }, binding: bindings[0] };
  });

  const expectedChecks = app.deploy?.cloudflare?.jsonSmokeChecks ?? [];
  /** @param {Fields} check */
  const checkKey = check =>
    JSON.stringify({
      id: assertNonEmptyString(check['id'], 'check id'),
      method: assertNonEmptyString(
        check['method'] ?? 'GET',
        'check method',
      ).toUpperCase(),
      route: assertNonEmptyString(check['route'], 'check route'),
    });
  const apiPrefix = app.api?.prefix ?? app.api?.bff?.prefix;
  const expectedProofs = shellBindings.flatMap(({ shell, binding }) => {
    const shellChecks = records(
      shell.cloudflare?.['jsonSmokeChecks'] ?? [],
      'shell checks',
    )
      .map(check => ({
        ...check,
        route: assertNonEmptyString(check['route'], 'check route'),
      }))
      .filter(
        check =>
          typeof apiPrefix === 'string' &&
          (check.route === apiPrefix ||
            check.route?.startsWith(`${apiPrefix.replace(/\/+$/u, '')}/`)),
      );
    const uniqueChecks = new Map(
      [...expectedChecks, ...shellChecks].map(check => [
        checkKey(check),
        check,
      ]),
    );
    return [...uniqueChecks.values()].map(check => ({ shell, binding, check }));
  });
  const expectedKeys = expectedProofs
    .map(({ shell, check }) => JSON.stringify([shell.id, checkKey(check)]))
    .sort();
  const actualKeys = apiProofs
    .map(proof => JSON.stringify([proof['shellId'], checkKey(proof)]))
    .sort();
  if (
    expectedKeys.length === 0 ||
    new Set(expectedKeys).size !== expectedKeys.length ||
    JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)
  ) {
    throw new Error(
      `${app.id} workerd API execution proofs do not exactly match configured shell JSON smoke checks`,
    );
  }
  for (const { shell, binding, check } of expectedProofs) {
    const proof = apiProofs.find(
      item =>
        item['shellId'] === shell.id && checkKey(item) === checkKey(check),
    );
    if (proof === undefined)
      throw new Error(`${app.id} missing workerd API proof`);
    const directDigest = verifyWorkerdResponse(
      proof['direct'],
      app,
      location.envelope.identity,
      'direct',
      check,
    );
    const targetMode = assertWorkerdApiProofTarget(
      proof,
      app,
      worker,
      location.envelope.envelopeDigest,
      binding,
    );
    if (targetMode === 'service-binding') {
      const shellDigest = verifyWorkerdResponse(
        proof['throughShell'],
        app,
        location.envelope.identity,
        'service-binding',
        check,
      );
      if (directDigest !== shellDigest) {
        throw new Error(
          `${app.id} direct and service-binding API response digests differ`,
        );
      }
    }
  }
  return runtime;
}

/**
 * @param {string} projectDir
 * @param {App} app
 * @param {string|undefined} platform
 */
function releaseIdentity(
  projectDir,
  app,
  platform,
  { verifyRuntime = true } = {},
) {
  const deliveryUnit = configuredDeliveryUnit(app);
  const location = envelopeLocation(projectDir, app, platform);
  const verified = verifyEnvelope(
    location,
    app.id,
    app.surfaceProfile === 'api-only',
  );
  const packageJson = readAppPackageJson(projectDir, app);
  if (
    typeof packageJson.version !== 'string' ||
    packageJson.version.length === 0 ||
    location.envelope.identity.releaseVersion !== packageJson.version
  ) {
    throw new Error(
      `${app.id} release envelope version ${String(
        location.envelope.identity.releaseVersion,
      )} differs from its package version ${String(packageJson.version)}`,
    );
  }
  if (location.envelope.identity.unitId !== deliveryUnit.unitId) {
    throw new Error(
      `${app.id} release envelope unit ${location.envelope.identity.unitId} differs from its configured delivery unit ${deliveryUnit.unitId}`,
    );
  }
  if (location.envelope.identity.releaseVersion !== deliveryUnit.version) {
    throw new Error(
      `${app.id} release envelope version ${location.envelope.identity.releaseVersion} differs from its configured delivery unit version ${deliveryUnit.version}`,
    );
  }
  const expectedBuild = finalizedBuildArtifact(
    projectDir,
    app,
    location.envelope.identity.sourceRevision,
    platform,
  );
  if (
    location.envelope.identity.buildMarker !==
    expectedBuild.deliveryUnit.buildMarker
  ) {
    throw new Error(
      `${app.id} release envelope build marker differs from its finalized build identity`,
    );
  }
  assertFinalizedBuildCarriers(
    location,
    app,
    expectedBuild,
    verified.buildCarriers,
  );
  const apiOnly = app.surfaceProfile === 'api-only';
  const { staticDocuments } = verified.surfaces;
  if (
    (app.kind === 'shell') !==
      (location.envelope.kind === SHELL_RELEASE_ENVELOPE_KIND) ||
    (app.surfaceProfile === 'ui-only' &&
      verified.surfaces.apiBackend.length > 0) ||
    (app.kind === 'vertical' &&
      app.surfaceProfile !== 'ui-only' &&
      verified.surfaces.apiBackend.length === 0) ||
    (staticDocuments !== undefined &&
      (app.kind !== 'vertical' ||
        app.surfaceProfile !== 'ui-only' ||
        app.api !== undefined ||
        (app.deploy?.cloudflare?.distributedSsrProofRoutes?.length ?? 0) > 0))
  )
    throw new Error(
      `${app.id} release envelope differs from the declared application surface profile`,
    );
  const frontendManifest = verifyBrowserPublication(
    location.root,
    location.envelope.target,
    verified,
    app,
  );
  const moduleFederation =
    frontendManifest === undefined
      ? undefined
      : manifestModuleFederationCohort(
          location,
          frontendManifest,
          app.id,
          readModuleFederationCohort(projectDir, app),
          readModuleFederationManifestProducer(projectDir, app),
        );
  const identity = {
    buildMarker: location.envelope.identity.buildMarker,
    ...(moduleFederation !== undefined ? { moduleFederation } : {}),
    releaseVersion: location.envelope.identity.releaseVersion,
    sourceRevision: location.envelope.identity.sourceRevision,
  };
  return {
    appId: app.id,
    schemaVersion: location.envelope.schemaVersion,
    envelopeDigest: location.envelope.envelopeDigest,
    envelopePath: path.relative(
      fs.realpathSync(projectDir),
      location.envelopePath,
    ),
    ...(location.envelope.ui !== undefined ? { ui: location.envelope.ui } : {}),
    ...(platform === 'workerd' && verifyRuntime
      ? {
          workerd: verifyWorkerdRuntimeCorrelation(projectDir, app, {
            envelope: {
              identity: location.envelope.identity,
              envelopeDigest: location.envelope.envelopeDigest,
              artifacts: verified.artifacts,
              surfaces: verified.surfaces,
            },
          }),
        }
      : {}),
    surfaces: {
      ...(verified.surfaces.apiBackend.length > 0
        ? {
            api: { ...identity },
            backend: { ...identity },
          }
        : {}),
      ...(apiOnly ? {} : { frontend: { ...identity } }),
      ...(staticDocuments !== undefined
        ? {
            staticDocuments: {
              ...identity,
              mode: staticDocuments.mode,
              documents: verified.documents,
            },
          }
        : {}),
      ...(verified.surfaces.ssr.length > 0 ? { ssr: { ...identity } } : {}),
    },
  };
}

/**
 * @param {string} projectDir
 * @param {App} app
 * @param {Fields} identity
 */
function verifyShellWorkerdIdentity(projectDir, app, identity) {
  const outputRoot = path.join(projectDir, app.path, '.output/cloudflare');
  const location = envelopeLocation(projectDir, app, 'workerd');
  const verified = verifyEnvelope(location, app.id, false);
  verifyBrowserPublication(
    location.root,
    location.envelope.target,
    verified,
    app,
  );
  for (const field of [
    'unitId',
    'buildMarker',
    'sourceRevision',
    'releaseVersion',
  ])
    if (location.envelope.identity[field] !== identity[field])
      throw new Error(
        `${app.id} Cloudflare shell envelope identity.${field} differs from its finalized compiler identity`,
      );
  const hasApiArtifacts = location.envelope.surfaces.apiBackend.length > 0;
  const reservesApiIdentity = app.surfaceProfile !== 'ui-only';
  if (
    location.envelope.kind !== SHELL_RELEASE_ENVELOPE_KIND ||
    !isRecord(location.envelope.ui) ||
    location.envelope.surfaces.uiClient.length === 0 ||
    location.envelope.surfaces.ssr.length === 0 ||
    (app.surfaceProfile === 'ui-only' && hasApiArtifacts) ||
    (app.api !== undefined && !hasApiArtifacts) ||
    location.envelope.surfaces.backendFederation !== undefined
  )
    throw new Error(
      `${app.id} Cloudflare shell envelope surfaces differ from its declared application surface profile`,
    );
  const manifestPath = path.join(
    outputRoot,
    'server/modern-worker-manifest.json',
  );
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`${app.id} Cloudflare worker manifest is missing`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const stamped = manifest.deliveryUnit;
  if (!isRecord(stamped)) {
    throw new Error(
      `${app.id} Cloudflare worker manifest delivery unit is missing`,
    );
  }
  for (const field of ['unitId', 'buildMarker', 'sourceRevision']) {
    if (stamped[field] !== identity[field]) {
      throw new Error(
        `${app.id} Cloudflare worker manifest deliveryUnit.${field} differs from its promoted shell identity`,
      );
    }
  }
  const expectedSurfaces = reservesApiIdentity ? ['api', 'ui'] : ['ui'];
  if (
    !isRecord(stamped['surfaces']) ||
    canonical(Object.keys(stamped['surfaces']).sort()) !==
      canonical(expectedSurfaces)
  )
    throw new Error(
      `${app.id} Cloudflare worker manifest surfaces differ from its declared application surface profile`,
    );
  for (const surface of expectedSurfaces) {
    const stamp = stamped['surfaces'][surface];
    if (!isRecord(stamp)) {
      throw new Error(
        `${app.id} Cloudflare worker manifest ${surface} delivery-unit surface is missing`,
      );
    }
    for (const field of ['unitId', 'buildMarker', 'sourceRevision']) {
      if (stamp[field] !== identity[field]) {
        throw new Error(
          `${app.id} Cloudflare worker manifest ${surface} deliveryUnit.${field} differs from its promoted shell identity`,
        );
      }
    }
    if (stamp['surface'] !== surface) {
      throw new Error(
        `${app.id} Cloudflare worker manifest ${surface} surface discriminator is invalid`,
      );
    }
  }
  const ui = stamped['surfaces']['ui'];
  if (!isRecord(ui)) throw new Error(`${app.id} missing UI stamp`);
  for (const field of ['rendererIdentity', 'rendererProfile', 'routerBindings'])
    if (canonical(ui[field]) !== canonical(location.envelope.ui[field]))
      throw new Error(
        `${app.id} Cloudflare worker manifest UI ${field} differs from its verified release envelope`,
      );
  const wranglerPath = path.join(outputRoot, 'wrangler.json');
  if (!fs.existsSync(wranglerPath)) {
    throw new Error(`${app.id} Cloudflare Wrangler config is missing`);
  }
  const wrangler = JSON.parse(fs.readFileSync(wranglerPath, 'utf8'));
  const main = assertLogicalPath(
    wrangler.main,
    `${app.id} Cloudflare Wrangler main`,
  );
  const entryPath = path.resolve(outputRoot, main);
  const realOutputRoot = fs.realpathSync(outputRoot);
  if (
    !fs.existsSync(entryPath) ||
    !isInside(realOutputRoot, fs.realpathSync(entryPath))
  ) {
    throw new Error(
      `${app.id} Cloudflare Wrangler main is missing or escapes its output`,
    );
  }
  const runtimeManifest = JSON.parse(
    execFileSync(
      process.execPath,
      ['--input-type=module', '--eval', workerRuntimeManifestProbe, entryPath],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ),
  );
  if (canonical(runtimeManifest) !== canonical(manifest)) {
    throw new Error(
      `${app.id} executed Cloudflare worker runtime manifest differs from its verified worker manifest`,
    );
  }
}

/** @param {unknown} contract */
function strictApps(contract) {
  if (!isRecord(contract) || !Array.isArray(contract['apps'])) {
    throw new Error('Browser smoke contract must contain apps');
  }
  return records(contract['apps'], 'Browser smoke apps').map(raw => {
    const { id, path, kind, domain, surfaceProfile, deliveryUnit, marker } =
      raw;
    if (Object.hasOwn(raw, 'staticDelivery'))
      throw new Error(
        `${String(id)} staticDelivery must come from the verified release`,
      );
    if (
      typeof id !== 'string' ||
      typeof path !== 'string' ||
      typeof kind !== 'string' ||
      (domain !== undefined && typeof domain !== 'string') ||
      (surfaceProfile !== undefined && typeof surfaceProfile !== 'string')
    )
      throw new Error('Invalid browser smoke app');
    if (!isRecord(deliveryUnit))
      throw new Error(`${id} strict release binding requires deliveryUnit`);
    if (!isRecord(marker))
      throw new Error(
        `${id} generated smoke marker differs from its delivery-unit build marker`,
      );
    return {
      ...raw,
      id,
      path,
      kind,
      ...(domain === undefined ? {} : { domain }),
      ...(surfaceProfile === undefined ? {} : { surfaceProfile }),
      deliveryUnit: {
        ...deliveryUnit,
        packageName: assertNonEmptyString(
          deliveryUnit['packageName'],
          `${id} deliveryUnit.packageName`,
        ),
        ...configuredDeliveryUnit({ id, path, deliveryUnit }),
      },
      marker: {
        ...marker,
        build: assertNonEmptyString(marker['build'], `${id} marker.build`),
        appId: assertNonEmptyString(
          marker['appId'] ?? id,
          `${id} marker.appId`,
        ),
      },
    };
  });
}

/** @template T @param {T[]} apps @returns {asserts apps is [T,...T[]]} */
function requireApps(apps) {
  if (apps.length === 0)
    throw new Error('Browser smoke contract must contain apps');
}

/**
 * @param {Binding & {expectedSourceRevisions:unknown}} options
 */
function bindContractToExpectedReleaseIdentities({
  contract,
  expectedSourceRevisions,
  platform,
  projectDir,
}) {
  if (!isRecord(contract)) {
    throw new Error('Browser smoke contract must contain apps');
  }
  if (!isRecord(expectedSourceRevisions)) {
    throw new Error(
      'Expected release source revisions must be an app-id keyed object',
    );
  }
  const packageScope = assertNonEmptyString(
    isRecord(contract['workspace'])
      ? contract['workspace']['packageScope']
      : undefined,
    'Strict release contract workspace.packageScope',
  );
  const unitIds = new Set();
  const apps = strictApps(contract).map(app => {
    const sourceRevision = assertNonEmptyString(
      expectedSourceRevisions[app.id],
      `${app.id} expected release source revision`,
    );
    if (!PROMOTABLE_SOURCE_REVISION_PATTERN.test(sourceRevision)) {
      throw new Error(
        `${app.id} expected release source revision is not promotable`,
      );
    }
    const deliveryUnit = app.deliveryUnit;
    const expectedUnitId = `${packageScope}/${app.domain ?? app.id}`;
    if (deliveryUnit.unitId !== expectedUnitId) {
      throw new Error(
        `${app.id} deliveryUnit.unitId must be canonical ${expectedUnitId}`,
      );
    }
    if (unitIds.has(deliveryUnit.unitId)) {
      throw new Error(
        `${app.id} deliveryUnit.unitId ${deliveryUnit.unitId} is not unique`,
      );
    }
    unitIds.add(deliveryUnit.unitId);
    if (app.marker.build !== deliveryUnit.buildMarker) {
      throw new Error(
        `${app.id} generated smoke marker differs from its delivery-unit build marker`,
      );
    }
    if (app.kind === 'shell') {
      const packageJson = readAppPackageJson(projectDir, app);
      if (packageJson.version !== deliveryUnit.version) {
        throw new Error(
          `${app.id} delivery-unit version ${deliveryUnit.version} differs from its package version ${String(packageJson.version)}`,
        );
      }
      const expectedBuild = finalizedBuildArtifact(
        projectDir,
        app,
        sourceRevision,
        platform,
      );
      // Executed HTTP and browser markers must match the actual compiler
      // expectation. Cloudflare also binds its staged envelope and worker.
      const identity = {
        buildMarker: expectedBuild.deliveryUnit.buildMarker,
        releaseVersion: deliveryUnit.version,
        sourceRevision,
        unitId: deliveryUnit.unitId,
      };
      if (platform === 'workerd') {
        verifyShellWorkerdIdentity(projectDir, app, identity);
      }
      return {
        ...app,
        marker: {
          ...app.marker,
          build: identity.buildMarker,
          buildMarker: identity.buildMarker,
          releaseVersion: identity.releaseVersion,
          sourceRevision: identity.sourceRevision,
        },
      };
    }
    if (app.kind !== 'vertical') {
      throw new Error(`${app.id} has unsupported strict release kind`);
    }
    const release = releaseIdentity(projectDir, app, platform, {
      verifyRuntime: false,
    });
    const staticDelivery = release.surfaces.staticDocuments;
    const identity =
      app.surfaceProfile === 'api-only'
        ? release.surfaces.api
        : release.surfaces.frontend;
    if (identity === undefined || identity.sourceRevision !== sourceRevision) {
      throw new Error(
        `${app.id} release envelope source revision differs from its expected deployed revision`,
      );
    }
    return {
      ...app,
      ...(staticDelivery !== undefined ? { staticDelivery } : {}),
      marker: {
        ...app.marker,
        build: identity.buildMarker,
        buildMarker: identity.buildMarker,
        releaseVersion: identity.releaseVersion,
        sourceRevision: identity.sourceRevision,
      },
    };
  });
  requireApps(apps);
  return { ...contract, apps };
}

/**
 * @param {Binding} options
 */
function bindContractToReleaseIdentity({ contract, platform, projectDir }) {
  if (!isRecord(contract))
    throw new Error('Browser smoke contract must contain apps');
  const apps = records(contract['apps'], 'Browser smoke apps');
  const sourceRevision = promotableProjectRevision(projectDir);
  return bindContractToExpectedReleaseIdentities({
    contract,
    expectedSourceRevisions: Object.fromEntries(
      apps.map(app => [
        assertNonEmptyString(app['id'], 'app id'),
        sourceRevision,
      ]),
    ),
    platform,
    projectDir,
  });
}

/**
 * @param {string} projectDir
 * @param {App} app
 */
function readNodeBackendArtifactEvidence(projectDir, app) {
  const identity = releaseIdentity(projectDir, app, 'node');
  return {
    appId: identity.appId,
    schemaVersion: identity.schemaVersion,
    envelopeDigest: identity.envelopeDigest,
    envelopePath: identity.envelopePath,
    identity: identity.surfaces.backend,
    ...(identity.ui !== undefined ? { ui: identity.ui } : {}),
  };
}

/**
 * @param {Mode & {assertions:Assertion[],verticalIds:string[]}} options
 */
function dimensionEvidence({
  artifactMode,
  assertions,
  platform,
  verticalIds,
}) {
  const normalizedAssertions =
    assertions.length > 0
      ? assertions
      : [
          {
            reason: 'No real runtime producer exists for this dimension',
            status: 'fail',
          },
        ];
  return {
    artifactMode,
    assertions: normalizedAssertions,
    platform,
    status: normalizedAssertions.every(assertion => assertion.status === 'pass')
      ? 'pass'
      : 'fail',
    verticalIds,
  };
}

/**
 * @param {Result[]} results
 * @param {string[]} appIds
 * @param {string[]} types
 */
function resultAssertions(results, appIds, types) {
  return results
    .filter(result => appIds.includes(result.appId))
    .flatMap(result =>
      records(result.assertions, 'runtime assertions').flatMap(assertion => {
        const { type, status, appId } = assertion;
        if (
          typeof type !== 'string' ||
          typeof status !== 'string' ||
          (appId !== undefined && appId !== result.appId)
        )
          throw new Error(`${result.appId} invalid runtime assertion`);
        return types.includes(type)
          ? [{ ...assertion, type, status, appId: result.appId }]
          : [];
      }),
    );
}

/**
 * @param {(Assertion & {appId:string})[]} assertions
 * @param {string[]} appIds
 * @param {string} type
 */
function requireAppCoverage(assertions, appIds, type) {
  const covered = new Set(
    assertions
      .filter(assertion => assertion.status === 'pass')
      .map(assertion => assertion.appId),
  );
  return appIds.map(appId => ({
    appId,
    status: covered.has(appId) ? 'pass' : 'fail',
    type,
  }));
}

/**
 * @param {Mode & {contract:Contract,projectDir:string,results:Result[]}} options
 */
function createRuntimeEvidence({
  artifactMode,
  contract,
  platform,
  projectDir,
  results,
}) {
  const verticalApps = (contract.apps ?? []).filter(
    app => app.kind === 'vertical',
  );
  const verticalIds = verticalApps.map(app => app.id);
  const allAppIds = (contract.apps ?? []).map(app => app.id);
  const liveApps = contract.apps.filter(
    app =>
      app.staticDelivery === undefined && app.surfaceProfile !== 'api-only',
  );
  const liveIds = liveApps.map(app => app.id);
  const apiIds = verticalApps
    .filter(app => app.surfaceProfile !== 'ui-only')
    .map(app => app.id);
  const producerIds = contract.apps
    .filter(isBrowserProducer)
    .map(app => app.id);
  const shellIds = contract.apps
    .filter(app => app.kind === 'shell' && isBrowserConsumer(app))
    .map(app => app.id);
  const staticApps = verticalApps.filter(app => app.staticDelivery);
  const staticIds = staticApps.map(app => app.id);
  const isolationIds = isolationAppIds(verticalApps, platform);
  const staticAssertions = staticApps.flatMap(app => {
    const observations = results
      .filter(result => result.appId === app.id)
      .flatMap(result => records(result.assertions, 'static observations'));
    return ['static-document', 'static-browser-document'].map(type => {
      const actual = observations.filter(item => item['type'] === type);
      const expected = app.staticDelivery?.documents ?? [];
      const matches =
        expected.length > 0 &&
        actual.length === expected.length &&
        expected.every((document, index) => {
          const item = actual[index];
          return (
            item?.['status'] === 'pass' &&
            Object.entries(document).every(
              ([key, value]) => item[key] === value,
            ) &&
            (type === 'static-document'
              ? item['statusCode'] === 200
              : typeof item['scriptCount'] === 'number' &&
                Number.isSafeInteger(item['scriptCount']) &&
                (document.hydrate
                  ? item['scriptCount'] > 0
                  : item['scriptCount'] === 0))
          );
        });
      return { appId: app.id, type, status: matches ? 'pass' : 'fail' };
    });
  });
  const ssrAssertions = resultAssertions(results, liveIds, [
    'ssr-route',
    'ui-marker-html',
    'no-js-ssr-ui-marker',
    'no-js-distributed-ssr-route',
    'no-js-shell-composition-boundary',
  ]);
  const ssr = dimensionEvidence({
    artifactMode,
    assertions: [
      ...ssrAssertions,
      ...requireAppCoverage(
        ssrAssertions.filter(item => item.type === 'ssr-route'),
        liveIds,
        'ssr-app-coverage',
      ),
    ],
    platform,
    verticalIds: liveApps
      .filter(app => app.kind === 'vertical')
      .map(app => app.id),
  });

  const browserMfAssertions = resultAssertions(results, allAppIds, [
    'mf-manifest',
    'mf-manifest-json',
    'shell-mf-network-evidence',
    'shell-hydration-dom-identity',
    'shell-composition-boundary',
  ]);
  const browserMf = dimensionEvidence({
    artifactMode,
    assertions: [
      ...browserMfAssertions,
      ...requireAppCoverage(
        browserMfAssertions.filter(
          assertion => assertion.type === 'mf-manifest',
        ),
        producerIds,
        'browser-mf-app-coverage',
      ),
      ...requireAppCoverage(
        browserMfAssertions.filter(
          item => item.type === 'shell-mf-network-evidence',
        ),
        shellIds,
        'browser-mf-shell-coverage',
      ),
    ],
    platform,
    verticalIds: verticalIds.filter(id => producerIds.includes(id)),
  });

  const apiAssertions = resultAssertions(results, apiIds, ['effect-readiness']);
  const api = dimensionEvidence({
    artifactMode,
    assertions: [
      ...apiAssertions,
      ...requireAppCoverage(apiAssertions, apiIds, 'api-app-coverage'),
    ],
    platform,
    verticalIds: apiIds,
  });

  const backendAssertions = resultAssertions(results, apiIds, [
    'backend-json-smoke',
    ...(platform === 'node' ? ['backend-federation-network'] : []),
  ]);
  const backendFederationAssertions =
    platform === 'node'
      ? backendAssertions.filter(
          assertion => assertion.type === 'backend-federation-network',
        )
      : backendAssertions;
  const backend = dimensionEvidence({
    artifactMode,
    assertions: [
      ...backendAssertions,
      ...requireAppCoverage(
        backendFederationAssertions,
        apiIds,
        'backend-app-coverage',
      ),
    ],
    platform,
    verticalIds: apiIds,
  });

  /** @param {string} dimension @param {string[]} ids */
  function verticalEvidence(dimension, ids) {
    const assertions = resultAssertions(results, ids, [dimension]);
    return dimensionEvidence({
      artifactMode,
      assertions: [
        ...assertions,
        ...requireAppCoverage(assertions, ids, `${dimension}-app-coverage`),
      ],
      platform,
      verticalIds: ids,
    });
  }

  const identityAssertions = [];
  const apps = [];
  for (const app of verticalApps) {
    try {
      const path = assertNonEmptyString(app.path, `${app.id} app path`);
      const identity = releaseIdentity(projectDir, { ...app, path }, platform);
      if (
        !isDeepStrictEqual(
          identity.surfaces.staticDocuments,
          app.staticDelivery,
        )
      )
        throw new Error(`${app.id} static delivery changed after binding`);
      apps.push(identity);
      identityAssertions.push({
        appId: app.id,
        envelopeDigest: identity.envelopeDigest,
        envelopePath: identity.envelopePath,
        status: 'pass',
        type: 'release-envelope',
      });
    } catch (error) {
      identityAssertions.push({
        appId: app.id,
        reason: error instanceof Error ? error.message : String(error),
        status: 'fail',
        type: 'release-envelope',
      });
    }
  }
  const releaseIdentityEvidence = {
    ...dimensionEvidence({
      artifactMode,
      assertions: identityAssertions,
      platform,
      verticalIds,
    }),
    apps,
  };

  return {
    ...(liveIds.length > 0 ? { ssr } : {}),
    ...(producerIds.length > 0 ||
    shellIds.length > 0 ||
    browserMfAssertions.length > 0
      ? { 'browser-mf': browserMf }
      : {}),
    ...(apiIds.length > 0
      ? {
          api,
          backend,
          'backend-driven-ui': verticalEvidence('backend-driven-ui', apiIds),
        }
      : {}),
    ...(isolationIds.length > 0
      ? {
          'failure-isolation': verticalEvidence(
            'failure-isolation',
            isolationIds,
          ),
        }
      : {}),
    ...(staticIds.length > 0
      ? {
          'static-documents': dimensionEvidence({
            artifactMode,
            assertions: staticAssertions,
            platform,
            verticalIds: staticIds,
          }),
        }
      : {}),
    'release-identity': releaseIdentityEvidence,
  };
}

export {
  assertWorkerdApiProofTarget,
  bindContractToExpectedReleaseIdentities,
  bindContractToReleaseIdentity,
  createRuntimeEvidence,
  readNodeBackendArtifactEvidence,
  releaseIdentity,
  verifyWorkerdResponse,
  verifyWorkerdRuntimeCorrelation,
};
