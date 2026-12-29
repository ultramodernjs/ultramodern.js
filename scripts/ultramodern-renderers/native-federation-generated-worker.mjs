import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOctaneWorkerFederationFixtures } from '../../tests/ultramodern-renderers/octane-federation-workers/fixtures.mjs';
import {
  authorGeneratedWorkerRoutes,
  generatedWorkerCoordinates,
  generatedWorkerDeploymentInput,
  generatedWorkerSharedCounter,
} from '../../tests/ultramodern-renderers/octane-federation-workers/generated.mjs';
import {
  readWorkerFixturePlan,
  runWorkerFixtureProof,
} from '../../tests/ultramodern-renderers/octane-federation-workers/proof.mjs';
import { claimPorts } from '../ultramodern-production-readiness/renderer-mf-lifecycle-proof/port-lease.mjs';
import {
  nativeFederationPackageRequests,
  nativeStartArchiveRequests,
} from './native-federation-inputs.mjs';
import {
  installPackedNativeFederationDependencies,
  packedI18nextRequest,
  readPackedNativeFederationContext,
  runPackedNativeFederationCommand,
  runPackedNativeFederationProof,
  verifyPackedNativeFederationDependencies,
  verifyPackedNativeFederationInputs,
} from './native-federation-packed.mjs';
import {
  buildCompiledWorkerApplications,
  preparePackedWorkerSource,
  verifyPackedWorkerProofEnvelope,
  verifyPackedWorkerProofResult,
} from './native-federation-worker.mjs';
import { verifyWorkerFederationModule } from './native-federation-workers.mjs';

/**
 * @import {WorkerApp,WorkerRemote} from '../../tests/ultramodern-renderers/octane-federation-workers/fixtures.mjs'
 * @typedef {typeof generatedWorkerCoordinates.host} Coordinate
 * @typedef {Coordinate & {renderer:string}} Descriptor
 * @typedef {{origins:string[], applications:(Descriptor & {buildIdentity:{renderer:string}})[], operations:{operation:string,warnings:unknown[],createdApps:Descriptor[]}[]}} Generation
 * @typedef {{id:string,services:import('../../tests/ultramodern-renderers/octane-federation-workers/generated.mjs').FragmentBinding[]}[]} WorkerServices
 * @typedef {{id:string,origin:string,publicPath:string,remoteEntry:string,assets:string[]}[]} Publications
 * @typedef {Awaited<ReturnType<typeof readPackedNativeFederationContext>>} PackedContext
 */

/** @param {string} filename */
const readJson = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));
/** @param {string} filename */
const digest = filename =>
  createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
const generatedScript = fileURLToPath(
  new URL(
    '../../tests/ultramodern-renderers/octane-federation-workers/generated.mjs',
    import.meta.url,
  ),
);

/** Validate the exact public operations and captured native build identities.
 * @param {Generation} generation */
export function verifyGeneratedWorkerGeneration(generation) {
  const coordinates = [
    generatedWorkerCoordinates.host,
    ...generatedWorkerCoordinates.remotes,
  ];
  assert.equal(generation.origins.length, coordinates.length);
  assert.equal(new Set(generation.origins).size, coordinates.length);
  for (const value of generation.origins) {
    const origin = new URL(value);
    assert.equal(origin.origin, value);
    assert.equal(origin.hostname, '127.0.0.1');
    assert.equal(origin.protocol, 'http:');
  }
  assert.equal(generation.applications.length, coordinates.length);
  assert.equal(generation.operations.length, coordinates.length);
  for (const [index, coordinate] of coordinates.entries()) {
    const app = generation.applications[index];
    const operation = generation.operations[index];
    assert(app && operation);
    assert.equal(operation.operation, index !== 0 ? 'vertical' : 'workspace');
    assert.deepEqual(operation.warnings, []);
    assert.equal(operation.createdApps.length, 1);
    for (const descriptor of [app, operation.createdApps[0]]) {
      assert(descriptor);
      /** @type {(keyof Coordinate)[]} */
      const keys = ['id', 'directory', 'moduleFederationName'];
      for (const key of keys)
        assert.equal(
          descriptor[key],
          coordinate[key],
          `Unexpected generated ${key}.`,
        );
      assert.equal(descriptor.renderer, 'octane');
    }
    assert.equal(app.buildIdentity.renderer, 'octane');
  }
  return true;
}

/** Check the compiler's remote publications against their actual public topology.
 * @param {Publications} publications @param {string[]} origins */
export function verifyGeneratedWorkerPublications(publications, origins) {
  assert.equal(origins.length, 3);
  assert.equal(publications.length, generatedWorkerCoordinates.remotes.length);
  for (const [
    index,
    coordinate,
  ] of generatedWorkerCoordinates.remotes.entries()) {
    const publication = publications[index];
    assert(publication);
    assert.equal(publication.id, coordinate.id);
    assert.equal(publication.origin, origins[index + 1]);
    const origin = new URL(publication.origin);
    assert.equal(origin.hostname, '127.0.0.1');
    assert.equal(origin.protocol, 'http:');
    assert.equal(new URL(publication.publicPath).origin, origin.origin);
    assert.equal(new URL(publication.remoteEntry).origin, origin.origin);
    assert(
      publication.assets.length > 0,
      'A compiled remote must publish client assets.',
    );
    for (const asset of publication.assets)
      assert.equal(new URL(asset).origin, origin.origin);
  }
  return true;
}

/** The real preset must produce one topology-owned binding per host remote.
 * @param {WorkerServices} applications */
export function verifyGeneratedWorkerServices(applications) {
  const coordinates = [
    generatedWorkerCoordinates.host,
    ...generatedWorkerCoordinates.remotes,
  ];
  assert.equal(applications.length, 3);
  for (const [index, app] of applications.entries()) {
    const coordinate = coordinates[index];
    assert(coordinate);
    assert.equal(app.id, coordinate.id);
    assert.equal(
      new Set(app.services.map(service => service.binding)).size,
      app.services.length,
      'Worker binding names must remain unique.',
    );
    const expected =
      index === 0
        ? generatedWorkerCoordinates.remotes
        : index === 1
          ? [generatedWorkerCoordinates.remotes[1]]
          : [];
    assert.equal(app.services.length, expected.length);
    for (const remote of expected) {
      assert(remote);
      const service = app.services.find(
        item => item.service === `proof-${remote.id}`,
      );
      assert(service, `Missing real Worker service for ${remote.id}.`);
      assert.equal(
        service.binding,
        `VERTICAL_${remote.id.replaceAll('-', '_').toUpperCase()}_WORKER`,
      );
      const exposed = service.fragments
        .map(fragment => fragment.expose)
        .toSorted();
      assert.deepEqual(
        exposed,
        index === 0 ? ['./Route', './Widget'] : ['./Widget'],
      );
      for (const fragment of service.fragments) {
        assert.equal(fragment.remote, remote.id);
        assert.equal(fragment.boundaryId, remote.moduleFederationName);
        assert.equal(
          fragment.path,
          `/{locale}/_mf/fragment/${fragment.expose.slice(2).toLowerCase()}`,
        );
      }
    }
  }
  return true;
}

/** Every receipt check is derived from actual generation or transport observations.
 * @param {Parameters<typeof verifyPackedWorkerProofResult>[0] & {generation:Generation & {workerServices:WorkerServices},publications:Publications}} result */
export function assertGeneratedWorkerResult(result) {
  const checks = verifyPackedWorkerProofResult(result);
  return {
    generatedPublicWorkspace:
      verifyGeneratedWorkerGeneration(result.generation) &&
      verifyGeneratedWorkerServices(result.generation.workerServices) &&
      verifyGeneratedWorkerPublications(
        result.publications,
        result.generation.origins,
      ),
    requestIsolation: checks.requestIsolation,
    ssrBeforeHydration: checks.ssrBeforeHydration,
    cancellation: checks.cancellation,
    boundedRecovery: checks.boundedRecovery,
    retainedHydration: checks.retainedHydration,
    nestedNativeContext: checks.nestedNativeContext,
    foreignAuthorityRejection: checks.foreignAuthorityRejection,
  };
}

/** @param {Omit<import('./native-federation-packed.mjs').NativeProofLaunch,'renderer'|'proofScript'> & {
 * receiptPath:string,binding:unknown,generatorConsumerRoot:string,browserDependencyRoot:string,browserExecutable:string,nativeInputs:import('./native-federation-packed.mjs').NativeInputs}} context */
export async function runPackedNativeFederationGeneratedWorkerProof(context) {
  const requests = nativeFederationPackageRequests(
    readJson(path.join(context.consumerRoot, 'package.json')),
  );
  nativeStartArchiveRequests(requests);
  verifyPackedNativeFederationInputs(
    context.consumerRoot,
    context.nativeInputs,
  );
  assert(context.receiptPath);
  assert(context.binding);
  assert(path.isAbsolute(context.receiptPath));
  assert(!fs.existsSync(context.receiptPath));
  const proofNonce = randomUUID();
  const evidenceDirectory = `${context.receiptPath}.proof-${proofNonce}`;
  const { OWNED_TEMP_DIR: owned } = process.env;
  assert(owned);
  const leaseRoot = fs.realpathSync(owned);
  const relative = path.relative(leaseRoot, evidenceDirectory);
  assert(
    relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative),
    'Generated Worker evidence must belong to the active release lease.',
  );
  const proofResultPath = path.join(evidenceDirectory, 'proof.json');
  const receiptRelative = path.relative(context.workDir, proofResultPath);
  assert(
    receiptRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(receiptRelative),
    'Persist generated Worker evidence outside the retired proof tree.',
  );
  fs.mkdirSync(evidenceDirectory, { mode: 0o700 });
  await runPackedNativeFederationProof({
    ...context,
    renderer: 'octane',
    proofScript: fileURLToPath(import.meta.url),
    contextExtras: {
      generatorConsumerRoot: context.generatorConsumerRoot,
      browserDependencyRoot: context.browserDependencyRoot,
      browserExecutable: context.browserExecutable,
      nativeInputs: context.nativeInputs,
      generatedWorkerResultPath: proofResultPath,
      proofEvidenceDirectory: evidenceDirectory,
      proofBinding: context.binding,
      proofNonce,
    },
    processWitnessPaths: [
      'generated-install-process.json',
      ...[0, 1, 2].flatMap(index =>
        ['build', 'deploy'].map(
          label => `worker-${index}-${label}-process.json`,
        ),
      ),
    ],
  });
  const envelope = readJson(proofResultPath);
  verifyPackedWorkerProofEnvelope(envelope, {
    binding: context.binding,
    nonce: proofNonce,
  });
  const checks = assertGeneratedWorkerResult(envelope.result);
  for (const evidence of envelope.evidence) {
    assert.equal(path.dirname(evidence.path), evidenceDirectory);
    assert.equal(digest(evidence.path), evidence.sha256);
  }
  const receipt = {
    status: 'passed',
    binding: context.binding,
    checks,
    evidence: [
      ...envelope.evidence,
      { path: proofResultPath, sha256: digest(proofResultPath) },
    ],
  };
  fs.writeFileSync(
    context.receiptPath,
    `${JSON.stringify(receipt, null, 2)}\n`,
    { flag: 'wx' },
  );
  return receipt;
}

/** @param {Parameters<typeof nativeFederationPackageRequests>[0]} manifest @param {Record<string,string>} packageRequests */
export function verifyGeneratedWorkerNativeRequests(manifest, packageRequests) {
  assert.deepEqual(
    nativeStartArchiveRequests(nativeFederationPackageRequests(manifest)),
    nativeStartArchiveRequests(packageRequests),
    'Public generator must emit the selected complete Native Start closure',
  );
}

/** @param {Pick<import('./native-federation-packed.mjs').ManifestContext,'packageRequests'|'release'|'cohort'>} context */
export function generatedWorkerDependencies(context) {
  nativeStartArchiveRequests(context.packageRequests);
  /** @type {Record<string,string>} */
  const dependencies = {};
  for (const name of [
    '@modern-js/ultramodern-app-tools',
    '@modern-js/renderer-octane',
    '@modern-js/renderer-core',
    '@modern-js/i18n-runtime-extensions',
    'octane',
  ]) {
    const artifact = context.cohort.artifacts.find(
      item => item.sourceName === name,
    );
    const request =
      artifact !== undefined
        ? `npm:${artifact.targetName}@${artifact.version}`
        : context.packageRequests[name];
    assert(request, `The installed source cohort must declare ${name}.`);
    assert(!/^(?:workspace:|link:|file:)/u.test(request));
    dependencies[name] = request;
  }
  return { ...dependencies, i18next: packedI18nextRequest(context) };
}

/** A public generator invocation and ordinary install, followed by real workerd.
 * @param {PackedContext} context @param {{signal:AbortSignal}} options */
export async function runGeneratedWorkerConsumer(context, { signal }) {
  assert(
    context.generatorConsumerRoot,
    'Generated Workers need the installed public generator consumer.',
  );
  assert(
    context.browserDependencyRoot,
    'Generated Workers need the owned browser provider.',
  );
  const generatorArtifact = context.cohort.artifacts.find(
    item => item.sourceName === '@modern-js/ultramodern-create',
  );
  assert(generatorArtifact);
  const generatorConsumerRoot = fs.realpathSync(context.generatorConsumerRoot);
  const request = createRequire(
    path.join(generatorConsumerRoot, 'package.json'),
  );
  const generator = verifyWorkerFederationModule({
    request,
    specifier: `${generatorArtifact.targetName}/ultramodern-workspace`,
    sourceName: generatorArtifact.sourceName,
    cohort: context.cohort,
    consumerRoot: generatorConsumerRoot,
  });
  const dependencies = generatedWorkerDependencies(context);
  // The three origins are compiled into the Worker bundles, so the ports stay
  // bound from here until the statement before compilation, and claimed until
  // this proof ends: the asset servers and bridges that bind them later can
  // never find them taken by a sibling proof.
  const portClaim = await claimPorts(3);
  try {
    return await runGeneratedWorkerOnClaimedPorts(context, {
      signal,
      portClaim,
      generatorArtifact,
      generator,
      generatorConsumerRoot,
      dependencies,
    });
  } finally {
    await portClaim.free();
  }
}

/** @param {PackedContext} context
 * @param {{signal:AbortSignal,portClaim:Awaited<ReturnType<typeof claimPorts>>,generatorArtifact:{targetName:string},generator:{directory:string},generatorConsumerRoot:string,dependencies:Record<string,string>}} options */
async function runGeneratedWorkerOnClaimedPorts(
  context,
  {
    signal,
    portClaim,
    generatorArtifact,
    generator,
    generatorConsumerRoot,
    dependencies,
  },
) {
  const origins = portClaim.ports.map(port => `http://127.0.0.1:${port}`);
  /** @param {Coordinate} remote @param {number} index */
  const binding = (remote, index) => ({
    binding: `VERTICAL_REMOTE_${index !== 0 ? 'B' : 'A'}_WORKER`,
    service: `proof-${remote.id}`,
    fragments: [
      {
        remote: remote.id,
        boundaryId: remote.moduleFederationName,
        expose: './Widget',
        path: '/{locale}/_mf/fragment/widget',
      },
    ],
  });
  const secondCoordinate = generatedWorkerCoordinates.remotes[1];
  assert(secondCoordinate);
  const services = {
    host: generatedWorkerCoordinates.remotes.map(binding),
    remoteA: [binding(secondCoordinate, 1)],
  };
  const workspaceRoot = path.join(context.workRoot, 'generated-workspace');
  const overlayRoot = path.join(context.workRoot, 'authored-worker-overlay');
  fs.mkdirSync(overlayRoot);
  fs.writeFileSync(
    path.join(overlayRoot, 'package.json'),
    JSON.stringify({
      name: 'authored-native-worker-consumer',
      version: '1.0.0',
      main: 'index.cjs',
    }),
  );
  // This is a normal public CodeSmith source-authoring overlay. It runs before
  // native config capture; it cannot mint identities or modify captured output.
  fs.writeFileSync(
    path.join(overlayRoot, 'index.cjs'),
    `module.exports = async context => { const { authorGeneratedWorkerApplication } = await import(${JSON.stringify(new URL('../../tests/ultramodern-renderers/octane-federation-workers/generated.mjs', import.meta.url).href)}); authorGeneratedWorkerApplication(context.config); };\n`,
  );
  const inputPath = path.join(context.workRoot, 'generation-input.json');
  const resultPath = path.join(context.workRoot, 'generation-result.json');
  fs.writeFileSync(
    inputPath,
    JSON.stringify({
      generatorConsumerRoot,
      generatorName: generatorArtifact.targetName,
      workspaceRoot,
      overlayRoot,
      origins,
      services,
      dependencies,
      resultPath,
      version: context.release.release.version,
      targetScope: context.release.targetScope,
    }),
  );
  await runPackedNativeFederationCommand(
    process.execPath,
    [generatedScript, inputPath],
    {
      witnessDirectory: path.join(context.workRoot, 'process-witnesses'),
      cwd: generatorConsumerRoot,
      env: { ...process.env, NODE_PATH: '' },
      log: path.join(context.workRoot, 'public-generation.log'),
      signal,
    },
  );
  /**
   * @typedef {{buildIdentity:{renderer:string}}} Built
   * @type {Omit<Generation,'applications'> & {applications:[WorkerApp & Built,WorkerRemote & Built,WorkerRemote & Built],workerServices?:WorkerServices}}
   */
  const generation = readJson(resultPath);
  verifyGeneratedWorkerGeneration(generation);
  for (const app of generation.applications)
    verifyGeneratedWorkerNativeRequests(
      readJson(path.join(workspaceRoot, app.directory, 'package.json')),
      context.packageRequests,
    );
  const topology = readJson(
    path.join(workspaceRoot, 'topology/reference-topology.json'),
  );
  const topologyApps = [topology.shell, ...topology.verticals];
  for (const [index, app] of generation.applications.entries()) {
    const actual = topologyApps.find(item => item.id === app.id);
    assert(actual?.cloudflare?.publicUrlEnv);
    process.env[actual.cloudflare.publicUrlEnv] = origins[index];
    if (index !== 0)
      process.env[`VERTICAL_REMOTE_${index === 1 ? 'A' : 'B'}_WORKER_NAME`] =
        `proof-${app.id}`;
  }
  await installPackedNativeFederationDependencies({
    directory: workspaceRoot,
    installerWitnessPath: path.join(
      context.workRoot,
      'generated-install-process.json',
    ),
    context,
    signal,
  });
  await runPackedNativeFederationCommand(
    context.pnpmExecutable,
    ['--filter', './packages/*', 'run', 'typecheck'],
    {
      witnessDirectory: path.join(context.workRoot, 'process-witnesses'),
      cwd: workspaceRoot,
      env: { ...process.env, NODE_PATH: '', NODE_ENV: 'production' },
      log: path.join(context.workRoot, 'generated-shared-typecheck.log'),
      signal,
    },
  );
  // Qualify the build against the generated sources and installed lockfile.
  const sourceRevision = await preparePackedWorkerSource({
    directory: workspaceRoot,
    context,
    signal,
  });
  const cohortNames = new Set(
    context.cohort.artifacts.flatMap(item => [
      item.sourceName,
      item.targetName,
    ]),
  );
  const applications = generation.applications.map((app, index) => {
    const appRoot = path.join(workspaceRoot, app.directory);
    const manifest = readJson(path.join(appRoot, 'package.json'));
    const requests = nativeFederationPackageRequests(manifest);
    const dependencyNames = Object.keys(requests).filter(
      name =>
        cohortNames.has(name) ||
        /^(?:@module-federation\/|@octanejs\/|@tanstack\/(?:router-core|start-storage-context|start-client-core|start-server-core)$|@effect\/tsgo$|tsrs$|octane$|i18next$|typescript$|@types\/node$)/u.test(
          name,
        ),
    );
    verifyPackedNativeFederationDependencies({
      appRoot,
      cohort: context.cohort,
      dependencyNames,
    });
    if (Object.keys(nativeStartArchiveRequests(requests)).length > 0)
      verifyPackedNativeFederationInputs(appRoot, context.nativeInputs);
    const origin = origins[index];
    assert(origin);
    return {
      role: index !== 0 ? 'remote' : 'host',
      ...(index !== 0 ? { remote: app.id } : {}),
      appRoot,
      origin,
      dependencyNames,
      buildRoot: path.join(appRoot, 'dist-cloudflare'),
      clientRoot: path.join(appRoot, 'dist-cloudflare'),
    };
  });
  generation.workerServices = applications.map((application, index) => {
    const app = generation.applications[index];
    assert(app);
    const appRequest = createRequire(
      path.join(application.appRoot, 'package.json'),
    );
    verifyWorkerFederationModule({
      request: appRequest,
      specifier: '@modern-js/ultramodern-app-tools',
      sourceName: '@modern-js/ultramodern-app-tools',
      cohort: context.cohort,
      consumerRoot: workspaceRoot,
    });
    const { presetUltramodernWorkspace } = appRequest(
      '@modern-js/ultramodern-app-tools',
    );
    const config = presetUltramodernWorkspace(
      {
        renderer: 'octane',
        server: { ssr: true },
        source: { mainEntryName: 'main' },
        deploy: generatedWorkerDeploymentInput(app, services),
      },
      {
        appId: app.id,
        from: pathToFileURL(path.join(application.appRoot, 'modern.config.ts')),
        deployTarget: 'cloudflare',
        environment: { ...process.env },
      },
    );
    const authored = authorGeneratedWorkerRoutes(
      config,
      index === 0 ? generatedWorkerCoordinates.remotes : [],
    );
    return { id: app.id, services: authored.deploy?.worker?.services ?? [] };
  });
  verifyGeneratedWorkerServices(generation.workerServices);
  await portClaim.release();
  const compiled = await buildCompiledWorkerApplications({
    applications,
    context,
    sourceDirectory: workspaceRoot,
    sourceRevision,
    signal,
  });
  const publications = compiled
    .filter(app => app.role === 'remote')
    .map(app => {
      assert(app.remote && app.manifestPath);
      const manifest = readJson(app.manifestPath);
      const publicPath = manifest.metaData.publicPath;
      const remoteEntry = manifest.metaData.remoteEntry;
      const assets = [
        ...new Set(
          [...(manifest.exposes ?? []), ...(manifest.shared ?? [])].flatMap(
            item =>
              ['js', 'css'].flatMap(kind =>
                ['sync', 'async'].flatMap(
                  mode => item.assets?.[kind]?.[mode] ?? [],
                ),
              ),
          ),
        ),
      ];
      return {
        id: app.remote,
        origin: app.origin,
        publicPath,
        remoteEntry: new URL(
          `${remoteEntry.path}${remoteEntry.name}`,
          publicPath,
        ).href,
        assets: assets.map(asset => new URL(asset, publicPath).href),
      };
    });
  verifyGeneratedWorkerPublications(publications, generation.origins);
  const [host, firstRemote, secondRemote] = generation.applications;
  assert(host && firstRemote && secondRemote);
  const fixtures = createOctaneWorkerFederationFixtures({
    host,
    sharedCounterPackage: undefined,
    remotes: [firstRemote, secondRemote],
    dependencies: {
      ...readJson(path.join(workspaceRoot, host.directory, 'package.json'))
        .dependencies,
      ...dependencies,
    },
    remoteOrigins: origins.slice(1),
    services: services.host,
    remoteServices: { 'remote-a': services.remoteA },
  });
  const planPath = path.join(context.workRoot, 'generated-worker-plan.json');
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      schemaVersion: 1,
      mode: 'packed',
      applications: compiled,
      routes: fixtures.routes,
      hops: fixtures.hops,
      sharedCounterPath: path.join(
        workspaceRoot,
        generatedWorkerSharedCounter.directory,
        generatedWorkerSharedCounter.source,
      ),
      generatorPackageRoot: generator.directory,
      generatorConsumerRoot,
      browserDependencyRoot: context.browserDependencyRoot,
      browserExecutable: context.browserExecutable,
    }),
  );
  const proof = await runWorkerFixtureProof(readWorkerFixturePlan(planPath), {
    signal,
  });
  assert(proof && 'requestDigests' in proof);
  const { requestDigests } = proof;
  assert(Array.isArray(requestDigests));
  const evidencePaths = [
    planPath,
    inputPath,
    resultPath,
    path.join(context.workRoot, 'public-generation.log'),
    path.join(context.workRoot, 'generated-install-process.json'),
    path.join(workspaceRoot, 'pnpm-lock.yaml'),
    path.join(workspaceRoot, 'pnpm-workspace.yaml'),
    ...[0, 1, 2].flatMap(index =>
      ['build', 'deploy'].map(label =>
        path.join(context.workRoot, `worker-${index}-${label}-process.json`),
      ),
    ),
    ...compiled.map(app => app.manifestPath),
    ...generation.applications.map(app =>
      path.join(workspaceRoot, app.directory, 'shared/ultramodern-build.json'),
    ),
    ...fs
      .readdirSync(path.join(context.workRoot, 'process-witnesses'))
      .map(name => path.join(context.workRoot, 'process-witnesses', name)),
  ];
  return {
    result: {
      ...proof,
      requestDigests,
      generation: { ...generation, workerServices: generation.workerServices },
      publications,
    },
    evidencePaths,
  };
}

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { ULTRAMODERN_MF_PACKED_CONTEXT: filename } = process.env;
  assert(
    filename,
    'Run the generated consumer through the authenticated packed harness.',
  );
  const input = readJson(filename);
  const context = await readPackedNativeFederationContext(filename, 'octane');
  const actualBinding = {
    sourceRevision: context.cohort.sourceRevision,
    releaseVersion: context.release.release.version,
    manifestSha256: context.cohort.manifestSha256,
    frameworkCohortDigest: context.cohort.cohortDigest,
  };
  assert.deepEqual(input.proofBinding, actualBinding);
  assert.match(input.proofNonce, /^[a-f0-9-]{36}$/u);
  const cancellation = new AbortController();
  /** @type {[string, () => void][]} */
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [
    signal,
    () =>
      cancellation.abort(
        new Error(`Generated Worker acceptance received ${signal}`),
      ),
  ]);
  for (const [signal, handler] of handlers) process.once(signal, handler);
  try {
    const { result, evidencePaths } = await runGeneratedWorkerConsumer(
      context,
      {
        signal: AbortSignal.any([
          cancellation.signal,
          AbortSignal.timeout(30 * 60_000),
        ]),
      },
    );
    assertGeneratedWorkerResult(result);
    const evidence = evidencePaths.map((filename, index) => {
      const source = fs.realpathSync(filename);
      const relative = path.relative(fs.realpathSync(context.workRoot), source);
      assert(
        relative !== '' &&
          !relative.startsWith('..') &&
          !path.isAbsolute(relative),
      );
      const copied = path.join(
        input.proofEvidenceDirectory,
        `${index}-${path.basename(filename)}`,
      );
      fs.copyFileSync(source, copied, fs.constants.COPYFILE_EXCL);
      return { path: copied, sha256: digest(copied), sourcePath: relative };
    });
    fs.writeFileSync(
      input.generatedWorkerResultPath,
      `${JSON.stringify({ schemaVersion: 1, binding: actualBinding, nonce: input.proofNonce, result, evidence }, null, 2)}\n`,
      { flag: 'wx' },
    );
    process.stdout.write(
      `${JSON.stringify({ generatedWorker: 'passed', operations: result.generation.operations.length })}\n`,
    );
  } finally {
    for (const [signal, handler] of handlers)
      process.removeListener(signal, handler);
  }
}
