const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const sidecarRecipes = require('../../../ultramodern-supply/sidecars.json');
/** @param {string} id */
function requiredRecipe(id) {
  const recipe = sidecarRecipes.find(item => item.id === id);
  assert.ok(recipe, `Missing sidecar recipe: ${id}`);
  return recipe;
}
const manifestProducerRecipe = requiredRecipe('mf-rspack');
const runtimeRecipe = requiredRecipe('mf-runtime');

const generatorRequire = createRequire(
  path.resolve(
    __dirname,
    '../../../../packages/toolkit/ultramodern-create/package.json',
  ),
);
const {
  createUltramodernBuildArtifact,
  DELIVERY_UNIT_DEPLOY_PROFILE,
  DELIVERY_UNIT_KIND,
  DELIVERY_UNIT_SCHEMA_VERSION,
  deliveryUnitContractBlock,
  stampUltramodernBuildArtifactIdentity,
} = generatorRequire('@modern-js/backend-federation-contracts');

/** @type {typeof import('../../browser-smoke/contract.mjs')} */
let contractModule;
/** @type {typeof import('../../browser-smoke/runtime-evidence.mjs')} */
let runtimeEvidenceModule;
/** @type {typeof import('../../browser-smoke/http-validate.mjs')} */
let httpValidateModule;
/** @type {typeof import('../../run-browser-smoke.mjs')} */
let runBrowserSmokeModule;
/** @type {typeof import('../../published-create-proof/acceptance-assertions.mjs')} */
let acceptanceAssertionsModule;
/** @type {typeof import('../../browser-smoke/backend-evidence.mjs')} */
let backendEvidenceModule;
/** @type {typeof import('../../browser-smoke/browser-validate.mjs')} */
let browserValidateModule;
/** @type {typeof import('../../browser-smoke/backend-proof-contract.mjs')} */
let backendProofContractModule;

test.before(async () => {
  contractModule = await import('../../browser-smoke/contract.mjs');
  runtimeEvidenceModule = await import(
    '../../browser-smoke/runtime-evidence.mjs'
  );
  httpValidateModule = await import('../../browser-smoke/http-validate.mjs');
  runBrowserSmokeModule = await import('../../run-browser-smoke.mjs');
  acceptanceAssertionsModule = await import(
    '../../published-create-proof/acceptance-assertions.mjs'
  );
  backendEvidenceModule = await import(
    '../../browser-smoke/backend-evidence.mjs'
  );
  browserValidateModule = await import(
    '../../browser-smoke/browser-validate.mjs'
  );
  backendProofContractModule = await import(
    '../../browser-smoke/backend-proof-contract.mjs'
  );
});

function tempRoot() {
  return fs.realpathSync(
    fs.mkdtempSync(
      path.join(
        process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(),
        'ultramodern-browser-smoke-',
      ),
    ),
  );
}

/**
 * @param {string} appId
 * @param {string} version
 * @param {string} buildMarker
 */
function deliveryRecord(appId, version, buildMarker) {
  return {
    appId,
    deployProfile: DELIVERY_UNIT_DEPLOY_PROFILE,
    kind: DELIVERY_UNIT_KIND,
    schemaVersion: DELIVERY_UNIT_SCHEMA_VERSION,
    packageName: `@fixture/${appId}`,
    unitId: `@fixture/root/${appId}`,
    sourceRevision: 'workspace',
    version,
    buildMarker,
  };
}

/**
 * @param {string} appId
 * @param {string} version
 * @param {string} buildMarker
 */
function stampedBlock(appId, version, buildMarker) {
  return deliveryUnitContractBlock(deliveryRecord(appId, version, buildMarker));
}

/**
 * @param {string} root
 * @param {string} relative
 * @param {unknown} value
 */
function writeJson(root, relative, value) {
  const filename = path.join(root, relative);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, JSON.stringify(value));
}

/** @typedef {{id:string, kind:string, path:string, renderer:string, deliveryUnit:{version:string, buildMarker:string}, surfaceProfile?:string, api?:{prefix:string, stem:string, protocol?:string}}} FixtureApp */
/**
 * @param {string} root
 * @param {FixtureApp} app
 * @param {string} sourceRevision
 * @param {string} buildMarker
 */
function writeBuiltApp(
  root,
  app,
  sourceRevision,
  buildMarker,
  platform = 'node',
) {
  const output = platform === 'workerd' ? '.output/cloudflare' : '.output/node';
  const appRoot = path.join(root, app.path);
  const sdkDirectory = path.resolve(
    __dirname,
    '../../../../packages/solutions/ultramodern-app-tools',
  );
  const dependency = path.join(
    appRoot,
    'node_modules/@modern-js/ultramodern-app-tools',
  );
  fs.mkdirSync(path.dirname(dependency), { recursive: true });
  if (!fs.existsSync(dependency))
    fs.symlinkSync(sdkDirectory, dependency, 'dir');
  const sdkEntry = createRequire(path.join(appRoot, 'package.json')).resolve(
    '@modern-js/ultramodern-app-tools',
  );
  const ownerRequire = createRequire(sdkEntry);
  const sdk = ownerRequire(sdkEntry);
  const record = deliveryRecord(
    app.id,
    app.deliveryUnit.version,
    app.deliveryUnit.buildMarker,
  );
  if (app.surfaceProfile === 'api-only') {
    const source = createUltramodernBuildArtifact(record);
    const { createUltramodernReleaseBuildMarker } = ownerRequire(
      '@modern-js/app-tools-extensions/release-identity',
    );
    const finalized = stampUltramodernBuildArtifactIdentity(source, {
      buildMarker: createUltramodernReleaseBuildMarker({
        generationBuildMarker: record.buildMarker,
        sourceRevision,
        unitId: record.unitId,
      }),
      sourceRevision,
    });
    writeJson(appRoot, 'shared/ultramodern-build.json', source);
    writeJson(
      appRoot,
      `${output}/${platform === 'workerd' ? 'public/' : ''}ultramodern-build.json`,
      finalized,
    );
    return { appRoot, source, finalized, ownerRequire };
  }
  const profile = sdk.resolveRendererProfile(app.renderer);
  const { renderer, protocolVersion, compiler, hydration, router } = profile;
  const provider = {
    framework: renderer === 'react' ? 'react-router' : renderer,
    ...router,
  };
  const routerBindings = {
    main: {
      owner: `@fixture/${renderer}-router-owner`,
      evidence: 'owned-default',
      defaultProvider: provider,
      providers: [provider],
    },
  };
  const rendererIdentity = {
    renderer,
    protocolVersion,
    appId: app.id,
    entryName: 'main',
    buildId: buildMarker,
  };
  const rendererProfile = {
    renderer,
    protocolVersion,
    compiler,
    hydration,
    router,
  };
  const source = createUltramodernBuildArtifact(record, {
    ui: {
      identity: { ...rendererIdentity, buildId: record.buildMarker },
      profile: rendererProfile,
      routerBindings,
    },
  });
  // Finalized manifest fixture, not a claim that this unit test ran a compiler.
  const manifest = sdk.validateRendererBuildManifest(
    {
      schema: 'ultramodern-renderer-build',
      version: 2,
      renderer,
      profile,
      routerBindings,
      buildId: buildMarker,
      sourceRevision,
      entries: { main: rendererIdentity },
    },
    profile,
  );
  const { stampFinalizedRendererBuildArtifact } = ownerRequire(
    '@modern-js/app-tools-extensions/release-envelope/renderer-output-stamp',
  );
  const finalized = stampFinalizedRendererBuildArtifact(
    source,
    {
      buildMarker,
      sourceRevision,
      ui: { rendererIdentity, rendererProfile, routerBindings },
    },
    {
      appDirectory: appRoot,
      distDirectory: path.join(appRoot, output),
      entrypoints: [{ entryName: 'main', isMainEntry: true }],
    },
  );
  writeJson(appRoot, 'shared/ultramodern-build.json', source);
  writeJson(
    appRoot,
    `${output}/${platform === 'workerd' ? 'server/' : ''}renderer-build.json`,
    manifest,
  );
  if (app.kind !== 'shell')
    writeJson(
      appRoot,
      `${output}/${platform === 'workerd' ? 'public/' : ''}ultramodern-build.json`,
      finalized,
    );
  return { appRoot, source, finalized, manifest, ownerRequire };
}

/**
 * @param {string} root
 * @param {string} renderer
 * @param {string} version
 * @param {string} buildMarker
 */
function writeStampedShell(root, renderer, version, buildMarker) {
  const topology = {
    /** @type {FixtureApp & {package:string}} */
    shell: {
      id: 'shell',
      kind: 'shell',
      path: 'apps/shell',
      package: '@fixture/shell',
      renderer,
      deliveryUnit: stampedBlock('shell', version, buildMarker),
    },
    verticals: [],
  };
  for (const [relative, value] of [
    ['package.json', { name: '@fixture/root' }],
    [
      'apps/shell/package.json',
      {
        name: '@fixture/shell',
        version,
        devDependencies: { '@modern-js/ultramodern-app-tools': 'workspace:*' },
      },
    ],
    ['topology/reference-topology.json', topology],
    ['topology/local-overlays/development.json', { ports: { shell: 4100 } }],
  ]) {
    assert.ok(typeof relative === 'string');
    const filename = path.join(root, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, JSON.stringify(value));
  }
  return topology;
}

/** @type {[string, [string,string]][]} */
const rendererStamps = [
  ['react', ['d4fd0d4b2cf41285', '3147bf6cfd2d1e34']],
  ['solid', ['0aafabca82637866', '81cf44c0986972c5']],
  ['octane', ['e100cf585da1e1ac', 'fbc7c05363280d9e']],
];
for (const [renderer, stamps] of rendererStamps) {
  test(`browser smoke retains stamped ${renderer} identity across source and release versions`, t => {
    const { readSmokeContract } = contractModule;
    const { bindContractToExpectedReleaseIdentities } = runtimeEvidenceModule;
    const root = tempRoot();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [index, version] of ['0.2.0', '1.4.0'].entries()) {
      const sourceRevision = (index === 0 ? 'a' : 'b').repeat(40);
      // This adapter consumes stamps; renderer/version hashing belongs to the
      // generator and must not be reconstructed by the smoke tool.
      const stamp = stamps[index];
      assert.ok(stamp);
      const topology = writeStampedShell(root, renderer, version, stamp);
      const compiledMarker = (index === 0 ? 'f' : '1').repeat(64);
      const { finalized } = writeBuiltApp(
        root,
        topology.shell,
        sourceRevision,
        compiledMarker,
      );
      const { contract } = readSmokeContract(root);
      assert.ok(contract.apps[0]);
      assert.equal(
        Object.hasOwn(contract.apps[0].deliveryUnit, 'appId'),
        false,
      );
      assert.equal(contract.apps[0].marker.appId, 'shell');
      assert.equal(contract.apps[0].marker.build, stamp);
      assert.equal(contract.apps[0].deliveryUnit.buildMarker, stamp);
      assert.equal(contract.apps[0].deliveryUnit.version, version);
      const released = bindContractToExpectedReleaseIdentities({
        contract,
        expectedSourceRevisions: { shell: sourceRevision },
        platform: 'node',
        projectDir: root,
      });
      assert.equal(released.apps[0].deliveryUnit.buildMarker, stamp);
      assert.equal(released.apps[0].marker.releaseVersion, version);
      assert.equal(released.apps[0].marker.sourceRevision, sourceRevision);
      assert.equal(
        released.apps[0].marker.build,
        finalized.deliveryUnit.buildMarker,
      );
      assert.equal(released.apps[0].marker.build, compiledMarker);
      assert.notEqual(released.apps[0].marker.build, stamp);
      assert.equal(contract.apps[0].marker.build, stamp);
      assert.throws(
        () =>
          bindContractToExpectedReleaseIdentities({
            contract: {
              ...contract,
              apps: [
                { ...contract.apps[0], marker: { build: 'stale-marker' } },
              ],
            },
            expectedSourceRevisions: { shell: sourceRevision },
            platform: 'node',
            projectDir: root,
          }),
        /generated smoke marker differs from its delivery-unit build marker/u,
      );
    }
  });
}

/** @type {[string, (built:ReturnType<typeof writeBuiltApp>)=>void, RegExp][]} */
const shellChanges = [
  [
    'foreign source revision',
    built => {
      built.manifest.sourceRevision = 'b'.repeat(40);
    },
    /finalized renderer provenance conflicts/u,
  ],
  [
    'foreign installed profile',
    built => {
      built.manifest.profile.compiler.version = '999.0.0';
    },
    /different react renderer profile/u,
  ],
  [
    'foreign router ownership',
    built => {
      built.manifest.routerBindings.main.owner = '@foreign/router-owner';
    },
    /captured application profile or router bindings/u,
  ],
  [
    'foreign primary entry',
    built => {
      built.manifest.entries = {
        other: { ...built.manifest.entries.main, entryName: 'other' },
      };
      built.manifest.routerBindings = {
        other: built.manifest.routerBindings.main,
      };
    },
    /no configured primary entry/u,
  ],
  [
    'foreign app identity',
    built => {
      built.manifest.entries.main.appId = 'another-app';
    },
    /finalized renderer provenance conflicts/u,
  ],
  [
    'extra entry',
    built => {
      built.manifest.entries.other = {
        ...built.manifest.entries.main,
        entryName: 'other',
      };
      built.manifest.routerBindings.other = structuredClone(
        built.manifest.routerBindings.main,
      );
    },
    /captured application profile or router bindings/u,
  ],
];
for (const [label, change, expected] of shellChanges) {
  test(`browser smoke rejects finalized shell ${label}`, t => {
    const { readSmokeContract } = contractModule;
    const { bindContractToExpectedReleaseIdentities } = runtimeEvidenceModule;
    const root = tempRoot();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const topology = writeStampedShell(
      root,
      'react',
      '0.2.0',
      'shell-generation',
    );
    const built = writeBuiltApp(
      root,
      topology.shell,
      'a'.repeat(40),
      'f'.repeat(64),
    );
    built.manifest = structuredClone(built.manifest);
    change(built);
    writeJson(
      built.appRoot,
      '.output/node/renderer-build.json',
      built.manifest,
    );
    assert.throws(
      () =>
        bindContractToExpectedReleaseIdentities({
          contract: readSmokeContract(root).contract,
          expectedSourceRevisions: { shell: 'a'.repeat(40) },
          platform: 'node',
          projectDir: root,
        }),
      expected,
    );
  });
}

test('browser smoke compares executed shell SSR with its coherent finalized compiler marker', t => {
  const { readSmokeContract } = contractModule;
  const { bindContractToExpectedReleaseIdentities } = runtimeEvidenceModule;
  const { validateHttpTarget } = httpValidateModule;
  const { createSmokeTargets } = runBrowserSmokeModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const topology = writeStampedShell(
    root,
    'react',
    '0.2.0',
    'shell-generation',
  );
  const built = writeBuiltApp(
    root,
    topology.shell,
    'a'.repeat(40),
    'f'.repeat(64),
  );
  const manifest = structuredClone(built.manifest);
  manifest.buildId = '0'.repeat(64);
  manifest.entries.main.buildId = manifest.buildId;
  writeJson(built.appRoot, '.output/node/renderer-build.json', manifest);
  const contract = bindContractToExpectedReleaseIdentities({
    contract: readSmokeContract(root).contract,
    expectedSourceRevisions: { shell: 'a'.repeat(40) },
    platform: 'node',
    projectDir: root,
  });
  assert.equal(contract.apps[0].marker.build, manifest.buildId);
  const [target] = createSmokeTargets(contract).targets;
  assert.ok(target);
  return assert.rejects(
    () =>
      validateHttpTarget(target, {
        fetchImpl: async () =>
          new Response(html({ marker: built.manifest.buildId })),
      }),
    /shell SSR UI marker mismatch/u,
  );
});

/**
 * @param {string} root
 * @param {{apiOnly?:boolean, uiOnly?:boolean, shell?:boolean, producer?:boolean, consumer?:boolean, marker?:string, sourceRevision?:string, platform?:string, pluginVersion?:string, runtimeVersion?:string}} [options]
 */
async function writeVerticalRelease(
  root,
  {
    apiOnly = false,
    uiOnly = false,
    shell = uiOnly,
    producer = !apiOnly && !uiOnly,
    consumer = false,
    marker,
    sourceRevision = 'a'.repeat(40),
    platform = 'node',
    pluginVersion = manifestProducerRecipe.upstream.version,
    runtimeVersion = runtimeRecipe.fork.version,
  } = {},
) {
  /** @type {FixtureApp & {moduleFederation?:{exposes?:string[],verticalRefs?:string[]},marker:{appId:string,build:string}}} */
  const app = {
    id: 'inventory',
    kind: shell ? 'shell' : 'vertical',
    moduleFederation: {
      ...(producer ? { exposes: ['./Widget'] } : {}),
      ...(consumer ? { verticalRefs: ['catalog'] } : {}),
    },
    path: 'verticals/inventory',
    renderer: 'react',
    ...(apiOnly ? { surfaceProfile: 'api-only' } : {}),
    ...(uiOnly ? { surfaceProfile: 'ui-only' } : {}),
    deliveryUnit: stampedBlock('inventory', '0.3.0', 'inventory-generation'),
    marker: { appId: 'inventory', build: 'inventory-generation' },
  };
  writeJson(root, 'package.json', { name: '@fixture/root' });
  writeJson(root, `${app.path}/package.json`, {
    name: '@fixture/inventory',
    version: '0.3.0',
    dependencies: {
      '@module-federation/runtime': `npm:@bleedingdev/mf-runtime@${runtimeVersion}`,
    },
    devDependencies: { '@modern-js/ultramodern-app-tools': 'workspace:*' },
  });
  const producerRoot = `${app.path}/node_modules/@module-federation/modern-js-v3`;
  writeJson(root, `${producerRoot}/package.json`, {
    name: '@module-federation/modern-js-v3',
    version: requiredRecipe('mf-modern-js-v3').upstream.version,

    main: 'index.js',
  });
  fs.writeFileSync(path.join(root, producerRoot, 'index.js'), '');
  const enhancedRoot = `${producerRoot}/node_modules/@module-federation/enhanced`;
  writeJson(root, `${enhancedRoot}/package.json`, {
    name: '@module-federation/enhanced',
    version: requiredRecipe('mf-enhanced').upstream.version,

    exports: { './rspack': './rspack.js' },
  });
  fs.writeFileSync(path.join(root, enhancedRoot, 'rspack.js'), '');
  const rspackRoot = `${enhancedRoot}/node_modules/@module-federation/rspack`;
  writeJson(root, `${rspackRoot}/package.json`, {
    name: '@module-federation/rspack',
    version: manifestProducerRecipe.upstream.version,
    exports: { './plugin': './plugin.js' },
  });
  fs.writeFileSync(path.join(root, rspackRoot, 'plugin.js'), '');
  const built = writeBuiltApp(
    root,
    app,
    sourceRevision,
    'f'.repeat(64),
    platform,
  );
  const finalized =
    marker !== undefined
      ? stampUltramodernBuildArtifactIdentity(built.finalized, {
          buildMarker: marker,
          sourceRevision,
        })
      : built.finalized;
  const workerd = platform === 'workerd';
  const outputRoot = path.join(
    built.appRoot,
    '.output',
    workerd ? 'cloudflare' : 'node',
  );
  const paths = workerd
    ? {
        carrier: 'public/ultramodern-build.json',
        backendManifest: 'public/backend-mf-manifest.json',
        backendContainer: 'public/backendRemoteEntry.cjs',
        api: 'worker/__modern_bff_effect.js',
        client: 'public/client.js',
        mfManifest: 'public/mf-manifest.json',
        remote: 'public/remoteEntry.js',
        routes: 'server/routes-manifest.json',
        server: 'worker/index.js',
      }
    : {
        carrier: 'ultramodern-build.json',
        backendManifest: 'backend/mf-manifest.json',
        backendContainer: 'backend/remoteEntry.js',
        api: 'api.js',
        client: 'client.js',
        mfManifest: 'mf-manifest.json',
        remote: 'remoteEntry.js',
        routes: 'routes-manifest.json',
        server: 'server.js',
      };
  writeJson(outputRoot, paths.carrier, finalized);
  if (!uiOnly)
    writeJson(outputRoot, paths.backendManifest, {
      pluginVersion: '2.9.1',
    });
  for (const filename of [
    ...(uiOnly ? [] : [paths.api, paths.backendContainer]),
    ...(apiOnly ? [] : [paths.client, paths.server]),
    ...(producer ? [paths.remote] : []),
  ]) {
    fs.mkdirSync(path.dirname(path.join(outputRoot, filename)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(outputRoot, filename), 'module.exports = {};');
  }
  if (!apiOnly)
    writeJson(outputRoot, paths.routes, {
      routeAssets: { main: { assets: ['client.js'] } },
    });
  const mfPath =
    workerd && !producer ? 'server/mf-manifest.json' : paths.mfManifest;
  if (producer || consumer)
    writeJson(outputRoot, mfPath, {
      pluginVersion,
      metaData: {
        publicPath: '/',
        remoteEntry: {
          name: producer ? 'remoteEntry.js' : '',
          path: '',
          type: 'global',
        },
      },
      exposes: producer
        ? [{ path: './Widget', assets: { js: { sync: ['client.js'] } } }]
        : [],
      remotes: consumer
        ? [
            {
              federationContainerName: 'catalog',
              moduleName: 'Widget',
              alias: 'catalog',
              entry: 'https://catalog.example/mf-manifest.json',
            },
          ]
        : [],
    });
  if (!apiOnly && !workerd)
    writeJson(outputRoot, 'route.json', {
      routes: [
        {
          entryName: 'main',
          urlPath: '/en',
          isSSR: true,
          bundle: paths.server,
        },
      ],
    });
  let workerManifest;
  if (workerd && !apiOnly) {
    writeJson(outputRoot, 'server/route.json', {
      routes: [
        { entryName: 'main', urlPath: '/', isSSR: true, worker: paths.server },
      ],
    });
    const modernConfig = uiOnly
      ? {}
      : { bff: { prefix: '/api', runtimeFramework: 'effect' } };
    const { createWorkerManifest } = built.ownerRequire(
      '@modern-js/app-tools-extensions/cloudflare/worker-manifest',
    );
    workerManifest = await createWorkerManifest(
      outputRoot,
      modernConfig,
      {
        apiOnly: false,
        appDirectory: built.appRoot,
        distDirectory: outputRoot,
        serverPlugins: [],
      },
      {
        ...finalized.deliveryUnit,
        surfaces: {
          ui: finalized.surfaces.ui,
          ...(uiOnly ? {} : { api: finalized.surfaces.api }),
        },
      },
    );
    writeJson(outputRoot, 'server/modern-worker-manifest.json', workerManifest);
    // Unit fixture for exact runtime-manifest comparison; no compiler or
    // Cloudflare execution credit is claimed by these controls.
    fs.writeFileSync(
      path.join(outputRoot, 'server/index.mjs'),
      `export const modernWorkerManifest = ${JSON.stringify(workerManifest)};`,
    );
    writeJson(outputRoot, 'wrangler.json', {
      name: 'fixture-inventory',
      main: 'server/index.mjs',
    });
  }
  const { createMicroVerticalReleaseEnvelope } = built.ownerRequire(
    '@modern-js/app-tools-extensions/release-envelope',
  );
  const ui = finalized.surfaces.ui;
  const envelope = await createMicroVerticalReleaseEnvelope({
    artifactRoot: outputRoot,
    ...(shell ? { kind: 'ultramodern-target-shell-release-envelope' } : {}),
    target: workerd ? 'cloudflare' : 'node',
    identity: {
      unitId: finalized.deliveryUnit.unitId,
      buildMarker: finalized.deliveryUnit.buildMarker,
      releaseVersion: finalized.deliveryUnit.version,
      sourceRevision,
    },
    ...(ui !== undefined && ui !== null
      ? {
          ui: {
            rendererIdentity: ui.rendererIdentity,
            rendererProfile: ui.rendererProfile,
            routerBindings: ui.routerBindings,
          },
        }
      : {}),
    artifacts: [
      {
        logicalPath: paths.carrier,
        runtime: 'release-identity-metadata',
      },
      ...(uiOnly
        ? []
        : [
            {
              logicalPath: paths.backendManifest,
              runtime: 'module-federation-manifest',
            },
            {
              logicalPath: paths.backendContainer,
              runtime: workerd ? 'commonjs-module' : 'nodejs',
            },
            {
              logicalPath: paths.api,
              runtime: workerd ? 'workerd-effect' : 'nodejs',
            },
          ]),
      ...(apiOnly
        ? []
        : [
            ...(consumer && !producer
              ? [
                  {
                    logicalPath: mfPath,
                    runtime: workerd
                      ? 'cloudflare-deployment'
                      : 'nodejs-deployment',
                  },
                ]
              : []),
            ...(producer
              ? [paths.mfManifest, paths.remote].map(logicalPath => ({
                  logicalPath,
                  runtime: 'browser',
                }))
              : []),
            {
              logicalPath: paths.routes,
              runtime: workerd ? 'cloudflare-deployment' : 'nodejs-deployment',
            },
            ...(!workerd
              ? [{ logicalPath: 'route.json', runtime: 'nodejs-deployment' }]
              : []),
            { logicalPath: paths.client, runtime: 'browser' },
            {
              logicalPath: paths.server,
              runtime: workerd ? 'workerd' : 'nodejs',
            },
            ...(workerd
              ? [
                  {
                    logicalPath: 'server/renderer-build.json',
                    runtime: 'cloudflare-deployment',
                  },
                ]
              : []),
          ]),
      ...(workerd && !apiOnly
        ? [
            { logicalPath: 'server/index.mjs', runtime: 'workerd' },
            {
              logicalPath: 'server/modern-worker-manifest.json',
              runtime: 'cloudflare-deployment',
            },
            {
              logicalPath: 'server/route.json',
              runtime: 'cloudflare-deployment',
            },
            { logicalPath: 'wrangler.json', runtime: 'cloudflare-deployment' },
          ]
        : []),
    ],
    surfaces: {
      uiClient: apiOnly
        ? []
        : [
            paths.client,
            ...(producer ? [paths.mfManifest, paths.remote] : []),
          ].sort(),
      ssr: apiOnly
        ? []
        : [paths.server, ...(workerd ? ['server/index.mjs'] : [])].sort(),
      apiBackend: uiOnly ? [] : [paths.api],
      ...(uiOnly
        ? {}
        : {
            backendFederation: {
              manifest: paths.backendManifest,
              container: paths.backendContainer,
            },
          }),
    },
  });
  writeJson(
    outputRoot,
    'release/microvertical-release-envelope.json',
    envelope,
  );
  return {
    ...built,
    app,
    envelope,
    outputRoot,
    workerManifest,
    contract: { workspace: { packageScope: '@fixture/root' }, apps: [app] },
  };
}

/** @param {import('node:test').TestContext} t
 * @param {'node'|'worker'|'assets-only'} mode */
async function staticRelease(t, mode, hydrate = false) {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = {
    id: 'docs',
    kind: 'vertical',
    path: 'verticals/docs',
    renderer: 'react',
    surfaceProfile: 'ui-only',
    deliveryUnit: stampedBlock('docs', '0.3.0', 'docs-generation'),
    marker: { appId: 'docs', build: 'docs-generation' },
  };
  writeJson(root, `${app.path}/package.json`, {
    name: '@fixture/docs',
    version: '0.3.0',
  });
  const sourceRevision = 'a'.repeat(40);
  const platform = mode === 'node' ? 'node' : 'workerd';
  const target = mode === 'node' ? 'node' : 'cloudflare';
  const { appRoot, ownerRequire, finalized } = writeBuiltApp(
    root,
    app,
    sourceRevision,
    'f'.repeat(64),
    platform,
  );
  const { rendererIdentity, rendererProfile, routerBindings } =
    finalized.surfaces.ui;
  const {
    unitId,
    buildMarker,
    version: releaseVersion,
  } = finalized.deliveryUnit;
  const identity = { unitId, buildMarker, releaseVersion, sourceRevision };
  const output = path.join(appRoot, '.output', target);
  const published = mode === 'node' ? '' : 'public/';
  const internal = mode === 'node' ? '' : 'server/';
  const expected = {
    entryName: 'main',
    urlPath: '/guides/intro',
    entryPath: 'html/custom.htm',
  };
  const document = { ...expected, hydrate };
  const html = `<main>Intro</main>${hydrate ? '<script src="/static/main.js"></script>' : ''}`;
  const logicalPath =
    mode === 'assets-only'
      ? 'public/guides/intro/index.html'
      : `${published}${expected.entryPath}`;
  const clientExecution = hydrate ? [`${published}static/main.js`] : [];
  const uiClient = [logicalPath, ...clientExecution].sort();
  const route = `${internal}route.json`;
  const deployment = [route, `${internal}renderer-build.json`];
  writeJson(output, route, {
    ssg: { version: 1, expected: [expected], skipped: [], unresolved: [] },
    routes: [{ ...document, isSSG: true, isSSR: false, isSPA: true }],
  });
  /** @param {string} file @param {string} bytes */
  function write(file, bytes) {
    fs.mkdirSync(path.dirname(path.join(output, file)), { recursive: true });
    fs.writeFileSync(path.join(output, file), bytes);
  }
  write(logicalPath, html);
  for (const file of clientExecution) write(file, 'window.hydrated=true;');
  if (mode !== 'assets-only') {
    deployment.push('package.json');
    writeJson(output, 'package.json', { name: 'docs' });
  }
  if (mode === 'node') {
    deployment.push('index.js');
    write('index.js', 'exports.serve = true;');
  } else {
    deployment.push('wrangler.json');
    writeJson(
      output,
      'wrangler.json',
      mode === 'worker'
        ? {
            name: 'fixture-docs',
            main: 'server/index.mjs',
            assets: {
              directory: './public',
              binding: 'ASSETS',
              run_worker_first: true,
              html_handling: 'none',
              not_found_handling: 'none',
            },
          }
        : {
            assets: {
              directory: './public',
              html_handling: 'auto-trailing-slash',
              not_found_handling: 'none',
            },
          },
    );
    if (mode === 'worker') {
      const { createWorkerManifest } = ownerRequire(
        '@modern-js/app-tools-extensions/cloudflare/worker-manifest',
      );
      const manifest = await createWorkerManifest(
        output,
        {},
        {
          apiOnly: false,
          appDirectory: appRoot,
          distDirectory: output,
          serverPlugins: [],
        },
        { ...finalized.deliveryUnit, surfaces: { ui: finalized.surfaces.ui } },
      );
      deployment.push('server/index.mjs', 'server/modern-worker-manifest.json');
      writeJson(output, 'server/modern-worker-manifest.json', manifest);
      write(
        'server/index.mjs',
        `export const modernWorkerManifest = ${JSON.stringify(manifest)};`,
      );
    }
  }
  /** @param {string} logicalPath */
  function digest(logicalPath) {
    const bytes = fs.readFileSync(path.join(output, logicalPath));
    return {
      logicalPath,
      byteLength: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    };
  }
  const metadata = 'release/microvertical-release-identity-carriers.json';
  const carriers = {
    schemaVersion: 1,
    kind: 'ultramodern-release-identity-carriers',
    identity,
    carriers: uiClient.map(file => ({
      ...digest(file),
      surfaces: ['uiClient'],
    })),
  };
  writeJson(output, metadata, carriers);
  const { createMicroVerticalReleaseEnvelope } = ownerRequire(
    '@modern-js/app-tools-extensions/release-envelope',
  );
  const envelope = await createMicroVerticalReleaseEnvelope({
    artifactRoot: output,
    target,
    identity,
    ui: { rendererIdentity, rendererProfile, routerBindings },
    artifacts: [
      ...deployment.map(logicalPath => ({
        logicalPath,
        runtime:
          mode === 'node' ? 'nodejs-deployment' : 'cloudflare-deployment',
      })),
      ...uiClient.map(logicalPath => ({ logicalPath, runtime: 'browser' })),
      ...[metadata, `${published}ultramodern-build.json`].map(logicalPath => ({
        logicalPath,
        runtime: 'release-identity-metadata',
      })),
    ],
    surfaces: {
      uiClient,
      ssr: [],
      apiBackend: [],
      staticDocuments: {
        mode,
        phase: 'staged',
        documents: [document],
        clientExecution,
        producer: false,
        consumer: false,
      },
    },
  });
  const envelopePath = 'release/microvertical-release-envelope.json';
  writeJson(output, envelopePath, envelope);
  const { readAndVerifyEnvelope } = await import(
    '../../operational-independence.mjs'
  );
  const { digestCanonical } = await import('../../canonical-digest.mjs');
  /** @param {string} file @param {unknown} data */
  function reseal(file, data) {
    writeJson(output, file, data);
    const { envelopeDigest: _, ...payload } = structuredClone(envelope);
    Object.assign(
      payload.artifacts.find(
        (/** @type {{logicalPath:string}} */ item) => item.logicalPath === file,
      ),
      digest(file),
    );
    writeJson(output, envelopePath, {
      ...payload,
      envelopeDigest: digestCanonical(payload),
    });
  }
  const evidence = { ...document, ...digest(logicalPath) };
  const modulesRoot = `${app.path}/.output/cloudflare`;
  const shared = {
    appId: app.id,
    envelopeDigest: envelope.envelopeDigest,
    identity,
    envelopePath: `${modulesRoot}/${envelopePath}`,
  };
  const execution = {
    ...shared,
    modulesRoot,
    worker: 'fixture-docs',
    main: 'server/index.mjs',
    apiBackend: [],
    modules:
      mode === 'worker'
        ? [{ ...digest('server/index.mjs'), type: 'ESModule' }]
        : [],
  };
  const staticProof = {
    ...shared,
    mode,
    documents: [{ ...evidence, status: 200 }],
  };
  const report = {
    schemaVersion: 3,
    runtime: 'workerd',
    executions: mode === 'worker' ? [execution] : [],
    apiProofs: [],
    verticalProofs: [],
    staticProofs: [staticProof],
  };
  const reportPath =
    '.codex/reports/cloudflare-workerd-ssr/composition-proof.json';
  if (platform === 'workerd') writeJson(root, reportPath, report);
  const operational = () =>
    readAndVerifyEnvelope(output, target, { expectedAppId: app.id });
  const runtime = () =>
    runtimeEvidenceModule.releaseIdentity(root, app, platform);
  return {
    app,
    root,
    output,
    operational,
    runtime,
    evidence,
    report,
    execution,
    reportPath,
    metadata,
    carriers,
    route,
    reseal,
    html,
  };
}

for (const mode of /** @type {const} */ (['node', 'worker', 'assets-only'])) {
  test(`${mode} verifies staged custom HTML and an exact response without inventing SSR or API evidence`, async t => {
    const fixture = await staticRelease(t, mode, mode === 'worker');
    const { app, operational, runtime, evidence, html, output } = fixture;
    const release = runtime();
    assert.equal(release.surfaces.ssr, undefined);
    assert.equal(release.surfaces.api, undefined);
    const staticDelivery = release.surfaces.staticDocuments;
    assert.ok(staticDelivery);
    assert.deepEqual(staticDelivery.documents, [evidence]);
    const observed = operational();
    assert.equal(observed?.surfaces.staticDocuments?.mode, mode);
    assert.equal(observed?.surfaces.ssr.artifactCount, 0);
    assert.ok(
      observed?.surfaces.uiClient.carrierPaths.includes(evidence.logicalPath),
    );
    const target = {
      app: { ...app, staticDelivery },
      routes: { ssr: '/', locale: '/locale', mfManifest: '/mf-manifest.json' },
      baseUrl: 'https://docs.example',
    };
    const response = () =>
      new Response(html, {
        headers: { 'content-type': 'text/html;charset=utf-8' },
      });
    const result = await httpValidateModule.validateHttpTarget(target, {
      fetchImpl: async (url, init) => {
        assert.equal(init?.redirect, 'manual');
        return mode === 'assets-only' && !url.endsWith('/')
          ? Response.redirect(`${url}/`, 308)
          : response();
      },
    });
    assert.deepEqual(result, [
      { ...evidence, type: 'static-document', status: 'pass', statusCode: 200 },
    ]);
    await assert.rejects(
      httpValidateModule.validateHttpTarget(target, {
        fetchImpl: async () =>
          new Response('unrelated', {
            headers: { 'content-type': 'text/html' },
          }),
      }),
      /does not match/u,
    );
    if (mode === 'assets-only')
      await assert.rejects(
        httpValidateModule.validateHttpTarget(target, {
          fetchImpl: async () =>
            Response.redirect('https://other.example/', 308),
        }),
        /unexpected static redirect/u,
      );
    fs.writeFileSync(path.join(output, evidence.logicalPath), 'changed');
    for (const verify of [runtime, operational])
      assert.throws(verify, /mismatch|does not match/u);
    fs.unlinkSync(path.join(output, evidence.logicalPath));
    for (const verify of [runtime, operational])
      assert.throws(verify, /missing|ENOENT|does not exist/u);
  });
}

test('resealing cannot hide a missing HTML identity carrier, foreign renderer or incomplete route set', async t => {
  const { runtime, operational, output, route, reseal, metadata, carriers } =
    await staticRelease(t, 'node', true);
  for (const file of [metadata, 'renderer-build.json', route]) {
    const original = JSON.parse(
      fs.readFileSync(path.join(output, file), 'utf8'),
    );
    const changed = structuredClone(original);
    if (file === metadata) changed.carriers = carriers.carriers.slice(1);
    else if (file === route)
      changed.ssg.unresolved = [{ entryName: 'main', urlPath: '/unfinished' }];
    else changed.entries.main.appId = 'foreign';
    reseal(file, changed);
    for (const verify of [runtime, operational])
      assert.throws(verify, /document|identity|renderer|staticDocuments/u);
    reseal(file, original);
  }
});

for (const mode of /** @type {const} */ (['worker', 'assets-only'])) {
  test(`workerd correlates ${mode} document hashes and rejects missing or invented execution`, async t => {
    const { runtime, root, reportPath, report, execution, app } =
      await staticRelease(t, mode);
    assert.ok(runtime().workerd);
    const proof = report.staticProofs[0];
    assert.ok(proof);
    for (const change of [
      { schemaVersion: 2 },
      { staticProofs: [] },
      {
        staticProofs: [
          { ...proof, identity: { ...proof.identity, unitId: 'foreign' } },
        ],
      },
      {
        staticProofs: [
          {
            ...proof,
            documents: [{ ...proof.documents[0], sha256: '0'.repeat(64) }],
          },
        ],
      },
      { verticalProofs: [{ appId: app.id }] },
      { executions: mode === 'worker' ? [] : [execution] },
    ]) {
      writeJson(root, reportPath, { ...report, ...change });
      assert.throws(runtime, /report|static response|live runtime|execution/u);
    }
  });
}

test('a static release needs HTTP and browser observations and cannot satisfy its live sibling SSR proof', async t => {
  const { root, app, evidence } = await staticRelease(t, 'node');
  const { bindContractToExpectedReleaseIdentities, createRuntimeEvidence } =
    runtimeEvidenceModule;
  const binding = {
    projectDir: root,
    contract: { workspace: { packageScope: '@fixture/root' }, apps: [app] },
    platform: 'node',
    expectedSourceRevisions: { docs: 'a'.repeat(40) },
  };
  const contract = bindContractToExpectedReleaseIdentities(binding);
  assert.ok(contract.apps[0].staticDelivery);
  assert.throws(
    () => bindContractToExpectedReleaseIdentities({ ...binding, contract }),
    /must come from the verified release/u,
  );
  const result = {
    appId: 'docs',
    assertions: [
      { ...evidence, type: 'static-document', status: 'pass', statusCode: 200 },
      {
        ...evidence,
        type: 'static-browser-document',
        status: 'pass',
        scriptCount: 0,
      },
    ],
  };
  const inputs = {
    platform: 'node',
    artifactMode: 'source',
    projectDir: root,
    contract,
    results: [result],
  };
  const proof = createRuntimeEvidence(inputs);
  assert.deepEqual(Object.keys(proof).sort(), [
    'release-identity',
    'static-documents',
  ]);
  runBrowserSmokeModule.assertStrictRuntimeEvidence(proof);
  const withShell = {
    ...inputs,
    contract: { apps: [...contract.apps, { id: 'host', kind: 'shell' }] },
  };
  assert.equal(createRuntimeEvidence(withShell).ssr?.status, 'fail');
  assert.equal(
    createRuntimeEvidence({
      ...withShell,
      results: [
        result,
        { appId: 'host', assertions: [{ type: 'ssr-route', status: 'pass' }] },
      ],
    }).ssr?.status,
    'pass',
  );
  for (const assertions of [
    result.assertions.slice(1),
    [...result.assertions, result.assertions[0]],
    result.assertions.map(item => ({ ...item, sha256: 'f'.repeat(64) })),
    result.assertions.map(item => ({ ...item, scriptCount: 1 })),
  ]) {
    assert.equal(
      createRuntimeEvidence({
        ...inputs,
        results: [{ ...result, assertions }],
      })['static-documents']?.status,
      'fail',
    );
  }
});

test('live Worker UI-only execution needs its own SSR route and deployed modules, never a sibling document', async t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root, {
    platform: 'workerd',
    uiOnly: true,
    shell: false,
  });
  const { envelope } = built;
  const app = {
    ...built.app,
    deploy: { cloudflare: { routes: { ssr: '/en' } } },
  };
  const worker = 'fixture-inventory';
  const modulesRoot = `${app.path}/.output/cloudflare`;
  const modules = envelope.surfaces.ssr.map(
    (/** @type {string} */ logicalPath) => {
      const bytes = fs.readFileSync(path.join(built.outputRoot, logicalPath));
      return {
        logicalPath,
        byteLength: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        type: 'ESModule',
      };
    },
  );
  const execution = {
    appId: app.id,
    modulesRoot,
    worker,
    identity: envelope.identity,
    envelopeDigest: envelope.envelopeDigest,
    envelopePath: `${modulesRoot}/release/microvertical-release-envelope.json`,
    main: 'server/index.mjs',
    apiBackend: [],
    modules,
  };
  const route = {
    appId: app.id,
    worker,
    route: '/en',
    status: 200,
    htmlBytes: 20,
    degradedBoundaryCount: 0,
  };
  const report = {
    schemaVersion: 3,
    runtime: 'workerd',
    executions: [execution],
    apiProofs: [],
    verticalProofs: [route],
    staticProofs: [{ appId: 'sibling' }],
  };
  const reportPath =
    '.codex/reports/cloudflare-workerd-ssr/composition-proof.json';
  const verify = () =>
    runtimeEvidenceModule.releaseIdentity(root, app, 'workerd');
  writeJson(root, reportPath, report);
  assert.ok(verify().surfaces.ssr);
  for (const change of [
    { verticalProofs: [] },
    { verticalProofs: [{ ...route, worker: 'foreign' }] },
    { verticalProofs: [{ ...route, route: '/other' }] },
    { verticalProofs: [{ ...route, status: 404 }] },
    { verticalProofs: [{ ...route, degradedBoundaryCount: 1 }] },
    { staticProofs: [{ appId: app.id }] },
    { executions: [{ ...execution, modules: modules.slice(1) }] },
    { executions: [{ ...execution, modulesRoot: `${app.path}/.output/node` }] },
  ]) {
    writeJson(root, reportPath, { ...report, ...change });
    assert.throws(
      verify,
      /live Worker SSR|undeclared document|not all selected|execution identity/u,
    );
  }
});

test('a resealed producer manifest needs a distinct bound expose module and all referenced styles', async t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root);
  const { digestCanonical } = await import('../../canonical-digest.mjs');
  const name = 'mf-manifest.json';
  const manifest = JSON.parse(
    fs.readFileSync(path.join(built.outputRoot, name), 'utf8'),
  );
  for (const [assets, error] of /** @type {const} */ ([
    [{ js: { sync: ['remoteEntry.js'] } }, /missing JS for/u],
    [
      { js: { sync: ['client.js'] }, css: { async: ['missing.css'] } },
      /unbound browser asset/u,
    ],
  ])) {
    manifest.exposes[0].assets = assets;
    writeJson(built.outputRoot, name, manifest);
    const bytes = fs.readFileSync(path.join(built.outputRoot, name));
    const { envelopeDigest: _, ...payload } = structuredClone(built.envelope);
    Object.assign(
      payload.artifacts.find(
        (/** @type {{logicalPath:string}} */ item) => item.logicalPath === name,
      ),
      {
        byteLength: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      },
    );
    writeJson(built.outputRoot, 'release/microvertical-release-envelope.json', {
      ...payload,
      envelopeDigest: digestCanonical(payload),
    });
    assert.throws(
      () => runtimeEvidenceModule.releaseIdentity(root, built.app, 'node'),
      error,
    );
  }
});

test('a consuming shell cannot publish a raw route graph or producer endpoints', async t => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root, {
    platform: 'workerd',
    uiOnly: true,
    consumer: true,
  });
  const verify = () =>
    runtimeEvidenceModule.releaseIdentity(root, built.app, 'workerd', {
      verifyRuntime: false,
    });
  assert.ok(verify().surfaces.ssr);
  for (const file of [
    'public/routes-manifest.json',
    'public/mf-manifest.json',
    'public/remoteEntry.js',
    'public/mf-route-css.json',
  ]) {
    writeJson(built.outputRoot, file, {});
    assert.throws(
      verify,
      /private file published|unexpected browser publication/u,
    );
    fs.unlinkSync(path.join(built.outputRoot, file));
  }
  assert.throws(
    () =>
      runtimeEvidenceModule.releaseIdentity(
        root,
        { ...built.app, moduleFederation: { exposes: ['./Widget'] } },
        'workerd',
        { verifyRuntime: false },
      ),
    /producer\/consumer demand/u,
  );
});

test('browser smoke preserves and validates the topology declared UI-only surface profile', t => {
  const { readSmokeContract } = contractModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const topology = writeStampedShell(
    root,
    'react',
    '0.2.0',
    'shell-generation',
  );
  topology.shell.surfaceProfile = 'ui-only';
  writeJson(root, 'topology/reference-topology.json', topology);
  assert.equal(
    readSmokeContract(root).contract.apps[0]?.surfaceProfile,
    'ui-only',
  );
  topology.shell.surfaceProfile = 'foreign-profile';
  writeJson(root, 'topology/reference-topology.json', topology);
  assert.throws(
    () => readSmokeContract(root),
    /invalid declared surface profile/u,
  );
});

test('browser smoke reads the canonical private Cloudflare compiler manifest with strict release binding', async t => {
  const { releaseIdentity } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root, { platform: 'workerd' });
  assert.equal(
    fs.existsSync(path.join(built.outputRoot, 'renderer-build.json')),
    false,
  );
  const identity = releaseIdentity(root, built.app, 'workerd', {
    verifyRuntime: false,
  });
  assert.ok(identity.surfaces.frontend);
  assert.ok(identity.surfaces.api);
  assert.equal(identity.surfaces.frontend.buildMarker, built.manifest.buildId);
  assert.equal(identity.surfaces.api.buildMarker, built.manifest.buildId);
  const original = fs.readFileSync(
    path.join(built.outputRoot, 'server/renderer-build.json'),
  );
  fs.appendFileSync(
    path.join(built.outputRoot, 'server/renderer-build.json'),
    ' ',
  );
  assert.throws(
    () => releaseIdentity(root, built.app, 'workerd', { verifyRuntime: false }),
    /artifact mismatch for server\/renderer-build\.json/u,
  );
  fs.writeFileSync(
    path.join(built.outputRoot, 'server/renderer-build.json'),
    original,
  );
});

test('browser smoke rejects wrong-path or symbolic-link Cloudflare compiler manifests without a Node fallback', async t => {
  const { releaseIdentity } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root, { platform: 'workerd' });
  const privateManifest = path.join(
    built.outputRoot,
    'server/renderer-build.json',
  );
  const wrongManifest = path.join(built.outputRoot, 'renderer-build.json');
  fs.renameSync(privateManifest, wrongManifest);
  assert.throws(
    () => releaseIdentity(root, built.app, 'workerd', { verifyRuntime: false }),
    /release artifact is missing: server\/renderer-build\.json/u,
  );
  fs.symlinkSync('../renderer-build.json', privateManifest);
  assert.throws(
    () => releaseIdentity(root, built.app, 'workerd', { verifyRuntime: false }),
    /non-symlink regular file/u,
  );
});

for (const { uiOnly, surfaceProfile } of [
  { uiOnly: true, surfaceProfile: 'ui-only' },
  { uiOnly: true, surfaceProfile: 'full-stack' },
  { uiOnly: false, surfaceProfile: 'full-stack' },
]) {
  test(`browser smoke binds ${surfaceProfile} Cloudflare Shell surfaces with ${uiOnly ? 'no' : 'an'} owned API`, async t => {
    const { bindContractToExpectedReleaseIdentities } = runtimeEvidenceModule;
    const root = tempRoot();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const built = await writeVerticalRelease(root, {
      uiOnly,
      producer: false,
      platform: 'workerd',
    });
    built.app.kind = 'shell';
    built.app.surfaceProfile = surfaceProfile;
    if (surfaceProfile === 'full-stack' && uiOnly) {
      built.workerManifest.deliveryUnit.surfaces.api =
        built.finalized.surfaces.api;
      writeJson(
        built.outputRoot,
        'server/modern-worker-manifest.json',
        built.workerManifest,
      );
      fs.writeFileSync(
        path.join(built.outputRoot, 'server/index.mjs'),
        `export const modernWorkerManifest = ${JSON.stringify(built.workerManifest)};`,
      );
    }
    const { createMicroVerticalReleaseEnvelope, SHELL_RELEASE_ENVELOPE_KIND } =
      built.ownerRequire('@modern-js/app-tools-extensions/release-envelope');
    const { backendFederation: _producer, ...shellSurfaces } =
      built.envelope.surfaces;
    const shellEnvelopeInput = {
      artifactRoot: built.outputRoot,
      kind: SHELL_RELEASE_ENVELOPE_KIND,
      target: 'cloudflare',
      identity: built.envelope.identity,
      ui: built.envelope.ui,
      artifacts: built.envelope.artifacts.map(
        /** @param {{logicalPath:string,runtime:string}} artifact */ ({
          logicalPath,
          runtime,
        }) => ({
          logicalPath,
          runtime,
        }),
      ),
      surfaces: shellSurfaces,
    };
    built.envelope =
      await createMicroVerticalReleaseEnvelope(shellEnvelopeInput);
    writeJson(
      built.outputRoot,
      'release/microvertical-release-envelope.json',
      built.envelope,
    );
    const bind = () =>
      bindContractToExpectedReleaseIdentities({
        contract: built.contract,
        expectedSourceRevisions: { inventory: 'a'.repeat(40) },
        platform: 'workerd',
        projectDir: root,
      });
    assert.equal(bind().apps[0].marker.buildMarker, built.manifest.buildId);
    if (surfaceProfile === 'full-stack' && uiOnly) {
      built.app.api = { prefix: '/api', stem: 'inventory' };
      assert.throws(
        bind,
        /shell envelope surfaces differ from its declared application surface profile/u,
      );
      delete built.app.api;
    }
    assert.deepEqual(
      Object.keys(built.workerManifest.deliveryUnit.surfaces).sort(),
      surfaceProfile === 'ui-only' ? ['ui'] : ['api', 'ui'],
    );
    if (surfaceProfile === 'ui-only')
      built.workerManifest.deliveryUnit.surfaces.api =
        built.finalized.surfaces.api;
    else delete built.workerManifest.deliveryUnit.surfaces.api;
    writeJson(
      built.outputRoot,
      'server/modern-worker-manifest.json',
      built.workerManifest,
    );
    // Bind the deliberate unit-fixture mutation with the genuine public factory
    // so the rejection must come from declared surfaces, not an obsolete SHA.
    const envelope =
      await createMicroVerticalReleaseEnvelope(shellEnvelopeInput);
    writeJson(
      built.outputRoot,
      'release/microvertical-release-envelope.json',
      envelope,
    );
    assert.throws(
      bind,
      /worker manifest surfaces differ from its declared application surface profile/u,
    );
  });
}

test('browser smoke requires the ordinary finalized renderer manifest instead of deriving a UI marker', t => {
  const { readSmokeContract } = contractModule;
  const { bindContractToExpectedReleaseIdentities } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const topology = writeStampedShell(
    root,
    'react',
    '0.2.0',
    'shell-generation',
  );
  const built = writeBuiltApp(
    root,
    topology.shell,
    'a'.repeat(40),
    'f'.repeat(64),
  );
  const manifest = path.join(built.appRoot, '.output/node/renderer-build.json');
  const backup = path.join(built.appRoot, '.output/node/foreign.json');
  fs.renameSync(manifest, backup);
  const bind = () =>
    bindContractToExpectedReleaseIdentities({
      contract: readSmokeContract(root).contract,
      expectedSourceRevisions: { shell: 'a'.repeat(40) },
      platform: 'node',
      projectDir: root,
    });
  assert.throws(bind, { code: 'ENOENT' });
  fs.symlinkSync('foreign.json', manifest);
  assert.throws(bind, /ordinary file and directory path/u);
});

for (const apiOnly of [false, true]) {
  test(`browser smoke validates public ${apiOnly ? 'API-only' : 'renderer-bound'} release envelopes and their finalized marker`, async t => {
    const { bindContractToExpectedReleaseIdentities } = runtimeEvidenceModule;
    const root = tempRoot();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const built = await writeVerticalRelease(root, { apiOnly });
    const bind = () =>
      bindContractToExpectedReleaseIdentities({
        contract: built.contract,
        expectedSourceRevisions: { inventory: 'a'.repeat(40) },
        platform: 'node',
        projectDir: root,
      });
    assert.equal(
      bind().apps[0].marker.build,
      built.finalized.deliveryUnit.buildMarker,
    );
    // Public envelope factory recalculates digest and actual file SHA; the
    // marker must still match the original source's finalized producer contract.
    await writeVerticalRelease(root, { apiOnly, marker: '0'.repeat(64) });
    assert.throws(
      bind,
      /release envelope build marker differs from its finalized build identity/u,
    );
  });
}

test('browser smoke verifies a public v6 UI-only shell envelope without API/backend evidence', async t => {
  const { releaseIdentity } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root, { uiOnly: true });
  const { verifyMicroVerticalReleaseEnvelope } = built.ownerRequire(
    '@modern-js/app-tools-extensions/release-envelope',
  );
  await verifyMicroVerticalReleaseEnvelope(built.envelope, {
    artifactRoot: built.outputRoot,
    expectedTarget: 'node',
  });
  const identity = releaseIdentity(root, built.app, 'node');
  assert.equal(identity.schemaVersion, 6);
  assert.deepEqual(Object.keys(identity.surfaces).sort(), ['frontend', 'ssr']);
});

test('browser smoke rejects incomplete API/backend declarations', async t => {
  const { releaseIdentity } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root, { uiOnly: true });
  built.app.kind = 'vertical';
  const { releaseEnvelopePayload, digestMicroVerticalReleaseEnvelopePayload } =
    built.ownerRequire(
      '@modern-js/app-tools-extensions/release-envelope/canonical',
    );
  /** @type {[(value:{surfaces:{apiBackend?:string[],backendFederation?:{manifest:string,container:string}}})=>void, RegExp][]} */
  const incompleteDeclarations = [
    [
      value => {
        value.surfaces.apiBackend = ['api.js'];
      },
      /must be declared together/u,
    ],
    [
      value => {
        value.surfaces.backendFederation = {
          manifest: 'backend/mf-manifest.json',
          container: 'backend/remoteEntry.js',
        };
      },
      /must be declared together/u,
    ],
  ];
  for (const [change, diagnostic] of incompleteDeclarations) {
    const value = structuredClone(built.envelope);
    value.kind = 'ultramodern-target-microvertical-release-envelope';
    change(value);
    value.envelopeDigest = digestMicroVerticalReleaseEnvelopePayload(
      releaseEnvelopePayload(value),
    );
    writeJson(
      built.outputRoot,
      'release/microvertical-release-envelope.json',
      value,
    );
    assert.throws(() => releaseIdentity(root, built.app, 'node'), diagnostic);
  }
});

test('browser smoke binds the native manifest producer separately from the runtime fork', async t => {
  const { releaseIdentity } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root, {
    pluginVersion: manifestProducerRecipe.upstream.version,
    runtimeVersion: runtimeRecipe.fork.version,
  });
  const producerRoot = path.join(
    root,
    built.app.path,
    'node_modules/@module-federation/modern-js-v3',
  );
  const enhancedRoot = path.join(
    producerRoot,
    'node_modules/@module-federation/enhanced',
  );
  const rspackRoot = path.join(
    enhancedRoot,
    'node_modules/@module-federation/rspack',
  );
  // A direct app dependency must not replace the native plugin's actual producer.
  writeJson(
    root,
    `${built.app.path}/node_modules/@module-federation/enhanced/package.json`,
    {
      name: '@module-federation/enhanced',
      version: '99.0.0',
      exports: { './rspack': './rspack.js' },
    },
  );
  fs.writeFileSync(
    path.join(
      root,
      built.app.path,
      'node_modules/@module-federation/enhanced/rspack.js',
    ),
    '',
  );
  assert.deepEqual(
    releaseIdentity(root, built.app, 'node').surfaces.frontend
      ?.moduleFederation,
    [
      {
        packageName: '@module-federation/runtime',
        version: runtimeRecipe.fork.version,
      },
    ],
  );
  const recipe = manifestProducerRecipe;

  writeJson(producerRoot, 'package.json', {
    ...requiredRecipe('mf-modern-js-v3').fork,
    main: 'index.js',
  });
  writeJson(enhancedRoot, 'package.json', {
    ...requiredRecipe('mf-enhanced').fork,
    exports: { './rspack': './rspack.js' },
  });
  writeJson(rspackRoot, 'package.json', {
    ...recipe.fork,
    exports: { './plugin': './plugin.js' },
  });
  assert.deepEqual(
    releaseIdentity(root, built.app, 'node').surfaces.frontend
      ?.moduleFederation,
    [
      {
        packageName: '@module-federation/runtime',
        version: runtimeRecipe.fork.version,
      },
    ],
  );
  for (const replacement of [
    { name: '@bleedingdev/unknown-rspack', version: recipe.fork.version },
    { name: recipe.fork.name, version: '2.9.1' },
    { name: recipe.fork.name, version: '99.0.0' },
  ]) {
    writeJson(rspackRoot, 'package.json', {
      ...replacement,
      exports: { './plugin': './plugin.js' },
    });
    assert.throws(
      () => releaseIdentity(root, built.app, 'node'),
      /differs from its exact sidecar recipe/u,
    );
  }
  for (const version of ['2.9.2', '^2.9.2', undefined]) {
    writeJson(rspackRoot, 'package.json', {
      name: '@module-federation/rspack',
      version,
      exports: { './plugin': './plugin.js' },
    });
    assert.throws(
      () => releaseIdentity(root, built.app, 'node'),
      version === '2.9.2'
        ? /differs from its exact sidecar recipe/u
        : /producer version is invalid/u,
    );
  }
  const wrongManifestRoot = tempRoot();
  t.after(() => fs.rmSync(wrongManifestRoot, { recursive: true, force: true }));
  const wrongManifest = await writeVerticalRelease(wrongManifestRoot, {
    pluginVersion: `${manifestProducerRecipe.upstream.version}-foreign`,
    runtimeVersion: runtimeRecipe.fork.version,
  });
  assert.throws(
    () => releaseIdentity(wrongManifestRoot, wrongManifest.app, 'node'),
    /differs from installed producer/u,
  );
  const missingRoot = tempRoot();
  t.after(() => fs.rmSync(missingRoot, { recursive: true, force: true }));
  const missing = await writeVerticalRelease(missingRoot);
  fs.rmSync(
    path.join(
      missingRoot,
      missing.app.path,
      'node_modules/@module-federation/modern-js-v3',
    ),
    { recursive: true, force: true },
  );
  assert.throws(() => releaseIdentity(missingRoot, missing.app, 'node'), {
    code: 'MODULE_NOT_FOUND',
  });
});

test('browser smoke still rejects deployed artifact bytes changed after envelope stamping', async t => {
  const { bindContractToExpectedReleaseIdentities } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root);
  fs.appendFileSync(
    path.join(built.outputRoot, 'ultramodern-build.json'),
    '\n',
  );
  assert.throws(
    () =>
      bindContractToExpectedReleaseIdentities({
        contract: built.contract,
        expectedSourceRevisions: { inventory: 'a'.repeat(40) },
        platform: 'node',
        projectDir: root,
      }),
    /release envelope artifact mismatch for ultramodern-build\.json/u,
  );
});

test('browser smoke rejects absent stamps and inconsistent stamped app identities', t => {
  const { readSmokeContract } = contractModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const topology = writeStampedShell(
    root,
    'react',
    '0.2.0',
    'd4fd0d4b2cf41285',
  );
  const stamp = topology.shell.deliveryUnit;
  /** @param {unknown} deliveryUnit */
  const save = deliveryUnit => {
    const shell = { ...topology.shell, deliveryUnit };
    fs.writeFileSync(
      path.join(root, 'topology/reference-topology.json'),
      JSON.stringify({ ...topology, shell }),
    );
  };
  for (const invalid of [undefined, [], {}, { ...stamp, buildMarker: ' \t' }]) {
    save(invalid);
    assert.throws(
      () => readSmokeContract(root),
      /stamped deliveryUnit.buildMarker/u,
    );
  }
  for (const replacement of [
    { appId: 'another-app' },
    { packageName: '@fixture/another' },
    { unitId: '@another/root/shell' },
    { version: '0.1.0' },
  ]) {
    save({ ...stamp, ...replacement });
    assert.throws(
      () => readSmokeContract(root),
      /stamped delivery-unit identity must match/u,
    );
  }
  save({ ...stamp, appId: 'shell' });
  assert.equal(readSmokeContract(root).contract.apps[0]?.marker.appId, 'shell');
});

test('browser smoke reads canonical topology, overlay and app security choices', t => {
  const { readSmokeContract } = contractModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = writeJson.bind(null, root);
  write('package.json', { name: '@fixture/root' });
  write('apps/shell/package.json', {
    name: '@fixture/shell',
    version: '0.2.0',
  });
  write('verticals/inventory/package.json', {
    name: '@fixture/inventory',
    version: '0.3.0',
  });
  write('topology/reference-topology.json', {
    shell: {
      id: 'shell',
      kind: 'shell',
      path: 'apps/shell',
      package: '@fixture/shell',
      deliveryUnit: stampedBlock('shell', '0.2.0', 'ad122266dd999c17'),
      verticalRefs: ['inventory'],
      moduleFederation: { role: 'host' },
      cloudflare: {
        workerName: 'custom-shell-worker',
        distributedSsrProofRoutes: ['/cs', '/cs/inventory/example'],
        security: { enabled: true, contentSecurityPolicy: { mode: 'enforce' } },
        routes: { ssr: '/cs' },
      },
    },
    verticals: [
      {
        id: 'inventory',
        kind: 'vertical',
        path: 'verticals/inventory',
        package: '@fixture/inventory',
        deliveryUnit: stampedBlock('inventory', '0.3.0', 'ee874228738fecc2'),
        api: {
          runtime: 'effect',
          basePath: '/inventory-api/inventory',
          bff: { prefix: '/inventory-api' },
        },
        cloudflare: {
          routes: { apiReadiness: '/inventory-api/inventory/readiness' },
          jsonSmokeChecks: [
            {
              id: 'inventory-ready',
              route: '/inventory-api/inventory/readiness',
            },
          ],
        },
      },
    ],
  });
  write('topology/local-overlays/development.json', {
    ports: { shell: 4100, inventory: 4101 },
  });
  const { contract, contractPath } = readSmokeContract(root);
  assert.equal(
    contractPath,
    path.join(root, 'topology/reference-topology.json'),
  );
  assert.deepEqual(
    contract.apps.map(app => [
      app.id,
      app.config.source.siteUrl.defaultLocalhostPort,
    ]),
    [
      ['shell', 4100],
      ['inventory', 4101],
    ],
  );
  const [shell, inventory] = contract.apps;
  assert.ok(shell);
  assert.ok(inventory);
  assert.equal(shell.deploy.cloudflare.workerName, 'custom-shell-worker');
  assert.equal(
    shell.deploy.cloudflare.security?.contentSecurityPolicy?.mode,
    'enforce',
  );
  assert.equal(shell.deploy.cloudflare.routes.ssr, '/cs');
  assert.deepEqual(shell.moduleFederation?.verticalRefs, ['inventory']);
  assert.deepEqual(shell.deploy.cloudflare.distributedSsrProofRoutes, [
    '/cs',
    '/cs/inventory/example',
  ]);
  assert.equal(
    inventory.deploy.cloudflare.jsonSmokeChecks?.[0]?.id,
    'inventory-ready',
  );
  assert.equal(
    inventory.deploy.cloudflare.routes.apiReadiness,
    '/inventory-api/inventory/readiness',
  );
  assert.equal(inventory.api?.protocol, 'rest');
  assert.deepEqual(
    contract.apps.map(app => [
      app.marker.build,
      app.deliveryUnit.buildMarker,
      app.deliveryUnit.version,
    ]),
    [
      ['ad122266dd999c17', 'ad122266dd999c17', '0.2.0'],
      ['ee874228738fecc2', 'ee874228738fecc2', '0.3.0'],
    ],
  );
  const rpcTopology = JSON.parse(
    fs.readFileSync(
      path.join(root, 'topology/reference-topology.json'),
      'utf8',
    ),
  );
  rpcTopology.verticals[0].api.protocol = 'rpc';
  rpcTopology.verticals[0].cloudflare.routes = {
    rpc: '/inventory-api/rpc',
  };
  write('topology/reference-topology.json', rpcTopology);
  const rpcContract = readSmokeContract(root).contract;
  const rpcInventory = rpcContract.apps[1];
  assert.ok(rpcInventory);
  assert.equal(rpcInventory.api?.protocol, 'rpc');
  assert.equal(rpcInventory.deploy.cloudflare.routes.rpc, '/inventory-api/rpc');
  assert.equal(
    fs.existsSync(path.join(root, '.modernjs/ultramodern.json')),
    false,
  );
  write('topology/local-overlays/development.json', {
    ports: { shell: 4100, inventory: 4100 },
  });
  assert.throws(
    () => readSmokeContract(root),
    /unique development overlay port/u,
  );
});

function createNodeBackendProofResult() {
  const manifestUrl = 'http://localhost:3021/backend-mf-manifest.json';
  const containerEntry = 'http://localhost:3021/backendRemoteEntry.cjs';
  const envelopeDigest = 'a'.repeat(64);

  return {
    appId: 'inventory',
    containerEntry,
    manifestUrl,
    remoteName: 'verticalInventoryBackend',
    runtimeEntry: containerEntry,
    releaseEnvelope: {
      path: 'verticals/inventory/.output/node/release/microvertical-release-envelope.json',
      envelopeDigest,
      target: 'node',
    },
    liveArtifacts: {
      manifest: {
        url: manifestUrl,
        transportUrl: 'http://127.0.0.1:3021/backend-mf-manifest.json',
        logicalPath: 'backend-mf-manifest.json',
        statusCode: 200,
        byteLength: 1024,
        sha256: 'b'.repeat(64),
        status: 'pass',
      },
      container: {
        url: containerEntry,
        transportUrl: 'http://127.0.0.1:3021/backendRemoteEntry.cjs',
        logicalPath: 'backendRemoteEntry.cjs',
        statusCode: 200,
        byteLength: 2048,
        sha256: 'c'.repeat(64),
        status: 'pass',
      },
    },
    liveApi: {
      method: 'GET',
      route: '/inventory-api/inventory/readiness',
      url: 'http://127.0.0.1:3021/inventory-api/inventory/readiness',
      statusCode: 200,
      marker: {
        unitId: 'inventory',
        buildMarker: 'build-inventory',
        sourceRevision: 'd'.repeat(40),
        releaseVersion: '1.0.0',
      },
      envelopeDigest,
      apiBackendArtifacts: [
        {
          logicalPath: 'api/index.js',
          runtime: 'node',
          byteLength: 4096,
          sha256: 'd'.repeat(64),
        },
        {
          logicalPath: 'shared/runtime.js',
          runtime: 'node',
          byteLength: 2048,
          sha256: 'e'.repeat(64),
        },
      ],
      status: 'pass',
    },
    versionBoundary: {
      packageName: '@acme/inventory',
      version: '1.0.0',
      buildVersion: 'build-inventory',
      unitId: 'inventory',
      sourceRevision: 'd'.repeat(40),
    },
    smokeChecks: [
      {
        method: 'GET',
        route: '/inventory-api/inventory/readiness',
        statusCode: 200,
        assertions: [{ status: 'pass' }],
        status: 'pass',
      },
    ],
    status: 'pass',
  };
}

test('release acceptance requires the browser shell to run in workerd', () => {
  const { assertBrowserRuntimeAcceptance } = acceptanceAssertionsModule;

  assert.throws(
    () =>
      assertBrowserRuntimeAcceptance(
        {
          results: [],
          shellRuntime: 'node',
          skipped: [],
          status: 'pass',
        },
        [],
      ),
    /browser shell runtime must be workerd/i,
  );
});

function createContract() {
  /** @type {{id:string}[]} */
  const remotes = [];
  return {
    apps: [
      {
        id: 'shell-super-app',
        kind: 'shell',
        package: '@demo/shell-super-app',
        config: {
          source: {
            siteUrl: {
              defaultLocalhostPort: 3020,
              envFallbackOrder: [
                'MODERN_PUBLIC_SITE_URL',
                'ULTRAMODERN_PUBLIC_URL_SHELL_SUPER_APP',
                'SHELL_SUPER_APP_PORT',
              ],
            },
          },
          output: {
            assetPrefix: {
              envFallbackOrder: ['MODERN_ASSET_PREFIX'],
              default: '/',
            },
          },
        },
        deploy: {
          cloudflare: {
            publicUrlEnv: 'ULTRAMODERN_PUBLIC_URL_SHELL_SUPER_APP',
            routes: {
              locale: '/locales/en/shell.json',
              mfManifest: '/mf-manifest.json',
              ssr: '/en',
            },
          },
        },
        i18n: {
          namespace: 'shell',
        },
        marker: {
          build: 'build-shell',
        },
        moduleFederation: {
          remotes,
          verticalRefs: [],
        },
        styling: {
          federation: {
            rootSelector: '[data-app-id="shell-super-app"]',
          },
        },
      },
    ],
  };
}

function html({ appId = 'shell-super-app', marker = 'build-shell' } = {}) {
  return `<html><body><div data-app-id="${appId}"><p data-testid="ultramodern-ui-marker" data-build-marker="${marker}">marker</p></div></body></html>`;
}

test('parses browser smoke CLI options with stable validation behavior', () => {
  const { parseArgs, runUltramodernBrowserSmoke } = runBrowserSmokeModule;
  const parsed = parseArgs([
    '--project-dir',
    '.',
    '--artifact-dir',
    '.modern/browser-artifacts',
    '--out',
    '.modern/browser-summary.json',
    '--mode',
    'public',
    '--artifact-mode',
    'published',
    '--platform',
    'workerd',
    '--shell-runtime',
    'workerd',
    '--public-url',
    'shell-super-app=https://shell.example.test/',
    '--require-public-urls',
    '--timeout-ms',
    '30000',
  ]);

  assert.equal(path.isAbsolute(parsed.projectDir), true);
  assert.equal(path.isAbsolute(parsed.artifactDir), true);
  assert.equal(path.isAbsolute(parsed.out), true);
  assert.equal(
    parsed.publicUrls['shell-super-app'],
    'https://shell.example.test/',
  );

  assert.throws(
    () => parseArgs(['--project-dir=.']),
    /^Error: Unknown argument: --project-dir=.$/,
  );
  assert.throws(
    () => parseArgs(['--project-dir', '.', '--artifact-mode', 'source']),
    /--artifact-mode and --platform must be provided together/,
  );
  assert.throws(
    () => parseArgs(['--project-dir', '.', '--platform', 'node']),
    /--artifact-mode and --platform must be provided together/,
  );
  return assert.rejects(
    () =>
      runUltramodernBrowserSmoke({
        artifactDir: parsed.artifactDir,
        out: parsed.out,
        artifactMode: 'source',
        projectDir: '.',
      }),
    /artifactMode and platform must be provided together/,
  );
});

test('Node browser continuation CLI is limited to the source/node cursor', () => {
  const { parseArgs } = runBrowserSmokeModule;
  const args = [
    '--project-dir',
    '.',
    '--mode',
    'local',
    '--artifact-mode',
    'source',
    '--platform',
    'node',
    '--continue-from',
    'prior.json',
    '--backend-report',
    'proof.json',
  ];
  const parsed = parseArgs(args);
  assert.equal(parsed.continueFrom, path.resolve('prior.json'));
  assert.equal(parsed.backendReport, path.resolve('proof.json'));
  assert.throws(
    () => parseArgs(['--project-dir', '.', '--backend-report', 'proof.json']),
    /requires --continue-from/,
  );
  assert.throws(
    () => parseArgs([...args, '--shell-runtime', 'workerd']),
    /requires local source\/node/,
  );
});

test('Node browser continuation uses strict native policy without requiring trust exclusions', t => {
  const { createAcceptedNodeProofEnvironment } = runBrowserSmokeModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = {
    minimumReleaseAge: 0,
    trustPolicy: 'no-downgrade',
    enableGlobalVirtualStore: false,
  };
  writeJson(root, 'node_modules/.pnpm-workspace-state-v1.json', { settings });
  fs.writeFileSync(
    path.join(root, 'pnpm-workspace.yaml'),
    Object.entries({ ...settings, trustPolicyIgnoreAfter: 1440 })
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join('\n') + '\n',
  );
  const env = createAcceptedNodeProofEnvironment(root, {
    CI: 'false',
    PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE: 'foreign',
    pnpm_config_verify_deps_before_run: 'error',
  });
  assert.equal(env.CI, 'true');
  assert.equal(env['PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE'], undefined);
  assert.equal(env['pnpm_config_minimum_release_age_exclude'], undefined);
  assert.equal(env.pnpm_config_trust_policy_exclude, undefined);
  assert.equal(env.pnpm_config_enable_global_virtual_store, 'false');
  assert.equal(env['pnpm_config_verify_deps_before_run'], 'error');
  settings.trustPolicy = 'off';
  writeJson(root, 'node_modules/.pnpm-workspace-state-v1.json', { settings });
  assert.throws(
    () => createAcceptedNodeProofEnvironment(root),
    /original strict pnpm install settings/,
  );
});

test('Node browser continuation pins prior observations and rejects stale identity or changed output bytes', async t => {
  const { readNodeBrowserContinuation } = runBrowserSmokeModule;
  const { bindContractToExpectedReleaseIdentities } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const built = await writeVerticalRelease(root);
  const contract = bindContractToExpectedReleaseIdentities({
    contract: built.contract,
    expectedSourceRevisions: { inventory: 'a'.repeat(40) },
    platform: 'node',
    projectDir: root,
  });
  const app = contract.apps[0];
  const target = { app, baseUrl: 'http://localhost:3021' };
  const assertions = [
    ...[
      'ssr-route',
      'css-root-marker',
      'mf-manifest',
      'mf-manifest-json',
      'locale-json',
      'browser-css-root-marker',
      'stylesheet-evidence',
      'stylesheet-href-dedupe',
      'browser-diagnostics',
      'no-js-ssr-css-root-marker',
      'no-js-stylesheet-href-dedupe',
      'no-js-ssr-failed-responses',
      'effect-readiness',
      'backend-json-smoke',
      'localized-router-navigation',
    ].map(type => ({ type, status: 'pass' })),
    ...['ui-marker-html', 'browser-ui-marker', 'no-js-ssr-ui-marker'].map(
      type => ({
        type,
        status: 'pass',
        actual: app.marker.build,
        expected: app.marker.build,
      }),
    ),
    {
      type: 'backend-driven-ui',
      status: 'pass',
      apiResponse: {
        body: { items: [{ marker: built.finalized.surfaces.api }] },
      },
    },
  ];
  const prior = {
    schemaVersion: 1,
    status: 'fail',
    error: 'Node backend federation proof failed',
    errorDetails: { exitCode: 1, signal: null },
    mode: 'local',
    artifactMode: 'source',
    platform: 'node',
    shellRuntime: 'node',
    projectDir: root,
    contractPath: path.join(root, 'topology/reference-topology.json'),
    artifactDir: path.join(root, 'prior-artifacts'),
    /** @type {{appId:string}[]} */
    skipped: [],
    targetRuntimes: { inventory: 'node' },
    results: [
      {
        appId: 'inventory',
        status: 'pass',
        baseUrl: target.baseUrl,
        assertions,
      },
    ],
  };
  const options = {
    projectDir: root,
    continueFrom: path.join(root, 'prior.json'),
    out: path.join(root, 'new.json'),
    artifactDir: path.join(root, 'new-artifacts'),
  };
  const read = () =>
    readNodeBrowserContinuation({
      options,
      contract,
      contractPath: prior.contractPath,
      targets: [target],
    });
  writeJson(root, 'prior.json', prior);
  const accepted = read();
  assert.equal(
    accepted.priorReport.sha256,
    crypto
      .createHash('sha256')
      .update(fs.readFileSync(options.continueFrom))
      .digest('hex'),
  );
  assert.deepEqual(accepted.results, prior.results);
  /** @type {((value:typeof prior)=>void)[]} */
  const priorChanges = [
    value => {
      value.skipped = [{ appId: 'inventory' }];
    },
    value => {
      assert.ok(value.results[0]);
      value.results.push(value.results[0]);
    },
    value => {
      assert.ok(value.results[0]);
      const marker = value.results[0].assertions.find(
        item => item.type === 'browser-ui-marker',
      );
      assert.ok(marker && 'actual' in marker);
      marker.actual = '0'.repeat(64);
    },
    value => {
      assert.ok(value.results[0]);
      value.results[0].assertions = value.results[0].assertions.filter(
        item => item.type !== 'localized-router-navigation',
      );
    },
  ];
  for (const mutate of priorChanges) {
    const rejected = structuredClone(prior);
    mutate(rejected);
    writeJson(root, 'prior.json', rejected);
    assert.throws(read, /unchanged passed Node browser stage/);
  }
  writeJson(root, 'prior.json', prior);
  fs.writeFileSync(
    path.join(built.outputRoot, 'client.js'),
    'changed after browser observation',
  );
  assert.throws(read, /unchanged passed Node browser stage/);
});

test('Node browser continuation reuses only a backend proof bound to the current artifact set', t => {
  const { readNodeBackendFederationProof } = backendEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const item = createNodeBackendProofResult();
  const expectedArtifacts = [
    {
      appId: item.appId,
      envelopePath: item.releaseEnvelope.path,
      envelopeDigest: item.releaseEnvelope.envelopeDigest,
      identity: {
        buildMarker: item.versionBoundary.buildVersion,
        releaseVersion: item.versionBoundary.version,
        sourceRevision: item.versionBoundary.sourceRevision,
      },
    },
  ];
  const relative = '.codex/reports/node-backend-federation-proof/proof.json';
  const report = {
    schemaVersion: 1,
    status: 'pass',
    target: '.output/node',
    results: [item],
  };
  writeJson(root, relative, report);
  const read = () =>
    readNodeBackendFederationProof({ projectDir: root, expectedArtifacts });
  assert.equal(read()[0]?.status, 'pass');
  const stale = structuredClone(report);
  assert.ok(stale.results[0]);
  stale.results[0].versionBoundary.sourceRevision = 'e'.repeat(40);
  stale.results[0].liveApi.marker.sourceRevision = 'e'.repeat(40);
  writeJson(root, relative, stale);
  assert.throws(read, /does not match current artifact identity/);
  writeJson(root, relative, { ...report, results: [item, item] });
  assert.throws(read, /exactly cover current artifacts/);
});

test('orders remote consumers after their remote producers are ready', () => {
  const { createSmokeTargets, orderTargetsForLocalStartup } =
    runBrowserSmokeModule;
  const contract = createContract();
  const [shell] = contract.apps;
  assert.ok(shell);
  contract.apps.push(
    {
      ...shell,
      id: 'decide',
      kind: 'vertical',
      package: '@demo/decide',
      moduleFederation: {
        ...shell.moduleFederation,
        remotes: [{ id: 'explore' }, { id: 'checkout' }],
      },
    },
    {
      ...shell,
      id: 'explore',
      kind: 'vertical',
      package: '@demo/explore',
    },
    {
      ...shell,
      id: 'checkout',
      kind: 'vertical',
      package: '@demo/checkout',
    },
  );

  const { targets } = createSmokeTargets(contract);
  const ordered = orderTargetsForLocalStartup(targets);

  const layers = ordered.remoteLayers.map(layer =>
    layer.map(target => target.app.id),
  );
  assert.deepEqual(new Set(layers[0]), new Set(['explore', 'checkout']));
  assert.deepEqual(layers[1], ['decide']);
  assert.equal(ordered.validation.at(-1)?.app.id, 'shell-super-app');
});

test('shell federation proof matches each remote against its deployed target URL', () => {
  const { remoteFederationNetworkEvidence } = browserValidateModule;
  const remotes = [
    { id: 'inventory', manifestUrl: 'http://localhost:4101/mf-manifest.json' },
    { id: 'finance', manifestUrl: 'http://localhost:4102/mf-manifest.json' },
  ];
  const targets = [
    {
      app: { id: 'inventory' },
      baseUrl: 'http://localhost:62924',
      routes: { mfManifest: '/mf-manifest.json' },
    },
    {
      app: { id: 'finance' },
      baseUrl: 'http://localhost:62925',
      routes: { mfManifest: '/mf-manifest.json' },
    },
  ];
  /** @type {[string, string][]} */
  const resources = [
    ['manifest', '/mf-manifest.json'],
    ['remote-entry', '/remoteEntry.js'],
    ['exposed-chunk', '/static/js/async/__federation_expose_Widget.js'],
  ];
  const responses = targets.flatMap(target =>
    resources.map(([kind, route]) => ({
      kind,
      status: 200,
      url: `${target.baseUrl}${route}`,
    })),
  );

  assert.deepEqual(
    remoteFederationNetworkEvidence(remotes, targets, responses).map(remote => [
      remote.manifestUrl,
      remote.status,
    ]),
    [
      ['http://localhost:62924/mf-manifest.json', 'pass'],
      ['http://localhost:62925/mf-manifest.json', 'pass'],
    ],
  );
  assert.equal(
    remoteFederationNetworkEvidence(remotes, targets, responses.slice(0, -1))[1]
      ?.status,
    'fail',
  );
  assert.equal(
    remoteFederationNetworkEvidence(remotes, targets, [
      ...responses.filter(response => response.kind !== 'manifest'),
      {
        kind: 'manifest',
        status: 200,
        url: 'http://localhost:62924/wrong-mf-manifest.json',
      },
    ])[0]?.status,
    'fail',
  );
  assert.equal(
    remoteFederationNetworkEvidence(
      [{ id: 'inventory', manifestUrl: 'not-a-url' }],
      targets,
      responses,
    )[0]?.status,
    'fail',
  );
  assert.equal(
    remoteFederationNetworkEvidence(
      [
        {
          id: 'missing',
          manifestUrl: 'http://localhost:4103/mf-manifest.json',
        },
      ],
      targets,
      responses,
    )[0]?.status,
    'fail',
  );

  assert.equal(
    remoteFederationNetworkEvidence(
      remotes,
      targets,
      responses.map(response =>
        response.kind === 'manifest' ? { ...response, status: 302 } : response,
      ),
    )[0]?.status,
    'fail',
  );
  const workerdTargets = targets.map(target => ({
    ...target,
    baseUrl: target.baseUrl.replace('localhost', '127.0.0.1'),
  }));
  assert.deepEqual(
    remoteFederationNetworkEvidence(
      remotes,
      workerdTargets,
      responses,
      'workerd',
    ).map(remote => remote.status),
    ['pass', 'pass'],
  );
  assert.equal(
    remoteFederationNetworkEvidence(remotes, workerdTargets, responses)[0]
      ?.status,
    'fail',
  );
  /** @param {string} host */
  const replaceInventoryHost = host =>
    responses.map(response => ({
      ...response,
      url: response.url.replace('localhost:62924', host),
    }));
  assert.equal(
    remoteFederationNetworkEvidence(
      remotes,
      workerdTargets,
      replaceInventoryHost('localhost:62926'),
      'workerd',
    )[0]?.status,
    'fail',
  );
  assert.equal(
    remoteFederationNetworkEvidence(
      remotes,
      workerdTargets,
      replaceInventoryHost('example.com:62924'),
      'workerd',
    )[0]?.status,
    'fail',
  );
  assert.equal(
    remoteFederationNetworkEvidence(
      remotes,
      workerdTargets,
      responses.filter(
        response => response.url !== 'http://localhost:62924/mf-manifest.json',
      ),
      'workerd',
    )[0]?.status,
    'fail',
  );
});

/** @param {import('node:net').Server} server */
async function listenLocal(server) {
  const listening = once(server, 'listening');
  server.listen({ host: '127.0.0.1', port: 0 });
  await listening;
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return address.port;
}

test('SSR and manifest retries survive forward wall clock adjustments', t => {
  let wallTime = 0;
  t.mock.method(Date, 'now', () => wallTime);
  const target = {
    app: { id: 'inventory' },
    baseUrl: 'http://localhost',
    routes: { ssr: '/en', mfManifest: '/mf-manifest.json' },
  };
  /** @type {string[]} */
  const attempts = [];
  return httpValidateModule
    .waitForTarget(target, {
      fetchImpl: url => {
        const route = new URL(url).pathname;
        const retry = attempts.includes(route);
        attempts.push(route);
        if (!retry) wallTime += 3_600_000;
        return Promise.resolve(
          new Response('{}', { status: retry ? 200 : 503 }),
        );
      },
      requireManifest: true,
      retryDelayMs: 1,
      timeoutMs: 10_000,
    })
    .then(() => {
      assert.deepEqual(attempts, [
        '/en',
        '/en',
        '/mf-manifest.json',
        '/mf-manifest.json',
      ]);
    });
});

test('SSR readiness reports bounded real HTTP failure evidence without weakening marker checks', async t => {
  const { BrowserSmokeError, waitForTarget } = runBrowserSmokeModule;
  const server = http.createServer((request, reply) => {
    assert.ok(request.url !== undefined);
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (pathname === '/redirect') {
      reply.writeHead(302, { location: '/missing?token=redirect-secret' });
      reply.end();
      return;
    }
    reply.writeHead(pathname === '/not-found' ? 404 : 200, {
      'content-type': 'text/html; charset=utf-8',
      'x-modernjs-render': pathname === '/fallback' ? 'client' : 'server',
      'x-modern-ssr-fallback': '1;reason=error',
      'set-cookie': 'session=header-secret',
      'x-private-debug': 'private-header-secret',
    });
    reply.end(
      pathname === '/correct'
        ? '<p data-build-marker="expected-build">ready</p>'
        : pathname === '/foreign'
          ? '<p data-build-marker="other-build">foreign</p>'
          : '<html><body>marker absent API_TOKEN=body-secret /login?code=query-secret http://url-user:url-password@127.0.0.1/private?code=absolute-secret <script>window.state = "script-secret";</script><input type="password" value="form-secret"><input type="password" value="prefix>credential-suffix"><div title=\'single>attribute-secret\'>text</div>' +
            'x'.repeat(2_000) +
            'omitted-tail</body></html>',
    );
  });
  const port = await listenLocal(server);
  t.after(() => server[Symbol.asyncDispose]());
  const baseUrl = `http://127.0.0.1:${port}`;
  const target = {
    app: { id: 'inventory', marker: { build: 'expected-build' } },
    baseUrl,
    routes: { mfManifest: '/mf-manifest.json', ssr: '/correct' },
  };
  await waitForTarget(target, {
    fetchImpl: fetch,
    retryDelayMs: 1,
    timeoutMs: 1_000,
  });

  for (const route of [
    '/missing',
    '/not-found',
    '/redirect',
    '/foreign',
    '/fallback',
  ]) {
    await t.test(route, () =>
      assert.rejects(
        waitForTarget(
          {
            ...target,
            routes: { ...target.routes, ssr: `${route}?token=request-secret` },
          },
          {
            fetchImpl: fetch,
            retryDelayMs: 1,
            ...(route === '/fallback'
              ? {
                  serverExit: once(server, 'close').then(() => ({
                    exitCode: 0,
                    signal: null,
                  })),
                }
              : {}),
            timeoutMs: 100,
          },
        ),
        error => {
          assert.ok(error instanceof BrowserSmokeError);
          assert.match(error.message, /did not become reachable/);
          assert.match(
            error.message,
            route === '/foreign'
              ? /foreign SSR build marker other-build/
              : /missing SSR build marker/,
          );
          assert.ok('ssrResponse' in error.details);
          const evidence = error.details.ssrResponse;
          assert.ok(typeof evidence === 'object' && evidence !== null);
          assert.ok('requestedUrl' in evidence && 'finalUrl' in evidence);
          assert.ok('status' in evidence && 'contentType' in evidence);
          assert.ok('headers' in evidence && 'bodyPreview' in evidence);
          assert.ok(typeof evidence.bodyPreview === 'string');
          assert.equal(evidence.requestedUrl, `${baseUrl}${route}`);
          assert.equal(
            evidence.finalUrl,
            `${baseUrl}${route === '/redirect' ? '/missing' : route}`,
          );
          assert.equal(evidence.status, route === '/not-found' ? 404 : 200);
          assert.equal(evidence.contentType, 'text/html; charset=utf-8');
          assert.deepEqual(evidence.headers, {
            'x-modernjs-render': route === '/fallback' ? 'client' : 'server',
            'x-modern-ssr-fallback': '1;reason=error',
          });
          assert.ok(evidence.bodyPreview.length <= 1_024);
          assert.match(error.message, /SSR response:/);
          assert.ok(error.message.includes(JSON.stringify(evidence)));
          assert.doesNotMatch(
            JSON.stringify(error),
            /request-secret|redirect-secret|header-secret|body-secret|query-secret|absolute-secret|url-user|url-password|script-secret|form-secret|credential-suffix|attribute-secret|omitted-tail/,
          );
          assert.doesNotMatch(
            error.message,
            /request-secret|redirect-secret|header-secret|body-secret|query-secret|absolute-secret|url-user|url-password|script-secret|form-secret|credential-suffix|attribute-secret|omitted-tail/,
          );
          return true;
        },
      ),
    );
  }
});

test('cold SSR cannot use an error page or a matching marker from a foreign origin', async () => {
  const [target] = runBrowserSmokeModule.createSmokeTargets(
    createContract(),
  ).targets;
  assert.ok(target);
  for (const [status, url] of /** @type {const} */ ([
    [404, `${target.baseUrl}/en`],
    [200, 'https://foreign.example/en'],
  ])) {
    const fetchImpl = async () => ({
      ok: status === 200,
      status,
      url,
      text: async () => html(),
    });
    await assert.rejects(
      httpValidateModule.waitForTarget(target, {
        fetchImpl,
        retryDelayMs: 1,
        timeoutMs: 15,
      }),
      /Unexpected SSR response/u,
    );
    await assert.rejects(
      httpValidateModule.validateHttpTarget(target, { fetchImpl }),
      /SSR route returned HTTP/u,
    );
  }
});

test('fails readiness immediately when the owned serve process exits', async () => {
  const { BrowserSmokeError, createSmokeTargets, waitForTarget } =
    runBrowserSmokeModule;
  const [target] = createSmokeTargets(createContract()).targets;
  assert.ok(target);
  const root = tempRoot();
  const logPath = path.join(root, 'shell-serve.log');
  fs.writeFileSync(
    logPath,
    `${'discard-me\n'.repeat(2_000)}NPM_TOKEN=do-not-copy-me\nError: Cannot find module '@modern-js/prod-server'\n`,
  );

  /** @type {PromiseWithResolvers<Response>} */
  const pendingFetch = Promise.withResolvers();
  try {
    await assert.rejects(
      () =>
        waitForTarget(target, {
          fetchImpl: () => pendingFetch.promise,
          retryDelayMs: 1,
          serverExit: Promise.resolve({ exitCode: 1, signal: null }),
          serverLogPath: logPath,
          timeoutMs: 1_000,
        }),
      error => {
        assert.ok(error instanceof BrowserSmokeError);
        assert.match(error.message, /serve process exited before readiness/);
        assert.match(
          error.message,
          /Cannot find module '@modern-js\/prod-server'/,
        );
        assert.match(error.message, new RegExp(logPath.replaceAll('/', '\\/')));
        assert.doesNotMatch(error.message, /do-not-copy-me/);
        assert.match(error.message, /NPM_TOKEN=\[REDACTED\]/);
        assert.ok('exitCode' in error.details && 'logPath' in error.details);
        assert.ok(
          'logTail' in error.details &&
            typeof error.details.logTail === 'string',
        );
        assert.equal(error.details.exitCode, 1);
        assert.equal(error.details.logPath, logPath);
        assert.ok(error.details.logTail.length <= 8_192);
        return true;
      },
    );
  } finally {
    pendingFetch.resolve(new Response(html()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects occupied local smoke ports before startup', async () => {
  const { assertLocalPortsAvailable } = runBrowserSmokeModule;
  const server = net.createServer();
  const port = await listenLocal(server);

  try {
    await assert.rejects(
      () =>
        assertLocalPortsAvailable([
          {
            app: { id: 'shell-super-app' },
            baseUrl: `http://localhost:${port}`,
            port,
          },
        ]),
      /local smoke port .* is already in use/,
    );
  } finally {
    await server[Symbol.asyncDispose]();
  }
});

test('HTTP smoke needs no public shell manifest and still validates producer, locale and backend command', async t => {
  const { createSmokeTargets, validateHttpTarget, waitForTarget } =
    runBrowserSmokeModule;
  const contract = createContract();
  const [shell] = contract.apps;
  assert.ok(shell);
  const jsonSmokeChecks = [
    {
      body: { sku: 'TRACTOR-1' },
      expect: { 'item.sku': 'TRACTOR-1' },
      id: 'backend-domain-command',
      method: 'POST',
      route: '/shell-api/command',
    },
  ];
  const cloudflare = { ...shell.deploy.cloudflare, jsonSmokeChecks };
  const [target] = createSmokeTargets({
    apps: [{ ...shell, deploy: { cloudflare } }],
  }).targets;
  assert.ok(target);
  /** @type {Record<string, string>} */
  const routes = {
    '/en': html(),
    '/locales/en/shell.json': '{"shell":{"title":"Shell"}}',
    '/mf-manifest.json': JSON.stringify({
      metaData: { remoteEntry: { name: 'remoteEntry.js', path: '' } },
      exposes: [{ path: './Widget' }],
    }),
  };
  const server = http.createServer(async (request, reply) => {
    if (
      request.url === '/shell-api/command' &&
      request.method === 'POST' &&
      request.headers['content-type'] === 'application/json'
    ) {
      let body = '';
      for await (const chunk of request) body += chunk;
      reply.end(`{"item":${body}}`);
      return;
    }
    const route = request.url;
    if (route === undefined || !Object.hasOwn(routes, route)) {
      reply.statusCode = 500;
      reply.end();
      return;
    }
    reply.end(routes[route]);
  });
  const port = await listenLocal(server);
  t.after(() => server[Symbol.asyncDispose]());
  target.baseUrl = `http://127.0.0.1:${port}`;
  const assertions = await validateHttpTarget(target);
  const passed = assertions
    .filter(item => item.status === 'pass')
    .map(item => item.type);
  for (const type of [
    'ssr-route',
    'ui-marker-html',
    'css-root-marker',
    'locale-json',
    'backend-json-smoke',
  ]) {
    assert.ok(passed.includes(type), type);
  }
  assert.ok(!passed.includes('mf-manifest'));
  const producer = {
    ...target,
    app: { ...target.app, moduleFederation: { exposes: ['./Widget'] } },
  };
  const manifestChecks = await validateHttpTarget(producer);
  for (const type of ['mf-manifest', 'mf-manifest-json'])
    assert.ok(
      manifestChecks.some(item => item.type === type && item.status === 'pass'),
    );
  routes['/mf-manifest.json'] = JSON.stringify({ exposes: [], remotes: [{}] });
  await assert.rejects(validateHttpTarget(producer), /public producer/u);
  routes['/mf-manifest.json'] = '<html>not ready</html>';
  await assert.rejects(
    validateHttpTarget(producer),
    /MF manifest is not valid JSON/u,
  );
  await validateHttpTarget(target);
  await assert.rejects(
    waitForTarget(producer, {
      fetchImpl: fetch,
      requireManifest: true,
      retryDelayMs: 1,
      timeoutMs: 100,
    }),
    /did not publish a ready MF manifest/,
  );
  delete routes['/en'];
  await assert.rejects(
    validateHttpTarget(target),
    /SSR route returned HTTP 500/,
  );
});

test('extracts the rendered title from REST and RPC API response JSON', () => {
  const { extractBackendDrivenTitle } = browserValidateModule;

  assert.equal(
    extractBackendDrivenTitle({
      items: [{ title: 'REST backend value' }],
    }),
    'REST backend value',
  );
  assert.equal(
    extractBackendDrivenTitle([
      17,
      {
        _tag: 'Success',
        value: {
          items: [{ title: 'RPC backend value' }],
        },
      },
    ]),
    'RPC backend value',
  );
  assert.equal(extractBackendDrivenTitle({ items: [] }), undefined);
});

test('a consuming shell requires network proof even without a public manifest or verticalRefs', () => {
  const contract = createContract();
  const [shell] = contract.apps;
  assert.ok(shell);
  shell.moduleFederation.remotes.push({ id: 'inventory' });
  const evidence = runtimeEvidenceModule.createRuntimeEvidence({
    contract,
    platform: 'node',
    projectDir: __dirname,
    results: [
      { appId: shell.id, assertions: [{ type: 'ssr-route', status: 'pass' }] },
    ],
  });
  assert.equal(evidence.ssr?.status, 'pass');
  assert.equal(evidence['browser-mf']?.status, 'fail');
});

test('strict runtime evidence fails closed when executed results omit required dimensions', () => {
  const { assertStrictRuntimeEvidence } = runBrowserSmokeModule;
  const { createRuntimeEvidence } = runtimeEvidenceModule;
  const root = tempRoot();
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      dependencies: {
        '@module-federation/bridge-react': '2.8.0',
        '@module-federation/modern-js-v3': '2.8.0',
        '@module-federation/runtime': '2.8.0',
      },
    }),
  );
  const contract = createContract();
  assert.ok(contract.apps[0]);
  const inventory = {
    ...contract.apps[0],
    id: 'inventory',
    kind: 'vertical',
    path: 'verticals/inventory',
    moduleFederation: {
      ...contract.apps[0].moduleFederation,
      exposes: ['./Widget'],
    },
  };
  contract.apps.push(inventory);
  /** @param {string} type */
  const pass = type => ({ status: 'pass', type });
  const results = [
    {
      appId: 'shell-super-app',
      assertions: [pass('ssr-route'), pass('shell-mf-network-evidence')],
    },
    {
      appId: 'inventory',
      assertions: [
        pass('ssr-route'),
        pass('mf-manifest'),
        pass('effect-readiness'),
        pass('backend-json-smoke'),
        pass('backend-federation-network'),
      ],
    },
  ];

  try {
    const evidence = createRuntimeEvidence({
      artifactMode: 'source',
      contract,
      platform: 'node',
      projectDir: root,
      results,
    });

    assert.equal(evidence.ssr?.status, 'pass');
    assert.equal(evidence['browser-mf']?.status, 'pass');
    assert.equal(evidence.api?.status, 'pass');
    assert.equal(evidence.backend?.status, 'pass');
    assert.equal(evidence['backend-driven-ui']?.status, 'fail');
    assert.equal(evidence['failure-isolation']?.status, 'fail');
    assert.equal(evidence['release-identity'].status, 'fail');
    assert.deepEqual(evidence.ssr?.verticalIds, ['inventory']);
    assert.equal(evidence.ssr?.artifactMode, 'source');
    assert.equal(evidence.ssr?.platform, 'node');
    assert.throws(
      () => assertStrictRuntimeEvidence(evidence),
      /Strict runtime evidence failed: backend-driven-ui, failure-isolation, release-identity/,
      'the standalone strict runner must not report pass when embedded evidence failed',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Node backend proof uses the live browser servers and rejects file-loaded federation', t => {
  const { runNodeBackendFederationProof } = backendEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const item = createNodeBackendProofResult();
  const runProof = () =>
    runNodeBackendFederationProof({
      artifactDir: path.join(root, 'artifacts'),
      projectDir: root,
      spawnSyncImpl(_command, _args, { env }) {
        assert.ok(env);
        assert.equal(env['ULTRAMODERN_NODE_PROOF_SERVER_MODE'], 'existing');
        writeJson(
          root,
          '.codex/reports/node-backend-federation-proof/proof.json',
          {
            schemaVersion: 1,
            status: 'pass',
            target: '.output/node',
            results: [item],
          },
        );
        return { status: 0 };
      },
    })[0];
  const assertion = runProof();
  assert.ok(assertion);
  assert.equal(assertion.type, 'backend-federation-network');
  assert.equal(assertion.status, 'pass');
  item.runtimeEntry = 'file:///tmp/inventory/backendRemoteEntry.cjs';
  assert.equal(runProof()?.status, 'fail');
});

test('canonical backend proof shape contract rejects missing live correlation while executed-envelope verification owns digest recomputation', () => {
  const { validateNodeBackendFederationProofResult } =
    backendProofContractModule;
  const valid = createNodeBackendProofResult();
  assert.equal(validateNodeBackendFederationProofResult(valid).ok, true);

  /** @type {Partial<typeof valid>} */
  const forged = structuredClone(valid);
  delete forged.releaseEnvelope;
  delete forged.liveArtifacts;
  delete forged.liveApi;
  const validation = validateNodeBackendFederationProofResult(forged);
  assert.equal(validation.ok, false);
  assert.match(
    validation.failures.join('\n'),
    /release envelope|live artifact|live API/i,
  );

  const wrongOrigin = createNodeBackendProofResult();
  wrongOrigin.liveApi.url =
    'https://forged.example/inventory-api/inventory/readiness';
  assert.equal(validateNodeBackendFederationProofResult(wrongOrigin).ok, false);

  const traversingEnvelope = createNodeBackendProofResult();
  traversingEnvelope.releaseEnvelope.path =
    '../release/microvertical-release-envelope.json';
  assert.equal(
    validateNodeBackendFederationProofResult(traversingEnvelope).ok,
    false,
  );

  const crossOrigin = createNodeBackendProofResult();
  crossOrigin.runtimeEntry = 'https://forged.example/backendRemoteEntry.cjs';
  assert.equal(
    validateNodeBackendFederationProofResult(crossOrigin).ok,
    false,
    'the runtime entry must match the declared container identity',
  );

  for (const logicalPath of ['/api/index.js', 'api/nested/../../outside.js']) {
    const unsafeArtifactPath = createNodeBackendProofResult();
    assert.ok(unsafeArtifactPath.liveApi.apiBackendArtifacts[0]);
    unsafeArtifactPath.liveApi.apiBackendArtifacts[0].logicalPath = logicalPath;
    assert.equal(
      validateNodeBackendFederationProofResult(unsafeArtifactPath).ok,
      false,
      `unsafe API artifact path must fail: ${JSON.stringify(logicalPath)}`,
    );
  }

  const malformedDigest = createNodeBackendProofResult();
  malformedDigest.releaseEnvelope.envelopeDigest = 'not-a-sha256';
  malformedDigest.liveApi.envelopeDigest = 'not-a-sha256';
  assert.equal(
    validateNodeBackendFederationProofResult(malformedDigest).ok,
    false,
    'the shape contract must require a SHA-256 reference even though runtime-evidence recomputes it from executed bytes',
  );
});

test('Node backend proof correlates loopback transport separately from exact public artifact identities', () => {
  const { validateNodeBackendFederationProofResult } =
    backendProofContractModule;
  const valid = createNodeBackendProofResult();
  valid.manifestUrl =
    'https://stage.example.test//edge/inventory/backend-mf-manifest.json?revision=1#manifest';
  valid.containerEntry =
    'https://stage.example.test//edge/inventory/backendRemoteEntry.cjs?revision=1#entry';
  valid.runtimeEntry = valid.containerEntry;
  valid.liveArtifacts.manifest.url = valid.manifestUrl;
  valid.liveArtifacts.container.url = valid.containerEntry;
  assert.deepEqual(validateNodeBackendFederationProofResult(valid), {
    appId: 'inventory',
    failures: [],
    ok: true,
  });
  /** @type {((proof:typeof valid)=>void)[]} */
  const transportChanges = [
    proof => {
      Reflect.deleteProperty(proof.liveArtifacts.manifest, 'transportUrl');
    },
    proof => {
      proof.liveArtifacts.container.transportUrl = proof.containerEntry;
    },
    proof => {
      proof.liveArtifacts.container.transportUrl =
        'http://127.0.0.1:3022/backendRemoteEntry.cjs';
    },
    proof => {
      proof.liveArtifacts.manifest.transportUrl =
        'http://127.0.0.1:3021/other/backend-mf-manifest.json';
    },
    proof => {
      proof.liveArtifacts.container.transportUrl += '?revision=1';
    },
    proof => {
      proof.liveArtifacts.container.transportUrl += '#entry';
    },
    proof => {
      proof.liveArtifacts.container.transportUrl =
        'http://user:secret@127.0.0.1:3021/backendRemoteEntry.cjs';
    },
    proof => {
      proof.liveArtifacts.manifest.url = proof.manifestUrl.replace(
        'revision=1',
        'revision=2',
      );
    },
    proof => {
      proof.liveApi.url =
        'https://stage.example.test/inventory-api/inventory/readiness';
    },
    proof => {
      proof.liveApi.url =
        'http://127.0.0.1:3022/inventory-api/inventory/readiness';
    },
    proof => {
      proof.liveApi.url += '?redirect=stage';
    },
    proof => {
      proof.liveApi.url += '#readiness';
    },
  ];
  for (const mutate of transportChanges) {
    const forged = structuredClone(valid);
    mutate(forged);
    assert.equal(validateNodeBackendFederationProofResult(forged).ok, false);
  }
});

test('Node backend proof accepts native RPC operations only when live URL, envelope, and backend artifacts remain bound', () => {
  const { validateNodeBackendFederationProofResult } =
    backendProofContractModule;
  const base = createNodeBackendProofResult();
  const valid = {
    ...base,
    liveApi: {
      method: 'RPC',
      protocol: 'rpc',
      serialization: 'json',
      group: 'inventory',
      route: '/inventory-api/rpc',
      url: 'http://127.0.0.1:3021/inventory-api/rpc',
      operations: [
        { method: 'list', itemId: 'starter-inventory', status: 'pass' },
        { method: 'get', itemId: 'starter-inventory', status: 'pass' },
        {
          method: 'get',
          errorTag: 'InventoryNotFoundRpc',
          missingId: '__missing__',
          status: 'pass',
        },
      ],
      envelopeDigest: base.releaseEnvelope.envelopeDigest,
      apiBackendArtifacts: base.liveApi.apiBackendArtifacts,
      status: 'pass',
    },
  };
  assert.ok(valid.smokeChecks[0]);
  valid.smokeChecks[0].method = 'POST';
  valid.smokeChecks[0].route = '/inventory-api/rpc';
  assert.equal(validateNodeBackendFederationProofResult(valid).ok, true);
  /** @type {((proof:typeof valid)=>void)[]} */
  const rpcChanges = [
    proof => {
      assert.ok(proof.liveApi.operations[2]);
      proof.liveApi.operations[2].errorTag = 'OtherNotFoundRpc';
    },
    proof => {
      proof.liveApi.url = 'http://localhost:3022/inventory-api/rpc';
    },
    proof => {
      proof.liveApi.envelopeDigest = 'f'.repeat(64);
    },
    proof => {
      proof.liveApi.apiBackendArtifacts = [];
    },
  ];
  for (const mutate of rpcChanges) {
    const forged = structuredClone(valid);
    mutate(forged);
    assert.equal(validateNodeBackendFederationProofResult(forged).ok, false);
  }
});

test('workerd RPC response evidence requires the declared POST result without inventing a release marker', () => {
  const { verifyWorkerdResponse } = runtimeEvidenceModule;
  const app = {
    id: 'inventory',
    api: { protocol: 'rpc' },
    deploy: { cloudflare: { routes: { rpc: '/inventory-api/rpc' } } },
  };
  const check = {
    method: 'POST',
    route: '/inventory-api/rpc',
    body: {
      jsonrpc: '2.0',
      id: 'inventory-cloudflare-proof',
      method: 'list',
      params: { limit: 1 },
    },
    expect: {
      id: 'inventory-cloudflare-proof',
      'result.items.0.id': 'starter-inventory',
    },
  };
  /** @param {unknown} body */
  const evidence = body => {
    const bytes = Buffer.from(JSON.stringify(body));
    return {
      bodyBase64: bytes.toString('base64'),
      byteLength: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      status: 200,
    };
  };
  const response = evidence({
    jsonrpc: '2.0',
    id: check.body.id,
    result: { items: [{ id: 'starter-inventory', title: 'Real RPC item' }] },
  });
  assert.doesNotThrow(() =>
    verifyWorkerdResponse(response, app, {}, 'direct', check),
  );
  assert.throws(
    () =>
      verifyWorkerdResponse(
        evidence({
          jsonrpc: '2.0',
          id: check.body.id,
          result: { items: [{ id: 'other-app' }] },
        }),
        app,
        {},
        'direct',
        check,
      ),
    /declared POST smoke check/u,
  );
  assert.throws(
    () =>
      verifyWorkerdResponse(
        { ...response, releaseMarker: { appId: 'inventory' } },
        app,
        {},
        'direct',
        check,
      ),
    /declared POST smoke check/u,
  );
});

test('workerd API proof requires the actual service binding or an unbound headless worker', () => {
  const { assertWorkerdApiProofTarget } = runtimeEvidenceModule;
  const app = { id: 'inventory', surfaceProfile: 'api-only' };
  const worker = 'fixture-inventory';
  const envelopeDigest = 'a'.repeat(64);
  const target = { appId: app.id, envelopeDigest, worker };
  const direct = { directTarget: target };
  assert.equal(
    assertWorkerdApiProofTarget(direct, app, worker, envelopeDigest),
    'direct',
  );
  assert.throws(
    () => assertWorkerdApiProofTarget(direct, app, worker, 'b'.repeat(64)),
    /not tied to its Miniflare worker identity/u,
  );
  assert.throws(
    () =>
      assertWorkerdApiProofTarget(
        direct,
        { ...app, surfaceProfile: 'full-stack' },
        worker,
        envelopeDigest,
      ),
    /omitted a required service binding/u,
  );
  const binding = { binding: 'VERTICAL_INVENTORY_WORKER', service: worker };
  assert.throws(
    () =>
      assertWorkerdApiProofTarget(direct, app, worker, envelopeDigest, binding),
    /not tied to its Miniflare worker identity/u,
  );
  const bound = {
    binding: binding.binding,
    bindingTarget: target,
    throughShell: { status: 200 },
  };
  assert.equal(
    assertWorkerdApiProofTarget(bound, app, worker, envelopeDigest, binding),
    'service-binding',
  );
  assert.throws(
    () =>
      assertWorkerdApiProofTarget(
        { ...bound, binding: 'OTHER_WORKER' },
        app,
        worker,
        envelopeDigest,
        binding,
      ),
    /does not match its deployed worker configuration/u,
  );
});

test('workerd correlation accepts reordered exact identity and binds each mixed-topology shell', t => {
  const { verifyWorkerdRuntimeCorrelation } = runtimeEvidenceModule;
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = writeJson.bind(null, root);

  const worker = 'fixture-inventory';
  const digest = 'a'.repeat(64);
  const identity = {
    buildMarker: '4'.repeat(64),
    releaseVersion: '1',
    sourceRevision: '5'.repeat(40),
    unitId: 'fixture/inventory',
  };
  const check = {
    id: 'rpc-readiness',
    method: 'POST',
    route: '/rpc',
    body: { jsonrpc: '2.0', id: 'proof', method: 'list', params: {} },
    expect: { id: 'proof', 'result.items.0.id': 'item' },
  };
  const app = {
    id: 'inventory',
    path: 'verticals/inventory',
    surfaceProfile: 'api-only',
    api: { protocol: 'rpc' },
    deploy: {
      cloudflare: { routes: { rpc: '/rpc' }, jsonSmokeChecks: [check] },
    },
  };
  const shells = [
    { id: 'shell-ui', path: 'apps/shell-ui', verticalRefs: ['catalog'] },
    { id: 'shell-api', path: 'apps/shell-api', verticalRefs: [] },
  ];
  write('topology/reference-topology.json', {
    shell: shells[0],
    shells: [shells[1]],
  });
  write('apps/shell-ui/.output/cloudflare/wrangler.json', { services: [] });
  const binding = { binding: 'INVENTORY_WORKER', service: worker };
  write('apps/shell-api/.output/cloudflare/wrangler.json', {
    services: [binding],
  });
  const body = Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'proof',
      result: { items: [{ id: 'item' }] },
    }),
  );
  const response = {
    bodyBase64: body.toString('base64'),
    byteLength: body.length,
    sha256: crypto.createHash('sha256').update(body).digest('hex'),
    status: 200,
  };
  const target = { appId: app.id, envelopeDigest: digest, worker };
  const modules = [
    {
      logicalPath: 'server/index.mjs',
      byteLength: 1,
      sha256: 'b'.repeat(64),
      type: 'ESModule',
    },
    {
      logicalPath: 'worker/__modern_bff_effect.js',
      byteLength: 1,
      sha256: 'c'.repeat(64),
      type: 'ESModule',
    },
  ];
  const report = {
    schemaVersion: 3,
    runtime: 'workerd',
    verticalProofs: [],
    staticProofs: [],
    executions: [
      {
        appId: app.id,
        modulesRoot: 'verticals/inventory/.output/cloudflare',
        envelopePath:
          'verticals/inventory/.output/cloudflare/release/microvertical-release-envelope.json',
        apiBackend: ['worker/__modern_bff_effect.js'],
        envelopeDigest: digest,
        identity: {
          unitId: identity.unitId,
          buildMarker: identity.buildMarker,
          sourceRevision: identity.sourceRevision,
          releaseVersion: identity.releaseVersion,
        },
        worker,
        main: 'server/index.mjs',
        modules,
      },
    ],
    apiProofs: [
      {
        ...check,
        appId: app.id,
        shellId: 'shell-ui',
        directTarget: target,
        direct: response,
      },
      {
        ...check,
        appId: app.id,
        shellId: 'shell-api',
        binding: binding.binding,
        bindingTarget: target,
        direct: response,
        throughShell: response,
      },
    ],
  };
  const reportPath =
    '.codex/reports/cloudflare-workerd-ssr/composition-proof.json';
  const location = {
    envelope: {
      envelopeDigest: digest,
      identity,
      artifacts: modules.map(({ logicalPath, byteLength, sha256 }) => ({
        logicalPath,
        byteLength,
        sha256,
        kind: 'file',
      })),
      surfaces: {
        uiClient: [],
        ssr: [],
        apiBackend: ['worker/__modern_bff_effect.js'],
      },
    },
  };
  write(reportPath, report);
  assert.ok(report.executions[0]);
  assert.notEqual(
    JSON.stringify(report.executions[0].identity),
    JSON.stringify(location.envelope.identity),
  );
  assert.deepEqual(report.executions[0].identity, location.envelope.identity);
  assert.equal(
    verifyWorkerdRuntimeCorrelation(root, app, location).apiProofCount,
    2,
  );
  for (const invalidIdentity of [
    ...Object.entries(identity).map(([field, value]) => ({
      ...identity,
      [field]: `${value}-changed`,
    })),
    { ...identity, extra: 'unbound' },
    Object.fromEntries(
      Object.entries(identity).filter(([field]) => field !== 'unitId'),
    ),
    { ...identity, releaseVersion: 1 },
    [identity],
  ]) {
    const changed = structuredClone(report);
    assert.ok(changed.executions[0]);
    const execution = { ...changed.executions[0], identity: invalidIdentity };
    write(reportPath, {
      ...changed,
      executions: [execution, ...changed.executions.slice(1)],
    });
    assert.throws(
      () => verifyWorkerdRuntimeCorrelation(root, app, location),
      /workerd execution identity is invalid/u,
    );
  }
  write(reportPath, report);
  write('apps/shell-api/.output/cloudflare/wrangler.json', { services: [] });
  assert.throws(
    () => verifyWorkerdRuntimeCorrelation(root, app, location),
    /not tied to its Miniflare worker identity/u,
  );
  write('apps/shell-api/.output/cloudflare/wrangler.json', {
    services: [binding],
  });
  write(reportPath, {
    ...report,
    apiProofs: [
      report.apiProofs[0],
      { ...report.apiProofs[1], shellId: 'shell-ui' },
    ],
  });
  assert.throws(
    () => verifyWorkerdRuntimeCorrelation(root, app, location),
    /do not exactly match configured shell JSON smoke checks/u,
  );
});

test('finds duplicate stylesheet hrefs in browser validation', () => {
  const { findDuplicateStylesheetHrefs } = runBrowserSmokeModule;
  const duplicateHref = 'https://shell.example/static/app.css';

  assert.deepEqual(
    findDuplicateStylesheetHrefs([
      duplicateHref,
      'https://remote.example/static/remote.css',
      duplicateHref,
    ]),
    [{ count: 2, href: duplicateHref }],
  );
});
