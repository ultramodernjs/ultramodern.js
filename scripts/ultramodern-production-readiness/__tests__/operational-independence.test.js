const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

/** @type {typeof import('../operational-independence.mjs')} */
let proof;
test.before(async () => {
  proof = await import('../operational-independence.mjs');
});

/** @param {string | Uint8Array} bytes */
function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** @param {string} sourceRevision @param {string} buildMarker */
function createIdentity(sourceRevision, buildMarker) {
  return {
    unitId: 'proof/catalog',
    buildMarker,
    sourceRevision,
    releaseVersion: '0.1.0',
  };
}

/** @param {unknown} value @returns {string} */
function canonical(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  return `{${Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(',')}}`;
}

/** @param {string} envelopePath @param {ReturnType<typeof createEnvelopeFixture>['envelope']} envelope */
function reseal(envelopePath, envelope) {
  const payload = {
    schemaVersion: envelope.schemaVersion,
    kind: envelope.kind,
    target: envelope.target,
    identity: envelope.identity,
    ...(Object.hasOwn(envelope, 'ui') ? { ui: envelope.ui } : {}),
    artifacts: envelope.artifacts,
    surfaces: envelope.surfaces,
  };
  envelope.envelopeDigest = digest(Buffer.from(canonical(payload)));
  fs.writeFileSync(envelopePath, `${JSON.stringify(envelope, null, 2)}\n`);
}

/** @param {import('node:test').TestContext} t @param {string} name */
function makeRoot(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// A real `node` release tree plus envelope/carrier metadata re-derived from bytes.
/** @param {string} root */
function createEnvelopeFixture(
  root,
  {
    uiEnabled = true,
    apiEnabled = true,
    target = 'node',
    appId = 'catalog',
    buildMarker = '0123456789abcdef',
    identity = createIdentity('a'.repeat(40), buildMarker),
  } = {},
) {
  const renderer = {
    rendererIdentity: {
      renderer: 'react',
      appId,
      entryName: 'main',
      protocolVersion: 1,
      buildId: identity.buildMarker,
    },
    rendererProfile: {
      renderer: 'react',
      protocolVersion: 1,
      compiler: { name: '@rsbuild/plugin-react', version: '2.1.2' },
      hydration: { name: 'react-dom', version: '19.3.0' },
      router: {
        name: '@tanstack/react-router',
        version: '1.170.44',
        coreName: '@tanstack/router-core',
        coreVersion: '1.171.37',
      },
    },
  };
  const provider = {
    framework: 'tanstack',
    ...renderer.rendererProfile.router,
  };
  const ui = {
    ...renderer,
    routerBindings: {
      main: {
        owner: '@fixture/tanstack-router-owner',
        evidence: 'file-routes',
        defaultProvider: provider,
        providers: [provider],
      },
    },
  };
  const deliveryUnit = {
    appId: ui.rendererIdentity.appId,
    build: identity.buildMarker,
    buildMarker: identity.buildMarker,
    deployProfile: 'cloudflare-ssr-mf-effect-v1',
    kind: 'microvertical-delivery-unit',
    packageName: `@fixture/${appId}`,
    schemaVersion: 1,
    sourceRevision: identity.sourceRevision,
    unitId: identity.unitId,
    version: identity.releaseVersion,
  };
  /** @type {Record<string,string>} */
  const runtimes = {
    'public/client.js': 'browser',
    'server/ssr.js': target === 'node' ? 'nodejs' : 'workerd',
    'api/index.js': 'nodejs',
    'backend-mf-manifest.json': 'module-federation-manifest',
    'backendRemoteEntry.cjs': 'nodejs',
    'node_modules/@bleedingdev/runtime/package.json': 'nodejs-deployment',
    'ultramodern-build.json': 'release-identity-metadata',
  };
  /** @type {Record<string,string>} */
  const files = {
    'public/client.js': `export const identity=${JSON.stringify(identity)};`,
    'server/ssr.js': `export const identity=${JSON.stringify(identity)};`,
    'api/index.js': `module.exports=${JSON.stringify(identity)};`,
    'backend-mf-manifest.json': JSON.stringify({ identity }),
    'backendRemoteEntry.cjs': `module.exports=${JSON.stringify(identity)};`,
    'node_modules/@bleedingdev/runtime/package.json': JSON.stringify({
      name: '@bleedingdev/runtime',
      version: '1.0.0',
    }),
    'ultramodern-build.json': JSON.stringify({
      schemaVersion: 2,
      kind: 'ultramodern-build-artifact',
      deliveryUnit,
      surfaces: {
        api: { ...deliveryUnit, surface: 'api' },
        ...(uiEnabled ? { ui: { ...deliveryUnit, surface: 'ui', ...ui } } : {}),
      },
    }),
  };
  if (uiEnabled) {
    const prefix = target === 'node' ? '' : 'server/';
    const deployment =
      target === 'node' ? 'nodejs-deployment' : 'cloudflare-deployment';
    const route = {
      entryName: 'main',
      urlPath: '/en',
      isSSR: true,
      [target === 'node' ? 'bundle' : 'worker']: 'server/ssr.js',
    };
    files[`${prefix}route.json`] = JSON.stringify({ routes: [route] });
    files[`${prefix}routes-manifest.json`] = JSON.stringify({
      routeAssets: { main: { assets: ['public/client.js'] } },
    });
    runtimes[`${prefix}route.json`] = deployment;
    runtimes[`${prefix}routes-manifest.json`] = deployment;
  } else {
    delete files['public/client.js'];
    delete files['server/ssr.js'];
  }
  if (!apiEnabled) {
    delete files['api/index.js'];
    delete files['backend-mf-manifest.json'];
    delete files['backendRemoteEntry.cjs'];
  }
  for (const [logicalPath, source] of Object.entries(files)) {
    const filePath = path.join(root, logicalPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source);
  }
  /** @type {Array<{logicalPath:string,runtime:string} & ({kind:'file',byteLength:number,sha256:string}|{kind:'symbolic-link',linkTarget:string,targetKind:string,targetLogicalPath:string})>} */
  const artifacts = Object.keys(files)
    .sort()
    .map(logicalPath => {
      const bytes = fs.readFileSync(path.join(root, logicalPath));
      const runtime = runtimes[logicalPath];
      assert.ok(runtime);
      return {
        kind: /** @type {const} */ ('file'),
        logicalPath,
        runtime,
        byteLength: bytes.byteLength,
        sha256: digest(bytes),
      };
    });
  const aliasPath = path.join(root, 'node_modules/@modern-js/runtime');
  fs.mkdirSync(path.dirname(aliasPath), { recursive: true });
  fs.symlinkSync('../@bleedingdev/runtime', aliasPath, 'dir');
  artifacts.push({
    kind: 'symbolic-link',
    linkTarget: '../@bleedingdev/runtime',
    logicalPath: 'node_modules/@modern-js/runtime',
    runtime: 'nodejs-deployment',
    targetKind: 'directory',
    targetLogicalPath: 'node_modules/@bleedingdev/runtime',
  });
  const carrierSurfaces = {
    'api/index.js': ['apiBackend'],
    'backend-mf-manifest.json': ['backendFederation'],
    'backendRemoteEntry.cjs': ['backendFederation'],
    'public/client.js': ['uiClient'],
    'server/ssr.js': ['ssr'],
  };
  const carrierMetadata = {
    schemaVersion: 1,
    kind: 'ultramodern-release-identity-carriers',
    identity,
    carriers: Object.entries(carrierSurfaces)
      .filter(([logicalPath]) => Object.hasOwn(files, logicalPath))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([logicalPath, surfaces]) => {
        const bytes = fs.readFileSync(path.join(root, logicalPath));
        return {
          logicalPath,
          byteLength: bytes.byteLength,
          sha256: digest(bytes),
          surfaces,
        };
      }),
  };
  const carrierMetadataPath =
    'release/microvertical-release-identity-carriers.json';
  const carrierMetadataBytes = Buffer.from(
    `${JSON.stringify(carrierMetadata, null, 2)}\n`,
  );
  fs.mkdirSync(path.join(root, 'release'), { recursive: true });
  fs.writeFileSync(path.join(root, carrierMetadataPath), carrierMetadataBytes);
  artifacts.push({
    kind: 'file',
    logicalPath: carrierMetadataPath,
    runtime: 'release-identity-metadata',
    byteLength: carrierMetadataBytes.byteLength,
    sha256: digest(carrierMetadataBytes),
  });
  artifacts.sort((left, right) =>
    left.logicalPath.localeCompare(right.logicalPath),
  );
  const envelope = {
    envelopeDigest: '',
    schemaVersion: 6,
    kind: 'ultramodern-target-microvertical-release-envelope',
    target,
    identity,
    ...(uiEnabled ? { ui } : {}),
    artifacts,
    surfaces: {
      uiClient: uiEnabled ? ['public/client.js'] : [],
      ssr: uiEnabled ? ['server/ssr.js'] : [],
      apiBackend: apiEnabled ? ['api/index.js'] : [],
      ...(apiEnabled
        ? {
            backendFederation: {
              manifest: 'backend-mf-manifest.json',
              container: 'backendRemoteEntry.cjs',
            },
          }
        : {}),
    },
  };
  const envelopePath = path.join(
    root,
    'release/microvertical-release-envelope.json',
  );
  reseal(envelopePath, envelope);
  return { envelope, envelopePath, identity };
}

test('cross-target coherence accepts distinct markers from separately verified target carriers', t => {
  const { assertCrossTargetIdentity, readAndVerifyEnvelope } = proof;
  const nodeRoot = makeRoot(t, 'operational-node-coherence');
  const cloudflareRoot = makeRoot(t, 'operational-cloudflare-coherence');
  const nodeFixture = createEnvelopeFixture(nodeRoot, {
    buildMarker: '3'.repeat(64),
  });
  const cloudflareFixture = createEnvelopeFixture(cloudflareRoot, {
    target: 'cloudflare',
    buildMarker: '6'.repeat(64),
  });
  const nodeEnvelope = readAndVerifyEnvelope(nodeRoot, 'node');
  const cloudflareEnvelope = readAndVerifyEnvelope(
    cloudflareRoot,
    'cloudflare',
  );
  assert.ok(nodeEnvelope);
  assert.ok(cloudflareEnvelope);
  const node = { envelope: nodeEnvelope };
  const cloudflare = { envelope: cloudflareEnvelope };

  for (const name of /** @type {const} */ ([
    'uiClient',
    'ssr',
    'apiBackend',
    'backendFederation',
  ])) {
    assert.ok(node.envelope.surfaces[name].carrierPaths.length > 0, name);
  }
  const binding = assertCrossTargetIdentity(node, cloudflare);

  assert.deepEqual(binding.nodeIdentity, nodeFixture.identity);
  assert.deepEqual(binding.cloudflareIdentity, cloudflareFixture.identity);
  assert.equal(Object.hasOwn(binding.identity, 'buildMarker'), false);
  assert.ok(binding.renderer);
  assert.equal(
    Object.hasOwn(binding.renderer.rendererIdentity, 'buildId'),
    false,
  );
  for (const field of /** @type {const} */ ([
    'sourceRevision',
    'unitId',
    'releaseVersion',
  ])) {
    const foreign = structuredClone(cloudflare);
    foreign.envelope.identity[field] = `foreign-${field}`;
    assert.throws(
      () => assertCrossTargetIdentity(node, foreign),
      /identities do not match/u,
      field,
    );
  }
  /** @type {Array<(ui:NonNullable<typeof cloudflare.envelope.ui>)=>void>} */
  const mutations = [
    ui => {
      ui.rendererIdentity.appId = 'foreign';
    },
    ui => {
      ui.rendererProfile.compiler.version = '99.0.0';
    },
    ui => {
      ui.rendererProfile.hydration.version = '99.0.0';
    },
    ui => {
      ui.rendererProfile.router.coreVersion = '99.0.0';
    },
    ui => {
      const { main } = ui.routerBindings;
      assert.ok(main);
      main.owner = '@foreign/router-owner';
    },
  ];
  for (const mutate of mutations) {
    const foreign = structuredClone(cloudflare);
    const ui = foreign.envelope.ui;
    assert.ok(ui);
    assert.deepEqual(ui, cloudflareFixture.envelope.ui);
    mutate(ui);
    assert.throws(
      () => assertCrossTargetIdentity(node, foreign),
      /identities do not match/u,
    );
  }
  const wrongOwnMarker = structuredClone(cloudflareFixture.envelope);
  wrongOwnMarker.identity.buildMarker = nodeFixture.identity.buildMarker;
  assert.ok(wrongOwnMarker.ui);
  wrongOwnMarker.ui.rendererIdentity.buildId = nodeFixture.identity.buildMarker;
  reseal(cloudflareFixture.envelopePath, wrongOwnMarker);
  assert.throws(
    () => readAndVerifyEnvelope(cloudflareRoot, 'cloudflare'),
    /carrier metadata does not match the release envelope identity/u,
  );
});

test('operational process environment preserves exact pnpm and scrubs build identity overrides', () => {
  const { createOperationalProcessEnv } = proof;
  const env = createOperationalProcessEnv({
    PATH: '/exact/pnpm/bin',
    npm_config_registry: 'http://registry.example.test',
    ULTRAMODERN_SOURCE_REVISION: 'forbidden-source-override',
    MODERNJS_DEPLOY: 'cloudflare',
  });
  assert.equal(env['PATH'], '/exact/pnpm/bin');
  assert.equal(env['npm_config_registry'], 'http://registry.example.test');
  assert.equal(env['ULTRAMODERN_SOURCE_REVISION'], undefined);
  assert.equal(env['MODERNJS_DEPLOY'], undefined);
});

test('baseline build coverage fails closed on a missing or wrong-target MicroVertical envelope', t => {
  const { assertBaselineBuildCoverage } = proof;
  const root = makeRoot(t, 'operational-baseline-coverage');
  /** @param {string} appPath */
  const envelopeOf = appPath =>
    path.join(
      root,
      appPath,
      '.output/node/release/microvertical-release-envelope.json',
    );
  const configPath = path.join(root, 'topology', 'reference-topology.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      shell: {
        id: 'shell-super-app',
        kind: 'shell',
        path: 'apps/shell',
        package: '@fixture/shell',
      },
      verticals: [
        {
          id: 'catalog',
          kind: 'vertical',
          path: 'verticals/catalog',
          package: '@fixture/catalog',
        },
        {
          id: 'checkout',
          kind: 'vertical',
          path: 'verticals/checkout',
          package: '@fixture/checkout',
        },
      ],
    }),
  );
  fs.mkdirSync(path.join(root, 'topology/local-overlays'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'topology/local-overlays/development.json'),
    JSON.stringify({
      ports: { 'shell-super-app': 3000, catalog: 3001, checkout: 3002 },
    }),
  );
  for (const [appPath, name] of /** @type {const} */ ([
    ['apps/shell', '@fixture/shell'],
    ['verticals/catalog', '@fixture/catalog'],
    ['verticals/checkout', '@fixture/checkout'],
  ])) {
    fs.mkdirSync(path.join(root, appPath), { recursive: true });
    fs.writeFileSync(
      path.join(root, appPath, 'package.json'),
      JSON.stringify({ name }),
    );
  }
  fs.mkdirSync(path.join(root, 'apps/shell/.output/node'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'apps/shell/.output/node/index.js'),
    'served',
  );
  for (const appPath of ['verticals/catalog', 'verticals/checkout']) {
    fs.mkdirSync(path.dirname(envelopeOf(appPath)), { recursive: true });
    fs.writeFileSync(
      envelopeOf(appPath),
      JSON.stringify({ schemaVersion: 6, target: 'node' }),
    );
  }

  assertBaselineBuildCoverage(root, 'node');
  assert.throws(
    () => assertBaselineBuildCoverage(root, 'cloudflare'),
    /without \.output\/cloudflare artifacts/u,
  );
  writeFile(root, 'apps/shell/.output/cloudflare/wrangler.json', '{}');
  writeFile(
    root,
    'verticals/catalog/.output/cloudflare/release/microvertical-release-envelope.json',
    JSON.stringify({ schemaVersion: 6, target: 'node' }),
  );
  assert.throws(
    () => assertBaselineBuildCoverage(root, 'cloudflare'),
    /baseline envelope target must be cloudflare/,
  );

  fs.rmSync(envelopeOf('verticals/checkout'));
  assert.throws(
    () => assertBaselineBuildCoverage(root, 'node'),
    /MicroVertical checkout without a parseable release envelope/,
  );
});

test('final-envelope verification accepts v6 UI-only output with paired UI and SSR carriers', t => {
  const { readAndVerifyEnvelope } = proof;
  const root = makeRoot(t, 'operational-ui-only-envelope');
  const fixture = createEnvelopeFixture(root, { apiEnabled: false });

  const evidence = readAndVerifyEnvelope(root, 'node');
  assert.ok(evidence);

  assert.deepEqual(evidence.identity, fixture.identity);
  assert.ok(evidence.ui);
  assert.deepEqual(evidence.surfaces.uiClient.carrierPaths, [
    'public/client.js',
  ]);
  assert.deepEqual(evidence.surfaces.ssr.carrierPaths, ['server/ssr.js']);
  for (const surfaceName of /** @type {const} */ ([
    'apiBackend',
    'backendFederation',
  ])) {
    assert.equal(evidence.surfaces[surfaceName].artifactCount, 0);
    assert.deepEqual(evidence.surfaces[surfaceName].carrierPaths, []);
  }
});

test('final-envelope verification accepts v6 API-only output without UI metadata', t => {
  const { readAndVerifyEnvelope } = proof;
  const root = makeRoot(t, 'operational-api-only-envelope');
  const fixture = createEnvelopeFixture(root, { uiEnabled: false });

  const evidence = readAndVerifyEnvelope(root, 'node');
  assert.ok(evidence);

  assert.deepEqual(evidence.identity, fixture.identity);
  assert.equal(Object.hasOwn(evidence, 'ui'), false);
  for (const surfaceName of /** @type {const} */ (['uiClient', 'ssr'])) {
    assert.equal(evidence.surfaces[surfaceName].artifactCount, 0);
    assert.deepEqual(evidence.surfaces[surfaceName].carrierPaths, []);
  }
  assert.deepEqual(evidence.surfaces.apiBackend.carrierPaths, ['api/index.js']);
  assert.deepEqual(evidence.surfaces.backendFederation.carrierPaths, [
    'backend-mf-manifest.json',
    'backendRemoteEntry.cjs',
  ]);
});

test('final-envelope verification rejects incomplete or inconsistent v6 surface pairs', t => {
  const { readAndVerifyEnvelope } = proof;
  for (const [failure, message] of /** @type {const} */ ([
    [
      'missing-ssr',
      'envelope UI/client and SSR surfaces must be declared together.',
    ],
    [
      'missing-ui',
      'envelope UI/client and SSR surfaces must be declared together.',
    ],
    [
      'missing-federation',
      'envelope API/backend and backend federation surfaces must be declared together.',
    ],
    [
      'empty-api',
      'envelope API/backend and backend federation surfaces must be declared together.',
    ],
    ['empty-release', 'envelope must declare a UI or API/backend surface.'],
  ])) {
    const root = makeRoot(t, `operational-invalid-surfaces-${failure}`);
    const fixture = createEnvelopeFixture(root);
    if (failure === 'missing-ssr') fixture.envelope.surfaces.ssr = [];
    if (failure === 'missing-ui') fixture.envelope.surfaces.uiClient = [];
    if (failure === 'missing-federation')
      delete fixture.envelope.surfaces.backendFederation;
    if (failure === 'empty-api') fixture.envelope.surfaces.apiBackend = [];
    if (failure === 'empty-release') {
      fixture.envelope.surfaces = { uiClient: [], ssr: [], apiBackend: [] };
      delete fixture.envelope.ui;
    }
    reseal(fixture.envelopePath, fixture.envelope);

    assert.throws(
      () => readAndVerifyEnvelope(root, 'node'),
      { message },
      failure,
    );
  }
});

test('final-envelope verification rejects carriers declared for absent executable surfaces', t => {
  const { readAndVerifyEnvelope } = proof;
  for (const surfaceName of /** @type {const} */ ([
    'apiBackend',
    'backendFederation',
  ])) {
    const root = makeRoot(t, `operational-undeclared-carrier-${surfaceName}`);
    const fixture = createEnvelopeFixture(root, { apiEnabled: false });
    const carrierPath = path.join(
      root,
      'release/microvertical-release-identity-carriers.json',
    );
    /** @type {{carriers:{logicalPath:string,surfaces:string[]}[]}} */
    const carriers = JSON.parse(fs.readFileSync(carrierPath, 'utf8'));
    const client = carriers.carriers.find(
      carrier => carrier.logicalPath === 'public/client.js',
    );
    assert.ok(client);
    client.surfaces = [surfaceName, 'uiClient'];
    const bytes = Buffer.from(`${JSON.stringify(carriers, null, 2)}\n`);
    fs.writeFileSync(carrierPath, bytes);
    const artifact = fixture.envelope.artifacts.find(
      item =>
        item.logicalPath ===
        'release/microvertical-release-identity-carriers.json',
    );
    assert.ok(artifact?.kind === 'file');
    artifact.byteLength = bytes.byteLength;
    artifact.sha256 = digest(bytes);
    reseal(fixture.envelopePath, fixture.envelope);

    assert.throws(
      () => readAndVerifyEnvelope(root, 'node'),
      new RegExp(
        `${surfaceName} carrier metadata does not exactly cover its executable release artifacts`,
      ),
    );
  }
});

test('a valid release cannot be reused as the changed build', t => {
  const { readAndVerifyEnvelope } = proof;
  const root = makeRoot(t, 'operational-independence-prior-carriers');
  const { identity } = createEnvelopeFixture(root);
  assert.throws(
    () => readAndVerifyEnvelope(root, 'node', { forbiddenIdentity: identity }),
    /carrier metadata retains the prior release identity/,
  );
});

test('final-envelope verification rejects a different immutable renderer profile even when all hashes are resealed', t => {
  const { readAndVerifyEnvelope } = proof;
  for (const [component, field] of /** @type {const} */ ([
    ['compiler', 'version'],
    ['hydration', 'version'],
    ['router', 'version'],
    ['router', 'coreVersion'],
  ])) {
    const root = makeRoot(t, `operational-renderer-${component}-${field}`);
    const fixture = createEnvelopeFixture(root);
    const buildArtifactPath = path.join(root, 'ultramodern-build.json');
    const buildArtifact = JSON.parse(
      fs.readFileSync(buildArtifactPath, 'utf8'),
    );
    buildArtifact.surfaces.ui.rendererProfile[component][field] = '99.0.0';
    const bytes = Buffer.from(JSON.stringify(buildArtifact));
    fs.writeFileSync(buildArtifactPath, bytes);
    const boundArtifact = fixture.envelope.artifacts.find(
      artifact => artifact.logicalPath === 'ultramodern-build.json',
    );
    assert.ok(boundArtifact?.kind === 'file');
    boundArtifact.byteLength = bytes.byteLength;
    boundArtifact.sha256 = digest(bytes);
    reseal(fixture.envelopePath, fixture.envelope);

    assert.throws(
      () => readAndVerifyEnvelope(root, 'node'),
      /renderer evidence must match/u,
      `${component}.${field} must match the promoted renderer profile`,
    );
  }
});

test('final-envelope verification requires the immutable build artifact to be bound in the release envelope', t => {
  const { readAndVerifyEnvelope } = proof;
  const root = makeRoot(t, 'operational-renderer-unbound-artifact');
  const fixture = createEnvelopeFixture(root);
  fixture.envelope.artifacts = fixture.envelope.artifacts.filter(
    artifact => artifact.logicalPath !== 'ultramodern-build.json',
  );
  reseal(fixture.envelopePath, fixture.envelope);

  assert.throws(
    () => readAndVerifyEnvelope(root, 'node'),
    /must bind an immutable build artifact/u,
  );
});

test('final-envelope verification rejects stale artifact bytes and forged payloads', t => {
  const { readAndVerifyEnvelope } = proof;
  const staleRoot = makeRoot(t, 'operational-independence-stale');
  const forgedRoot = makeRoot(t, 'operational-independence-forged');
  createEnvelopeFixture(staleRoot);
  fs.appendFileSync(path.join(staleRoot, 'api/index.js'), '\n// stale');
  assert.throws(
    () => readAndVerifyEnvelope(staleRoot, 'node'),
    /digest does not match final bytes/,
  );

  const { envelope, envelopePath } = createEnvelopeFixture(forgedRoot);
  envelope.envelopeDigest = '0'.repeat(64);
  fs.writeFileSync(envelopePath, JSON.stringify(envelope));
  assert.throws(
    () => readAndVerifyEnvelope(forgedRoot, 'node'),
    /envelopeDigest does not match the canonical payload/,
  );
});

test('final-envelope verification rejects a fresh decoy beside a stale compiled surface artifact', t => {
  const { readAndVerifyEnvelope } = proof;
  const root = makeRoot(t, 'operational-independence-mixed-surface');
  const fixture = createEnvelopeFixture(root);
  const stalePath = 'public/stale-client.js';
  fs.writeFileSync(path.join(root, stalePath), 'export const stale = true;');
  const envelope = fixture.envelope;
  const staleBytes = fs.readFileSync(path.join(root, stalePath));
  envelope.artifacts.push({
    kind: 'file',
    logicalPath: stalePath,
    runtime: 'browser',
    byteLength: staleBytes.byteLength,
    sha256: digest(staleBytes),
  });
  envelope.artifacts.sort((left, right) =>
    left.logicalPath.localeCompare(right.logicalPath),
  );
  envelope.surfaces.uiClient.push(stalePath);
  envelope.surfaces.uiClient.sort((left, right) => left.localeCompare(right));
  reseal(fixture.envelopePath, envelope);

  assert.throws(
    () => readAndVerifyEnvelope(root, 'node'),
    /uiClient carrier metadata does not exactly cover its executable release artifacts/,
  );
});

test('final-envelope verification rejects hostile symbolic-link targets and metadata', t => {
  const { readAndVerifyEnvelope } = proof;
  for (const [failure, expected] of /** @type {const} */ ([
    ['outside-root', /outside artifactRoot/],
    ['private-release', /private release metadata/],
    ['ancestor', /ancestor directory/],
    ['target-kind', /targetKind/],
  ])) {
    const root = makeRoot(t, `operational-independence-${failure}`);
    const fixture = createEnvelopeFixture(root);
    const aliasPath = path.join(root, 'node_modules/@modern-js/runtime');
    const envelope = fixture.envelope;
    const aliasArtifact = envelope.artifacts.find(
      artifact => artifact.logicalPath === 'node_modules/@modern-js/runtime',
    );

    assert.ok(aliasArtifact?.kind === 'symbolic-link');
    if (failure === 'target-kind') {
      aliasArtifact.targetKind = 'file';
    } else {
      fs.rmSync(aliasPath);
      const target =
        failure === 'outside-root'
          ? makeRoot(t, 'operational-independence-external')
          : failure === 'private-release'
            ? path.join(root, 'release')
            : path.join(root, 'node_modules');
      const linkTarget = path.relative(path.dirname(aliasPath), target);
      fs.symlinkSync(linkTarget, aliasPath, 'dir');
      aliasArtifact.linkTarget = linkTarget;
      aliasArtifact.targetLogicalPath =
        failure === 'private-release' ? 'release' : 'node_modules';
    }
    reseal(fixture.envelopePath, envelope);

    assert.throws(() => readAndVerifyEnvelope(root, 'node'), expected);
  }
});

/** @param {string} cwd @param {string[]} args */
function gitIn(cwd, args) {
  return require('node:child_process')
    .execFileSync(
      'git',
      [
        '-c',
        'user.name=Proof',
        '-c',
        'user.email=proof@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    .trim();
}

/** @param {string} root @param {string} logicalPath @param {string} contents */
function writeFile(root, logicalPath, contents) {
  const filePath = path.join(root, logicalPath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

test('operational proof fails when the sibling differs from its C0 build snapshot', async t => {
  const { captureOperationalBaseline, proveOperationalTarget } = proof;
  const root = fs.realpathSync(makeRoot(t, 'operational-sibling-snapshot'));
  writeFile(
    root,
    'topology/reference-topology.json',
    JSON.stringify({
      shell: { id: 'shell', kind: 'shell', path: 'apps/shell' },
      verticals: [
        { id: 'catalog', kind: 'vertical', path: 'verticals/catalog' },
        { id: 'checkout', kind: 'vertical', path: 'verticals/checkout' },
      ],
    }),
  );
  writeFile(
    root,
    'topology/local-overlays/development.json',
    JSON.stringify({ ports: { shell: 3000, catalog: 3001, checkout: 3002 } }),
  );
  for (const [appPath, name] of /** @type {const} */ ([
    ['apps/shell', '@fixture/shell'],
    ['verticals/catalog', '@fixture/catalog'],
    ['verticals/checkout', '@fixture/checkout'],
  ])) {
    writeFile(root, `${appPath}/package.json`, JSON.stringify({ name }));
  }
  writeFile(root, '.gitignore', '.output/\n');
  gitIn(root, ['init', '--quiet']);
  gitIn(root, ['add', '--all']);
  gitIn(root, ['commit', '--quiet', '-m', 'C0']);
  const c0 = gitIn(root, ['rev-parse', 'HEAD']);

  /** @param {string} appPath */
  const outputOf = appPath => path.join(root, appPath, '.output/node');
  writeFile(root, 'apps/shell/.output/node/index.js', 'served');
  createEnvelopeFixture(outputOf('verticals/catalog'), {
    appId: 'catalog',
    identity: createIdentity(c0, '1111111111111111'),
  });
  createEnvelopeFixture(outputOf('verticals/checkout'), {
    appId: 'checkout',
    identity: createIdentity(c0, '2222222222222222'),
  });
  const ids = { shell: 'shell', changed: 'catalog', sibling: 'checkout' };
  const otherTarget = 'verticals/catalog/.output/cloudflare/wrangler.json';
  writeFile(root, otherTarget, 'other target');
  const baseline = captureOperationalBaseline({
    workspace: root,
    target: 'node',
    ids,
  });

  // A sibling rebuilt after the snapshot: valid envelope, different bytes.
  fs.rmSync(outputOf('verticals/checkout'), { recursive: true });
  createEnvelopeFixture(outputOf('verticals/checkout'), {
    appId: 'checkout',
    identity: createIdentity(c0, '3333333333333333'),
  });

  writeFile(root, 'verticals/catalog/api.ts', 'export const title = "C1";');
  gitIn(root, ['add', '--all']);
  gitIn(root, ['commit', '--quiet', '-m', 'C1']);
  const c1 = gitIn(root, ['rev-parse', 'HEAD']);
  gitIn(root, ['switch', '--quiet', '--detach', c0]);

  /** @type {string[]} */
  const builds = [];
  const diagnosticDir = fs.realpathSync(makeRoot(t, 'erp-proof-failure-'));
  const oldDiagnostic = process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
  const oldTemporary = process.env['RUNNER_TEMP'];
  process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] = diagnosticDir;
  process.env['RUNNER_TEMP'] = fs.realpathSync(os.tmpdir());
  t.after(() => {
    if (oldDiagnostic === undefined)
      delete process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
    else process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] = oldDiagnostic;
    if (oldTemporary === undefined) delete process.env['RUNNER_TEMP'];
    else process.env['RUNNER_TEMP'] = oldTemporary;
  });
  await assert.rejects(
    proveOperationalTarget({
      baseline,
      changedRef: c1,
      expectedApiValue: 'C1 API',
      expectedUiValue: 'C1 UI',
      run: (command, args) => {
        builds.push([command, ...args].join(' '));
        createEnvelopeFixture(outputOf('verticals/catalog'), {
          appId: 'catalog',
          identity: createIdentity(c1, '4444444444444444'),
        });
      },
    }),
    /node checkout final output bytes changed unexpectedly/,
  );
  assert.equal(
    fs.readFileSync(path.join(root, otherTarget), 'utf8'),
    'other target',
  );
  assert.deepEqual(builds, ['pnpm --filter @fixture/catalog run node:build']);
  assert.equal(gitIn(root, ['rev-parse', 'HEAD']), c0);
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(diagnosticDir, 'C1-node/snapshot.json'),
        'utf8',
      ),
    ).kind,
    'erp-runtime-diagnostic',
  );
});

test('diagnostic runtime snapshot retains nested deploy bytes while excluding credentials and foreign dependencies', t => {
  const { captureDiagnosticLog, captureRuntimeDiagnostic } = proof;
  const root = makeRoot(t, 'erp-runtime-diagnostic-');
  const workspace = path.join(root, 'workspace');
  const app = { id: 'inventory', path: 'verticals/inventory' };
  const output = `${app.path}/.output/node`;
  for (const [relative, body] of /** @type {const} */ ([
    ['index.js', 'genuine-entry'],
    ['route.json', '{"routes":[]}'],
    ['html/index.html', '<!--<?- html ?>-->'],
    ['bundles/(lang)/page.js', 'genuine-page'],
    ['node_modules/dependency/index.js', 'genuine-dependency'],
    ['.env', 'ENV_TOKEN=private'],
    ['node_modules/dependency/.npmrc', '//registry/:_authToken=private'],
    ['node_modules/.cache/private', 'private'],
  ]))
    writeFile(workspace, `${output}/${relative}`, body);
  writeFile(
    workspace,
    `${app.path}/src/routes/[lang]/page.tsx`,
    'genuine-source',
  );
  fs.symlinkSync('.env', path.join(workspace, output, 'credential-alias.js'));
  fs.symlinkSync('.', path.join(workspace, output, 'self'));
  const directory = path.join(root, 'diagnostics');
  captureRuntimeDiagnostic({
    workspace,
    app,
    directory,
    phase: 'C1-node',
    target: 'node',
  });
  const nativeLog = path.join(root, 'native-serve.log');
  fs.writeFileSync(
    nativeLog,
    'Error: original render failure API_TOKEN=private-value\nCookie: session=cookie-secret; extra=second-cookie\nSet-Cookie: session=set-cookie-secret\n    at https://user:password@localhost/?token=url-secret\n    at https://user:)password-value@localhost/?signature=parenthesis-url-secret\n' +
      'x'.repeat(70_000),
  );
  const copiedLog = path.join(directory, 'C1-node/inventory-serve.log');
  captureDiagnosticLog(nativeLog, copiedLog);
  const evidence = fs.readFileSync(copiedLog, 'utf8');
  assert.match(evidence, /original render failure/);
  assert.doesNotMatch(
    evidence,
    /private-value|cookie-secret|second-cookie|set-cookie-secret|user:password|url-secret|password-value|parenthesis-url-secret/,
  );
  assert.ok(evidence.length <= 65_536);
  const captured = path.join(directory, 'C1-node/output');
  assert.equal(
    fs.readFileSync(path.join(captured, 'bundles/(lang)/page.js'), 'utf8'),
    'genuine-page',
  );
  assert.equal(
    fs.readFileSync(
      path.join(captured, 'node_modules/dependency/index.js'),
      'utf8',
    ),
    'genuine-dependency',
  );
  assert.equal(fs.existsSync(path.join(captured, '.env')), false);
  assert.equal(
    fs.existsSync(path.join(captured, 'credential-alias.js')),
    false,
  );
  assert.equal(
    fs.readFileSync(path.join(captured, 'self/bundles/(lang)/page.js'), 'utf8'),
    'genuine-page',
  );
  assert.equal(
    fs.existsSync(path.join(captured, 'node_modules/dependency/.npmrc')),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(captured, 'node_modules/.cache')),
    false,
  );
  const outside = makeRoot(t, 'erp-foreign-');
  fs.writeFileSync(path.join(outside, 'private.js'), 'foreign-secret');
  fs.symlinkSync(
    path.join(outside, 'private.js'),
    path.join(workspace, output, 'foreign.js'),
  );
  assert.throws(
    () =>
      captureRuntimeDiagnostic({
        workspace,
        app,
        directory,
        phase: 'foreign',
        target: 'node',
      }),
    /escapes the owned fixture/,
  );
});

test('diagnostic response structure exposes only SSR enums and fixed tag counts', () => {
  const { diagnosticResponseStructure } = proof;
  for (const script of [
    '<script>window._SSR_DATA = {"mode":"string","renderLevel":0,"data":{"password":"private"}};</script>',
    '<script id="__MODERN_SSR_DATA__" type="application/json">{"mode":"string","renderLevel":0,"initialData":{"token":"private"}}</script>',
  ]) {
    const body = `<html><body><div title="prefix><main>attribute-secret">${script}</div></body></html>`;
    const summary = diagnosticResponseStructure(body);
    assert.deepEqual(summary.ssr, { mode: 'string', renderLevel: 0 });
    assert.equal(summary.tags['main'], 0);
    assert.equal(summary.tags['div'], 2);
    assert.equal(summary.sha256, digest(body));
    assert.doesNotMatch(
      JSON.stringify(summary),
      /private|attribute-secret|initialData|password/,
    );
  }
});

test('diagnostic HTTP observation preserves the real response and original transport failure', async t => {
  const http = require('node:http');
  const { diagnosticFetch } = proof;
  const root = makeRoot(t, 'erp-http-diagnostic');
  const body =
    '<html><body><script>window._SSR_DATA = {"mode":"string","renderLevel":0,"data":{"token":"do-not-copy"}}</script></body></html>';
  const server = http.createServer((_, reply) => {
    reply.writeHead(200, { 'content-type': 'text/html' });
    reply.end(body);
  });
  const listening = once(server, 'listening');
  server.listen({ host: '127.0.0.1', port: 0 });
  await listening;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const observed = diagnosticFetch({ baseUrl, routes: { ssr: '/en' } }, root);
  const response = await observed(`${baseUrl}/en`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), body);
  const evidence = fs.readFileSync(
    path.join(root, 'failed-response.json'),
    'utf8',
  );
  assert.doesNotMatch(evidence, /do-not-copy|token/);
  assert.equal(JSON.parse(evidence).structure.ssr.renderLevel, 0);
  const original = new Error('original transport failure');
  await assert.rejects(
    diagnosticFetch({ baseUrl, routes: { ssr: '/en' } }, root, async () => {
      throw original;
    })(`${baseUrl}/en`),
    error => error === original,
  );
});
