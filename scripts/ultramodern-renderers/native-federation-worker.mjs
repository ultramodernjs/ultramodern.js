import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOctaneWorkerFederationFixtures } from '../../tests/ultramodern-renderers/octane-federation-workers/fixtures.mjs';
import {
  readWorkerFixturePlan,
  runWorkerFixtureProof,
} from '../../tests/ultramodern-renderers/octane-federation-workers/proof.mjs';
import { confinedPath } from '../lib/file-evidence.mjs';
import { claimPorts } from '../ultramodern-production-readiness/renderer-mf-lifecycle-proof/port-lease.mjs';
import { nativeStartArchiveRequests } from './native-federation-inputs.mjs';
import {
  installedBin,
  packedI18nextRequest,
  preparePackedNativeFederationWorkspace,
  readPackedNativeFederationContext,
  runPackedNativeFederationCommand,
  runPackedNativeFederationProof,
  verifyPackedNativeFederationDependencies,
  verifyPackedNativeFederationInputs,
} from './native-federation-packed.mjs';

/** @param {string} filename */
const readJson = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));
/** @param {string} filename */
const digest = filename =>
  createHash('sha256').update(fs.readFileSync(filename)).digest('hex');

const requiredFaults = [
  'unavailable',
  'headers-hang',
  'body-hang',
  'manifest-unavailable',
  'manifest-headers-hang',
  'manifest-body-hang',
  'foreign-manifest',
  'foreign-renderer',
  'foreign-request-authority',
  'foreign-response-authority',
  'foreign-native-publisher',
  'foreign-native-abi',
  'foreign-native-document',
  'foreign-native-boundary',
  'foreign-native-echo',
];

/** Only complete results from the original workerd/browser proof admit a receipt. */
/**
 * @typedef {{appId:string,pathname:string,language:string,greeting:string,match:unknown}} RouteContext
 * @typedef {{ssrBeforeHydration:boolean,exactNodeAdoption:boolean}} ConsumerProof
 * @typedef {{mode:string,positive:ConsumerProof[],concurrent:ConsumerProof[],requestDigests:string[],counterCompilations:unknown[],
 * routes:{adopted:boolean,nestedDisposed:boolean,observed:(RouteContext & {host:RouteContext})[]}[],
 * hops:{routes:unknown[],requests:{method:string,status?:number}[]}[],
 * faults:{mode:string,activeRequests:number,cancellations:number,proof:{browserRecovery:boolean,ssrElapsedMs:number},requests:{mode:string,method:string,mutation?:unknown}[]}[]}} WorkerProof
 * @param {WorkerProof} result */
export function verifyPackedWorkerProofResult(result) {
  assert.equal(result.mode, 'packed');
  assert.equal(result.positive.length, 2);
  assert.equal(result.concurrent.length, 4);
  assert(result.routes.length >= 3 && result.hops.length >= 1);
  assert.equal(result.counterCompilations.length, 3);
  const modes = result.faults.map(fault => fault.mode).toSorted();
  assert.deepEqual(modes, requiredFaults.toSorted());
  const consumers = [...result.positive, ...result.concurrent];
  const checks = {
    requestIsolation:
      result.requestDigests?.length >= 4 &&
      result.requestDigests.every(value => /^[a-f0-9]{64}$/u.test(value)) &&
      new Set(result.requestDigests).size === result.requestDigests.length,
    ssrBeforeHydration: consumers.every(
      proof => proof.ssrBeforeHydration === true,
    ),
    cancellation: result.faults
      .filter(fault => fault.mode.endsWith('-hang'))
      .every(fault => {
        const method = fault.mode.startsWith('manifest-') ? 'GET' : 'POST';
        const pending = fault.requests.filter(
          request => request.mode === fault.mode && request.method === method,
        );
        return (
          pending.length > 0 &&
          fault.cancellations === pending.length &&
          fault.activeRequests === 0
        );
      }),
    boundedRecovery: result.faults.every(
      fault =>
        fault.proof.browserRecovery === true &&
        fault.proof.ssrElapsedMs < 5000 &&
        fault.activeRequests === 0,
    ),
    retainedHydration: consumers.every(
      proof => proof.exactNodeAdoption === true,
    ),
    nestedNativeContext:
      result.routes.some(route => route.nestedDisposed === true) &&
      result.routes.every(
        route =>
          route.adopted === true &&
          route.observed.length > 0 &&
          route.observed.every(
            observation =>
              observation.appId === observation.host.appId &&
              observation.pathname === observation.host.pathname &&
              observation.language === observation.host.language &&
              observation.greeting === observation.host.greeting &&
              JSON.stringify(observation.match) ===
                JSON.stringify(observation.host.match),
          ),
      ) &&
      result.hops.every(
        hop =>
          hop.routes.length > 0 &&
          hop.requests.filter(
            request => request.method === 'POST' && request.status === 200,
          ).length >= hop.routes.length,
      ),
    foreignAuthorityRejection: result.faults
      .filter(fault => fault.mode.startsWith('foreign-'))
      .every(
        fault =>
          fault.proof.browserRecovery === true &&
          fault.requests.some(request => request.mutation),
      ),
  };
  for (const [check, passed] of Object.entries(checks))
    assert.equal(passed, true, `Worker proof did not establish ${check}.`);
  return checks;
}

/** Reject receipts from any other run or authenticated publication. */
/** @param {{schemaVersion:number,binding:unknown,nonce:string,evidence:unknown[],result:WorkerProof}} envelope @param {{binding:unknown,nonce:string}} expected */
export function verifyPackedWorkerProofEnvelope(envelope, { binding, nonce }) {
  assert.equal(envelope.schemaVersion, 1);
  assert.deepEqual(envelope.binding, binding);
  assert.equal(envelope.nonce, nonce);
  assert.match(nonce, /^[a-f0-9-]{36}$/u);
  assert(
    envelope.evidence.length >= 10,
    'Worker evidence must include the plan, process witnesses and installed locks.',
  );
  return verifyPackedWorkerProofResult(envelope.result);
}

/** Inspect genuine preset output, rejecting duplicate or missing service owners. */
/** @param {{role:string,remote?:string,wrangler:{services?:{binding:string,service:string}[]}}[]} applications @param {string[]} remoteNames */
export function verifyPrebuiltWorkerServices(applications, remoteNames) {
  const host = applications.find(application => application.role === 'host');
  const remotes = applications.filter(
    application => application.role === 'remote',
  );
  assert.equal(remotes.length, 2);
  assert(host);
  const expectedTargets = [remoteNames, remoteNames.slice(1), []];
  const evidence = [host, ...remotes].map((application, index) => {
    const targets = expectedTargets[index];
    assert(targets);
    const services = application.wrangler.services ?? [];
    assert.equal(services.length, targets.length);
    assert.equal(
      new Set(services.map(service => service.binding)).size,
      services.length,
    );
    assert.deepEqual(
      services.map(service => service.service).toSorted(),
      targets.toSorted(),
    );
    return { role: application.role, remote: application.remote, services };
  });
  return evidence;
}

/** Serve the compiler's genuine client publication while dependent apps build. */
/** @typedef {{appRoot:string,origin:string,role:string,dependencyNames:string[],remote?:string,clientRoot?:string,buildRoot?:string,outputRoot?:string,manifestPath?:string,wranglerPath?:string}} WorkerApplication
 * @param {WorkerApplication} application */
async function serveCompiledAssets(application) {
  const root =
    application.clientRoot ??
    application.buildRoot ??
    path.join(application.appRoot, 'dist-cloudflare');
  const origin = new URL(application.origin);
  assert.equal(origin.hostname, '127.0.0.1');
  assert.equal(origin.protocol, 'http:');
  const server = http.createServer((request, response) => {
    try {
      assert(request.method === 'GET' || request.method === 'HEAD');
      assert(request.url !== undefined);
      const url = new URL(request.url, application.origin);
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const filename = confinedPath(root, relative);
      assert(fs.statSync(filename).isFile());
      response.setHeader('access-control-allow-origin', '*');
      response.setHeader(
        'content-type',
        {
          '.json': 'application/json',
          '.js': 'text/javascript',
          '.mjs': 'text/javascript',
          '.css': 'text/css',
          '.wasm': 'application/wasm',
        }[path.extname(filename)] ?? 'application/octet-stream',
      );
      if (request.method === 'HEAD') response.end();
      else {
        const body = fs.createReadStream(filename);
        body.on('error', () => response.destroy());
        response.once('close', () => body.destroy());
        body.pipe(response);
      }
    } catch {
      response.writeHead(404);
      response.end('No emitted Worker asset');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(origin.port), origin.hostname, () =>
      resolve(undefined),
    );
  });
  return async () => {
    const closed = new Promise((resolve, reject) =>
      server.close(error =>
        error !== undefined ? reject(error) : resolve(undefined),
      ),
    );
    server.closeAllConnections();
    await closed;
  };
}

/** Carry the actual failed command output across the proof's workspace cleanup. */
/** @param {string} command @param {string[]} args @param {Parameters<typeof runPackedNativeFederationCommand>[2] & {log:string}} options */
export async function runWorkerCompilationCommand(command, args, options) {
  try {
    return await runPackedNativeFederationCommand(command, args, options);
  } catch (error) {
    let descriptor;
    let evidence;
    try {
      descriptor = fs.openSync(options.log, 'r');
      const size = fs.fstatSync(descriptor).size;
      const length = Math.min(size, 16 * 1024);
      const bytes = Buffer.alloc(length);
      const read = fs.readSync(descriptor, bytes, 0, length, size - length);
      evidence = `${size > length ? '[earlier output omitted]\n' : ''}${bytes.subarray(0, read).toString('utf8')}`;
    } catch (diagnosticError) {
      throw new AggregateError(
        [error, diagnosticError],
        `Worker command failed and its log could not be read: ${options.log}`,
      );
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    throw new Error(
      `Worker command failed: ${command} ${args.join(' ')}\nLog: ${options.log}\n${evidence}`,
      { cause: error },
    );
  }
}

const workerSourceEnvironment = () => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith('GIT_')) delete env[name];
  }
  return env;
};

/** @typedef {{directory:string,context:{workRoot:string},signal:AbortSignal}} SourceWorkspace
 * @param {string[]} args @param {SourceWorkspace & {label:string}} options */
async function runWorkerSourceGit(args, { directory, context, label, signal }) {
  const log = path.join(context.workRoot, `${label}.log`);
  await runWorkerCompilationCommand('git', args, {
    cwd: directory,
    env: workerSourceEnvironment(),
    log,
    witness: path.join(context.workRoot, `${label}-process.json`),
    signal,
  });
  return fs.readFileSync(log, 'utf8').trim();
}

/** The fixture's own committed sources, rather than the framework SHA, qualify deployment. */
/** @param {SourceWorkspace & {label:string,sourceRevision?:string}} options */
export async function assertPackedWorkerSource({
  directory,
  context,
  label,
  sourceRevision,
  signal,
}) {
  const options = { directory, context, signal };
  const revision = await runWorkerSourceGit(['rev-parse', 'HEAD'], {
    ...options,
    label: `${label}-revision`,
  });
  assert.match(revision, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
  if (sourceRevision !== undefined && sourceRevision.length > 0)
    assert.equal(revision, sourceRevision);
  const status = await runWorkerSourceGit(
    ['status', '--porcelain', '--untracked-files=all'],
    { ...options, label: `${label}-status` },
  );
  assert.equal(
    status,
    '',
    `Authored Worker sources changed after ${label}:\n${status}`,
  );
  fs.writeFileSync(
    path.join(context.workRoot, `${label}-result.json`),
    `${JSON.stringify({ sourceRevision: revision, status }, null, 2)}\n`,
    { flag: 'wx' },
  );
  return revision;
}

/** Commit the actual owned app sources and installed lockfile before a promotable build. */
/** @param {SourceWorkspace} options */
export async function preparePackedWorkerSource({
  directory,
  context,
  signal,
}) {
  const workspace = fs.realpathSync(directory);
  const owner = fs.realpathSync(context.workRoot);
  assert(workspace.startsWith(`${owner}${path.sep}`));
  const gitDirectory = path.join(workspace, '.git');
  if (fs.existsSync(gitDirectory)) {
    assert(
      fs.lstatSync(gitDirectory).isDirectory() &&
        fs.realpathSync(gitDirectory) === gitDirectory,
      'The Worker fixture must own its Git directory.',
    );
    const repository = await runWorkerSourceGit(
      ['rev-parse', '--show-toplevel', '--absolute-git-dir'],
      {
        directory: workspace,
        context,
        signal,
        label: 'source-git-owner',
      },
    );
    assert.deepEqual(
      repository.split('\n').map(directory => fs.realpathSync(directory)),
      [workspace, gitDirectory],
      'The Worker fixture must own its Git repository.',
    );
  }
  /** @type {[string,string[]][]} */
  const commands = [
    ['init', ['init', '--quiet']],
    ['add', ['add', '--all']],
    [
      'commit',
      [
        '-c',
        'user.name=UltraModern packed Worker fixture',
        '-c',
        'user.email=packed-worker-fixture@invalid',
        'commit',
        '--quiet',
        '-m',
        'Record actual authored Worker sources and installed lockfile',
      ],
    ],
  ];
  for (const [label, args] of commands)
    await runWorkerSourceGit(args, {
      directory: workspace,
      context,
      signal,
      label: `source-git-${label}`,
    });
  return assertPackedWorkerSource({
    directory: workspace,
    context,
    signal,
    label: 'source-git-commit',
  });
}

/** Compile actual installed apps; no fixture may substitute a fabricated output plan. */
/** @typedef {Awaited<ReturnType<typeof readPackedNativeFederationContext>>} PackedContext
 * @param {{applications:WorkerApplication[],context:PackedContext,sourceDirectory:string,sourceRevision:string,signal:AbortSignal}} options */
export async function buildCompiledWorkerApplications({
  applications,
  context,
  sourceDirectory,
  sourceRevision,
  signal,
}) {
  assert.equal(applications.filter(app => app.role === 'host').length, 1);
  assert.equal(applications.filter(app => app.role === 'remote').length, 2);
  const host = applications.find(app => app.role === 'host');
  assert(host);
  const ordered = [
    ...applications.filter(app => app.role === 'remote').toReversed(),
    host,
  ];
  const closeServers = [];
  /** @type {unknown[]} */
  const failures = [];
  try {
    for (const [index, application] of ordered.entries()) {
      signal?.throwIfAborted();
      verifyPackedNativeFederationDependencies({
        appRoot: application.appRoot,
        cohort: context.cohort,
        dependencyNames: application.dependencyNames,
        packageIdentities: context.packageIdentities,
      });
      /** @type {[string,string[]][]} */
      const commands = [
        ['build', ['build']],
        ['deploy', ['deploy', '--skip-build']],
      ];
      for (const [label, args] of commands) {
        await runWorkerCompilationCommand(
          process.execPath,
          [installedBin(application.appRoot), ...args],
          {
            witness: path.join(
              context.workRoot,
              `worker-${index}-${label}-process.json`,
            ),
            cwd: application.appRoot,
            env: {
              ...workerSourceEnvironment(),
              ULTRAMODERN_SOURCE_REVISION: '',
              NODE_PATH: '',
              NODE_ENV: 'production',
              PORT: new URL(application.origin).port,
            },
            log: path.join(context.workRoot, `worker-${index}-${label}.log`),
            signal,
          },
        );
        await assertPackedWorkerSource({
          directory: sourceDirectory,
          sourceRevision,
          context,
          signal,
          label: `worker-${index}-${label}-source`,
        });
      }
      if (application.role === 'remote')
        closeServers.push(await serveCompiledAssets(application));
    }
  } catch (error) {
    failures.push(error);
  } finally {
    for (const close of closeServers.reverse())
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
  }
  if (failures.length > 0)
    throw new AggregateError(failures, 'Installed Worker compilation failed.');
  return applications.map(application => {
    const buildRoot =
      application.buildRoot ??
      path.join(application.appRoot, 'dist-cloudflare');
    const outputRoot =
      application.outputRoot ??
      path.join(application.appRoot, '.output', 'cloudflare');
    return {
      ...application,
      buildRoot,
      clientRoot: application.clientRoot ?? buildRoot,
      outputRoot,
      manifestPath:
        application.manifestPath ?? path.join(buildRoot, 'mf-manifest.json'),
      wranglerPath:
        application.wranglerPath ?? path.join(outputRoot, 'wrangler.json'),
    };
  });
}

/** @param {string} directory @param {Record<string,string>} files */
function writeFiles(directory, files) {
  for (const [relative, content] of Object.entries(files)) {
    const filename = confinedPath(directory, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, content);
  }
}

/** Generate identities through the SDK; author deployment coordinates separately. */
/**
 * @typedef {{id:string,path:string,package:string,renderer:string,rendererIdentity:{appId:string},deliveryUnit:{packageName:string,buildMarker:string},moduleFederation:{name:string},rendererCapabilities:{workers:boolean},cloudflare:{target:string,assetsBinding:string,workerName:string}}} TopologyApp
 * @typedef {{modernVersion:string,enableTailwind:boolean,packageSource:{strategy:string,modernPackageVersion?:string,registry?:string|undefined,aliasScope?:string,aliasPackageNamePrefix?:string}}} WorkspaceOptions
 * @param {{sdk:{generateUltramodernWorkspace:(options:WorkspaceOptions & {targetDir:string,packageName:string,renderer:string,generateAgentFiles:boolean})=>Promise<unknown>,addUltramodernVertical:(options:WorkspaceOptions & {workspaceRoot:string,name:string,preset:string,renderer:string})=>Promise<unknown>},workspaceRoot:string,options:WorkspaceOptions}} params */
export async function generatePackedWorkerWorkspace({
  sdk,
  workspaceRoot,
  options,
}) {
  await sdk.generateUltramodernWorkspace({
    ...options,
    targetDir: workspaceRoot,
    packageName: 'packed-worker-federation',
    renderer: 'octane',
    generateAgentFiles: false,
  });
  for (const name of ['worker-a', 'worker-b'])
    await sdk.addUltramodernVertical({
      ...options,
      workspaceRoot,
      name,
      preset: 'ui-only',
      renderer: 'octane',
    });
  /** @type {{shell:TopologyApp,verticals:TopologyApp[]}} */
  const topology = readJson(
    path.join(workspaceRoot, 'topology/reference-topology.json'),
  );
  assert.equal(topology.verticals.length, 2);
  /** @param {TopologyApp} app */
  const descriptor = app => {
    const manifest = readJson(
      path.join(workspaceRoot, app.path, 'package.json'),
    );
    assert.equal(app.renderer, 'octane');
    assert.equal(manifest.modernjs?.appId, app.id);
    assert.equal(manifest.name, app.package);
    assert.equal(app.rendererIdentity?.appId, app.id);
    assert.equal(app.deliveryUnit?.packageName, manifest.name);
    return {
      id: app.id,
      directory: app.path,
      renderer: app.renderer,
      deliveryUnit: app.deliveryUnit,
      deployment: { workerName: app.id },
      moduleFederationName: app.moduleFederation.name,
      packageName: manifest.name,
      exposes: { './Widget': './src/components/Widget.tsx' },
      manifest: {
        name: manifest.name,
        version: manifest.version,
        modernjs: manifest.modernjs,
      },
    };
  };
  const host = descriptor(topology.shell);
  const remotes = topology.verticals.map(descriptor);
  assert(remotes[0] && remotes[1]);
  /** @param {ReturnType<typeof descriptor>} app */
  const service = app => ({
    binding: `REMOTE_${app.id.replace(/\W/gu, '_').toUpperCase()}`,
    service: app.deployment.workerName,
    fragments: [
      {
        remote: app.id,
        expose: './Widget',
        boundaryId: app.moduleFederationName,
        path: '/{locale}/_mf/fragment/widget',
      },
    ],
  });
  return {
    topology,
    host,
    remotes,
    services: remotes.map(service),
    remoteServices: { [remotes[0].id]: [service(remotes[1])] },
  };
}

/** Preserve the seed's exact native compiler peers in every authored app. */
/** @param {Omit<import('./native-federation-packed.mjs').ManifestContext,'packageRoots'>} context */
export function packedWorkerDependencies(context) {
  const { cohort, packageRequests } = context;
  const startRequests = nativeStartArchiveRequests(packageRequests);
  /** @type {Record<string,string>} */
  const dependencies = {};
  for (const name of [
    '@modern-js/ultramodern-app-tools',
    '@modern-js/renderer-core',
    '@modern-js/renderer-octane',
    '@modern-js/i18n-runtime-extensions',
    '@module-federation/enhanced',
    '@module-federation/node',
    'octane',
    '@octanejs/tanstack-router',
    '@octanejs/rspack-plugin',
    '@tsrx/oxc',
  ]) {
    const artifact = cohort.artifacts.find(value => value.sourceName === name);
    if (artifact !== undefined)
      dependencies[name] = `npm:${artifact.targetName}@${artifact.version}`;
    else {
      const request = packageRequests[name];
      assert(
        typeof request === 'string',
        `Installed Worker acceptance requires the consumer's declared ${name} pin.`,
      );
      dependencies[name] = request;
    }
  }
  dependencies['i18next'] = packedI18nextRequest(context);
  for (const name of ['@tanstack/router-core', ...Object.keys(startRequests)]) {
    const request = packageRequests[name];
    if (request !== undefined && request.length > 0)
      dependencies[name] = request;
  }
  return dependencies;
}

/** @typedef {{proofBinding:unknown,proofNonce:string,proofEvidenceDirectory:string,proofEvidencePath:string}} ProofInput
 * @param {PackedContext} context @param {ProofInput} input @param {AbortSignal} signal */
async function provePackedWorkers(context, input, signal) {
  const actualBinding = {
    sourceRevision: context.cohort.sourceRevision,
    releaseVersion: context.release.release.version,
    manifestSha256: context.cohort.manifestSha256,
    frameworkCohortDigest: context.cohort.cohortDigest,
  };
  assert.deepEqual(input.proofBinding, actualBinding);
  assert.match(input.proofNonce, /^[a-f0-9-]{36}$/u);
  const generatorRequire = createRequire(
    path.join(context.generatorConsumerRoot, 'package.json'),
  );
  verifyPackedNativeFederationDependencies({
    appRoot: context.generatorConsumerRoot,
    cohort: context.cohort,
  });
  const target = context.release.createPackage.targetName;
  const sdk = generatorRequire(`${target}/ultramodern-workspace`);
  const workspaceRoot = path.join(context.workRoot, 'workspace');
  const options = {
    modernVersion: context.release.release.version,
    enableTailwind: false,
    packageSource: {
      strategy: 'install',
      modernPackageVersion: context.release.release.version,
      registry: process.env['npm_config_registry'],
      aliasScope: context.release.targetScope,
      aliasPackageNamePrefix: 'modern-js-',
    },
  };
  const { host, remotes, services, remoteServices } =
    await generatePackedWorkerWorkspace({ sdk, workspaceRoot, options });
  // Each origin string is compiled into its Worker bundle, so these ports must
  // exist before the build. They stay bound until the statement before that
  // build and claimed until this proof ends: the asset servers and bridges
  // that bind them later can never find them taken by a sibling proof.
  const portClaim = await claimPorts([host, ...remotes].length);
  try {
    await provePackedWorkersOnClaimedPorts(context, input, signal, {
      portClaim,
      host,
      remotes,
      services,
      remoteServices,
      workspaceRoot,
      target,
      actualBinding,
    });
  } finally {
    await portClaim.free();
  }
}

/** @param {PackedContext} context @param {ProofInput} input @param {AbortSignal} signal @param {Omit<Awaited<ReturnType<typeof generatePackedWorkerWorkspace>>, "topology"> & {portClaim:Awaited<ReturnType<typeof claimPorts>>,workspaceRoot:string,target:string,actualBinding:ProofInput["proofBinding"]}} options */
async function provePackedWorkersOnClaimedPorts(
  context,
  input,
  signal,
  {
    portClaim,
    host,
    remotes,
    services,
    remoteServices,
    workspaceRoot,
    target,
    actualBinding,
  },
) {
  const origins = portClaim.ports.map(port => `http://127.0.0.1:${port}`);
  const dependencies = packedWorkerDependencies(context);
  const sharedPackageName = '@authored-worker/shared-counter';
  const fixture = createOctaneWorkerFederationFixtures({
    host,
    remotes,
    remoteOrigins: origins.slice(1),
    dependencies: { ...dependencies, [sharedPackageName]: 'workspace:*' },
    sharedCounterPackage: sharedPackageName,
    services,
    remoteServices,
    deploymentSource: 'authored',
  });
  const sharedPackage = {
    name: sharedPackageName,
    directory: path.join(workspaceRoot, 'shared'),
    files: fixture.shared,
  };
  for (const { app, files } of fixture.applications) {
    const appRoot = path.join(workspaceRoot, app.directory);
    // This row proves ordinary authored workspace apps. Public generation is separate.
    fs.rmSync(path.join(appRoot, 'src'), { recursive: true });
    writeFiles(appRoot, files);
  }
  const installedRoots = await preparePackedNativeFederationWorkspace({
    directory: workspaceRoot,
    applications: fixture.applications.map(({ app }) =>
      path.join(workspaceRoot, app.directory),
    ),
    sharedPackage,
    context,
    signal,
    installerWitnessPath: path.join(
      context.workRoot,
      'process-witnesses',
      '0.json',
    ),
  });
  const sourceRevision = await preparePackedWorkerSource({
    directory: workspaceRoot,
    context,
    signal,
  });
  const applications = [];
  for (const [index, { app }] of fixture.applications.entries()) {
    const appRoot = path.join(workspaceRoot, app.directory);
    // Load the renderer's real native compiler, including its optional parser peer,
    // from this freshly installed app before starting any Worker compilation.
    const rendererRequire = createRequire(
      fs.realpathSync(
        path.join(
          appRoot,
          'node_modules/@modern-js/renderer-octane/package.json',
        ),
      ),
    );
    assert.equal(
      typeof rendererRequire('@octanejs/rspack-plugin')
        .getOctaneRspackBuildInfo,
      'function',
    );
    const origin = origins[index];
    const installedRoot = installedRoots[index];
    assert(origin && installedRoot);
    applications.push({
      role: index === 0 ? 'host' : 'remote',
      ...(index !== 0 ? { remote: app.id } : {}),
      dependencyNames: Object.keys(installedRoot),
      appRoot,
      origin,
    });
  }
  await portClaim.release();
  const compiled = await buildCompiledWorkerApplications({
    applications,
    context,
    sourceDirectory: workspaceRoot,
    sourceRevision,
    signal,
  });
  const planPath = path.join(context.workRoot, 'compiled-worker-plan.json');
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      schemaVersion: 1,
      mode: 'packed',
      applications: compiled,
      routes: fixture.routes,
      hops: fixture.hops,
      sharedCounterPath: path.join(workspaceRoot, 'shared/Counter.tsx'),
      generatorPackageRoot: fs.realpathSync(
        path.join(context.generatorConsumerRoot, 'node_modules', target),
      ),
      generatorConsumerRoot: context.generatorConsumerRoot,
      browserDependencyRoot: context.browserDependencyRoot,
      browserExecutable: context.browserExecutable,
    }),
  );
  const plan = readWorkerFixturePlan(planPath);
  const workerServices = verifyPrebuiltWorkerServices(
    plan.applications,
    remotes.map(remote => remote.deployment.workerName),
  );
  const proof = await runWorkerFixtureProof(plan, { signal });
  assert(proof);
  const result = {
    ...proof,
    authoredSourceRevision: sourceRevision,
    workerServices,
  };
  const files = [
    planPath,
    path.join(context.workRoot, 'source-git-commit-result.json'),
    ...[0, 1, 2].flatMap(index =>
      ['build', 'deploy'].map(label =>
        path.join(context.workRoot, `worker-${index}-${label}-process.json`),
      ),
    ),
    path.join(workspaceRoot, 'pnpm-lock.yaml'),
    path.join(workspaceRoot, 'pnpm-workspace.yaml'),
    path.join(workspaceRoot, 'shared/package.json'),
    path.join(workspaceRoot, 'shared/Counter.tsx'),
    path.join(context.workRoot, 'process-witnesses', '0.json'),
  ];
  const evidence = files.map((filename, index) => {
    const copied = path.join(
      input.proofEvidenceDirectory,
      `${index}-${path.basename(filename)}`,
    );
    fs.copyFileSync(filename, copied, fs.constants.COPYFILE_EXCL);
    return {
      path: copied,
      sha256: digest(copied),
      sourcePath: path.relative(context.workRoot, filename),
    };
  });
  fs.writeFileSync(
    input.proofEvidencePath,
    `${JSON.stringify({ schemaVersion: 1, binding: actualBinding, nonce: input.proofNonce, result, evidence }, null, 2)}\n`,
    { flag: 'wx' },
  );
}

/** Preserve the exact authenticated native archive inputs across the child boundary. */
/** @template {{nativeInputs:import('./native-federation-packed.mjs').NativeInputs}} T @param {T} context */
export function packedWorkerProofContext(context) {
  assert(
    context.nativeInputs,
    'Packed Worker proof requires authenticated native archives',
  );
  for (const name of [
    'octane',
    '@octanejs/tanstack-router',
    '@octanejs/rspack-plugin',
    '@tanstack/router-core',
  ])
    assert(
      context.nativeInputs[name],
      `Packed Worker proof is missing native archive ${name}`,
    );
  return { ...context };
}

/** The original proof and all process cleanup must pass before an acceptance receipt exists.
 * @param {(import('./native-federation-packed.mjs').NativeProofLaunch & {
 *   receiptPath: string, binding: unknown, generatorConsumerRoot: string,
 *   browserDependencyRoot: string, browserExecutable: string, nativeInputs: import('./native-federation-packed.mjs').NativeInputs
 * }) | {renderer: 'octane'}} launch
 */
export async function runPackedNativeFederationWorkerProof(launch) {
  assert.equal(launch.renderer, 'octane');
  assert(
    'nativeInputs' in launch,
    'Packed Worker proof requires authenticated native archives',
  );
  const {
    receiptPath,
    binding,
    generatorConsumerRoot,
    browserDependencyRoot,
    browserExecutable,
    nativeInputs,
    ...options
  } = launch;
  const nativeContext = packedWorkerProofContext({ nativeInputs });
  verifyPackedNativeFederationInputs(options.consumerRoot, nativeInputs);
  assert(
    receiptPath && binding,
    'Worker acceptance needs its release receipt binding.',
  );
  const proofNonce = randomUUID();
  const proofEvidenceDirectory = `${receiptPath}.proof-${proofNonce}`;
  assert(
    !fs.existsSync(receiptPath),
    'Worker acceptance receipt already exists.',
  );
  const ownedTemp = process.env['OWNED_TEMP_DIR'];
  assert(ownedTemp);
  const leaseRoot = fs.realpathSync(ownedTemp);
  const relativeEvidence = path.relative(leaseRoot, proofEvidenceDirectory);
  assert(
    relativeEvidence &&
      !relativeEvidence.startsWith('..') &&
      !path.isAbsolute(relativeEvidence),
    'Worker evidence must belong to the active release lease.',
  );
  const proofEvidencePath = path.join(proofEvidenceDirectory, 'proof.json');
  assert(
    !path
      .resolve(proofEvidencePath)
      .startsWith(`${path.resolve(options.workDir)}${path.sep}`),
  );
  fs.mkdirSync(proofEvidenceDirectory, { mode: 0o700 });
  await runPackedNativeFederationProof({
    ...options,
    proofScript: fileURLToPath(import.meta.url),
    contextExtras: {
      ...nativeContext,
      generatorConsumerRoot,
      browserDependencyRoot,
      browserExecutable,
      proofEvidencePath,
      proofEvidenceDirectory,
      proofBinding: binding,
      proofNonce,
    },
    processWitnessPaths: [
      ...[0, 1, 2].flatMap(index =>
        ['build', 'deploy'].map(
          label => `worker-${index}-${label}-process.json`,
        ),
      ),
    ],
  });
  const envelope = readJson(proofEvidencePath);
  const checks = verifyPackedWorkerProofEnvelope(envelope, {
    binding,
    nonce: proofNonce,
  });
  for (const evidence of envelope.evidence) {
    assert.equal(path.dirname(evidence.path), proofEvidenceDirectory);
    assert.equal(digest(evidence.path), evidence.sha256);
  }
  const receipt = {
    status: 'passed',
    binding,
    checks,
    evidence: [
      ...envelope.evidence,
      { path: proofEvidencePath, sha256: digest(proofEvidencePath) },
    ],
  };
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, {
    flag: 'wx',
  });
  return receipt;
}

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const filename = process.env['ULTRAMODERN_MF_PACKED_CONTEXT'];
  assert(
    filename,
    'Worker acceptance requires an authenticated installed cohort.',
  );
  const input = readJson(filename);
  const context = await readPackedNativeFederationContext(filename, 'octane');
  const controller = new AbortController();
  /** @type {[string,()=>void][]} */
  const interrupts = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(event => [
    event,
    () =>
      controller.abort(new Error(`Worker acceptance interrupted by ${event}`)),
  ]);
  for (const [event, handler] of interrupts) process.once(event, handler);
  try {
    await provePackedWorkers(context, input, controller.signal);
  } finally {
    for (const [event, handler] of interrupts)
      process.removeListener(event, handler);
  }
}
