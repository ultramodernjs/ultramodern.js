import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { releaseIdentity } from '../../../ultramodern-production-readiness/browser-smoke/runtime-evidence.mjs';
import { digestCanonical } from '../../../ultramodern-production-readiness/canonical-digest.mjs';
import {
  assertReleaseEnvelopeRendererBinding,
  assertRendererReleaseArtifactBinding,
} from '../../lib/renderer-release-binding.mjs';

function rendererUi(renderer = 'react', buildId = 'release-build') {
  return {
    rendererIdentity: {
      renderer,
      appId: 'inventory',
      entryName: 'main',
      protocolVersion: 1,
      buildId,
    },
    rendererProfile: {
      renderer,
      protocolVersion: 1,
      compiler: { name: `${renderer}-compiler`, version: '1.2.3' },
      hydration: { name: `${renderer}-hydration`, version: '1' },
      router: {
        name: `${renderer}-router`,
        version: '1.2.3',
        coreName: `${renderer}-router-core`,
        coreVersion: '1.2.3',
      },
    },
    routerBindings: {
      main: {
        owner: `${renderer}-router-owner`,
        evidence: 'file-routes',
        defaultProvider: {
          framework: renderer === 'react' ? 'tanstack' : renderer,
          name: `${renderer}-router`,
          version: '1.2.3',
          coreName: `${renderer}-router-core`,
          coreVersion: '1.2.3',
        },
        providers: [
          {
            framework: renderer === 'react' ? 'tanstack' : renderer,
            name: `${renderer}-router`,
            version: '1.2.3',
            coreName: `${renderer}-router-core`,
            coreVersion: '1.2.3',
          },
        ],
      },
    },
  };
}

function envelope({
  renderer = 'react',
  headless = false,
  buildMarker = 'release-build',
} = {}) {
  /** @type {{kind:string, logicalPath:string, runtime:string, byteLength:number, sha256:string}[]} */
  const artifacts = [];
  const value = {
    schemaVersion: 6,
    kind: 'ultramodern-target-microvertical-release-envelope',
    target: 'node',
    identity: {
      unitId: '@test/inventory',
      buildMarker,
      sourceRevision: 'a'.repeat(40),
      releaseVersion: '1.0.0',
    },
    ...(headless ? {} : { ui: rendererUi(renderer, buildMarker) }),
    artifacts,
    surfaces: {
      uiClient: headless ? [] : ['static/main.js'],
      ssr: headless ? [] : ['bundles/main.js', 'index.js'],
      apiBackend: ['api/index.js'],
      backendFederation: {
        manifest: 'backend-mf-manifest.json',
        container: 'backendRemoteEntry.cjs',
      },
    },
  };
  return seal(value);
}

/** @typedef {ReturnType<typeof rendererUi>} RendererUi
 * @typedef {ReturnType<typeof envelope>} Envelope
 * @typedef {ReturnType<typeof buildArtifact>} Artifact
 * @typedef {Artifact & {surfaces:{ui: NonNullable<Artifact['surfaces']['ui']>}}} UiArtifact
 */

/** @param {Envelope} value */
function buildArtifact(value) {
  const deliveryUnit = {
    schemaVersion: 1,
    appId: 'inventory',
    kind: 'microvertical-delivery-unit',
    packageName: '@test/inventory',
    deployProfile: 'cloudflare-ssr-mf-effect-v1',
    unitId: value.identity.unitId,
    build: value.identity.buildMarker,
    buildMarker: value.identity.buildMarker,
    sourceRevision: value.identity.sourceRevision,
    version: value.identity.releaseVersion,
  };
  return {
    schemaVersion: 2,
    kind: 'ultramodern-build-artifact',
    deliveryUnit,
    surfaces: {
      api: { ...deliveryUnit, surface: 'api' },
      ...(value.ui !== undefined
        ? {
            ui: {
              ...deliveryUnit,
              surface: 'ui',
              ...structuredClone(value.ui),
            },
          }
        : {}),
    },
  };
}

test('full router maps bind nonprimary entries and reject malformed or foreign provider evidence', () => {
  const value = envelope({ renderer: 'solid' });
  assert.ok(value.ui);
  const csr = structuredClone(value.ui.routerBindings.main);
  csr.owner = 'actual-csr-owner';
  Object.assign(value.ui.routerBindings, { csr });
  const artifact = buildArtifact(value);
  assert.deepEqual(
    assertRendererReleaseArtifactBinding(value, artifact)?.routerBindings,
    value.ui.routerBindings,
  );
  const changed = structuredClone(artifact);
  assert.ok(changed.surfaces.ui);
  const bindings = changed.surfaces.ui.routerBindings;
  assert.ok(
    'csr' in bindings &&
      typeof bindings.csr === 'object' &&
      bindings.csr !== null,
  );
  Object.assign(bindings.csr, { owner: 'different-csr-owner' });
  assert.throws(
    () => assertRendererReleaseArtifactBinding(value, changed),
    /must match/u,
  );
  /** @type {((ui: RendererUi) => void)[]} */
  const mutations = [
    ui => {
      Reflect.deleteProperty(ui, 'routerBindings');
    },
    ui => {
      Object.assign(ui, { routerBindings: {} });
    },
    ui => {
      ui.routerBindings.main.evidence = 'plugin-presence';
    },
    ui => {
      ui.routerBindings.main.defaultProvider.coreName = '';
    },
    ui => {
      assert.ok(ui.routerBindings.main.providers[0]);
      ui.routerBindings.main.providers[0].framework = 'tanstack';
    },
    ui => {
      assert.ok(ui.routerBindings.main.providers[0]);
      ui.routerBindings.main.providers.push(
        structuredClone(ui.routerBindings.main.providers[0]),
      );
    },
  ];
  for (const change of mutations) {
    const malformed = structuredClone(value);
    assert.ok(malformed.ui);
    change(malformed.ui);
    assert.throws(
      () => assertReleaseEnvelopeRendererBinding(malformed),
      /routerBindings|exactly/u,
    );
  }
});

test('headless delivery and API surface cannot carry router binding evidence', () => {
  const value = envelope({ headless: true });
  const artifact = buildArtifact(value);
  for (const target of [artifact.deliveryUnit, artifact.surfaces.api]) {
    Object.assign(target, { routerBindings: rendererUi().routerBindings });
    assert.throws(
      () => assertRendererReleaseArtifactBinding(value, artifact),
      /only allowed on the UI/u,
    );
    Reflect.deleteProperty(target, 'routerBindings');
  }
});

/** @template {object} T
 * @param {T} value
 */
function seal(value) {
  // Negative fixtures must also seal payloads outside the valid release contract.
  const payload = { ...value };
  Reflect.deleteProperty(payload, 'envelopeDigest');
  return Object.assign(value, { envelopeDigest: digestCanonical(payload) });
}

test('a renderer from another app cannot satisfy the release binding', () => {
  const value = envelope();
  assert.throws(
    () =>
      assertReleaseEnvelopeRendererBinding(value, {
        expectedAppId: 'checkout',
      }),
    /appId must match checkout/u,
  );
});

test('release identity requires exact lowercase Git object IDs', () => {
  for (const sourceRevision of [
    'workspace',
    'A'.repeat(40),
    'a'.repeat(39),
    'a'.repeat(41),
  ]) {
    const value = envelope();
    value.identity.sourceRevision = sourceRevision;
    seal(value);
    assert.throws(
      () => assertReleaseEnvelopeRendererBinding(value),
      /exact lowercase Git object ID/u,
    );
  }
  const value = envelope();
  value.identity.sourceRevision = 'b'.repeat(64);
  assert.deepEqual(assertReleaseEnvelopeRendererBinding(seal(value)), value.ui);
});

test('headless releases omit renderer metadata and UI releases require it', () => {
  const headless = envelope({ headless: true });
  assert.equal(
    assertRendererReleaseArtifactBinding(headless, buildArtifact(headless)),
    undefined,
  );
  headless.ui = rendererUi();
  assert.throws(
    () => assertReleaseEnvelopeRendererBinding(seal(headless)),
    /forbidden/u,
  );
  const ui = envelope();
  delete ui.ui;
  assert.throws(
    () => assertReleaseEnvelopeRendererBinding(seal(ui)),
    /must be an object/u,
  );
});

test('a UI-only vertical binds its renderer without a backend producer', () => {
  const value = envelope();
  value.surfaces.apiBackend = [];
  Reflect.deleteProperty(value.surfaces, 'backendFederation');
  seal(value);
  assert.deepEqual(
    assertRendererReleaseArtifactBinding(value, buildArtifact(value)),
    value.ui,
  );
});

test('only an explicit UI-only static discriminant can replace compiled SSR', () => {
  const value = envelope();
  const doc = {
    entryName: 'main',
    urlPath: '/guides',
    entryPath: 'html/custom.htm',
    hydrate: false,
  };
  const marker = {
    mode: 'node',
    phase: 'staged',
    documents: [doc],
    clientExecution: [],
    producer: false,
    consumer: false,
  };
  const surfaces = {
    uiClient: [doc.entryPath],
    ssr: [],
    apiBackend: [],
    staticDocuments: marker,
  };
  const release = { ...value, surfaces };
  assert.deepEqual(
    assertRendererReleaseArtifactBinding(release, buildArtifact(value)),
    value.ui,
  );
  for (const change of [
    { kind: 'ultramodern-target-shell-release-envelope' },
    { target: 'cloudflare' },
    { surfaces: { ...surfaces, ssr: ['bundles/live.js'] } },
    { surfaces: { ...surfaces, apiBackend: ['api.js'] } },
    {
      surfaces: {
        ...surfaces,
        backendFederation: value.surfaces.backendFederation,
      },
    },
    { surfaces: { ...surfaces, uiClient: ['unrelated.htm'] } },
    ...[
      { documents: [] },
      { documents: [doc, doc] },
      { documents: [{ ...doc, urlPath: '/%2e%2e' }] },
      { documents: [{ ...doc, hydrate: true }] },
      { documents: [{ ...doc, hydrate: 0 }] },
      { documents: [{ ...doc, isSSR: true }] },
      { phase: 'unknown' },
      { producer: true },
      { consumer: true },
      { clientExecution: ['missing.js'] },
      { extra: true },
    ].map(fields => ({
      surfaces: { ...surfaces, staticDocuments: { ...marker, ...fields } },
    })),
  ])
    assert.throws(
      () => assertReleaseEnvelopeRendererBinding({ ...release, ...change }),
      /staticDocuments/u,
    );
  for (const [mode, file] of [
    ['assets-only', 'public/guides/index.html'],
    ['worker', 'public/html/custom.htm'],
  ]) {
    assert.deepEqual(
      assertReleaseEnvelopeRendererBinding({
        ...release,
        target: 'cloudflare',
        surfaces: {
          ...surfaces,
          uiClient: [file],
          staticDocuments: { ...marker, mode },
        },
      }),
      value.ui,
    );
  }
});

test('renderer binding accepts native Shell envelopes and rejects producer and headless Shells', () => {
  for (const target of ['node', 'cloudflare']) {
    const value = envelope();
    value.kind = 'ultramodern-target-shell-release-envelope';
    value.target = target;
    Reflect.deleteProperty(value.surfaces, 'backendFederation');
    seal(value);
    assert.deepEqual(
      assertRendererReleaseArtifactBinding(value, buildArtifact(value)),
      value.ui,
    );
    const producer = structuredClone(value);
    producer.surfaces.backendFederation = {
      manifest: 'backend-mf-manifest.json',
      container: 'backendRemoteEntry.cjs',
    };
    assert.throws(
      () => assertReleaseEnvelopeRendererBinding(seal(producer)),
      /Shell cannot declare a backend federation producer/u,
    );
    const headless = structuredClone(value);
    headless.surfaces.uiClient = [];
    headless.surfaces.ssr = [];
    delete headless.ui;
    assert.throws(
      () => assertReleaseEnvelopeRendererBinding(seal(headless)),
      /Shell must declare UI\/client and SSR surfaces/u,
    );
    value.surfaces.apiBackend = [];
    assert.deepEqual(
      assertReleaseEnvelopeRendererBinding(seal(value)),
      value.ui,
    );
  }
});

test('renderer release evidence rejects malformed fields before accepting a valid digest', () => {
  /** @type {[(ui: RendererUi) => void, RegExp][]} */
  const cases = [
    [
      ui => {
        Object.assign(ui, { extra: true });
      },
      /exactly/u,
    ],
    [
      ui => {
        Object.assign(ui.rendererIdentity, { extra: true });
      },
      /exactly/u,
    ],
    [
      ui => {
        Object.assign(ui.rendererProfile.compiler, { extra: true });
      },
      /exactly/u,
    ],
    [
      ui => {
        ui.rendererIdentity.renderer = 'legacy';
      },
      /react, solid, or octane/u,
    ],
    [
      ui => {
        ui.rendererIdentity.protocolVersion = 2;
      },
      /protocolVersion/u,
    ],
    [
      ui => {
        ui.rendererIdentity.buildId = 'other-build';
      },
      /buildId/u,
    ],
    [
      ui => {
        ui.rendererIdentity.appId = ' inventory';
      },
      /trimmed/u,
    ],
    [
      ui => {
        ui.rendererProfile.renderer = 'solid';
      },
      /match rendererIdentity/u,
    ],
    [
      ui => {
        ui.rendererProfile.router.version = '^1.2.3';
      },
      /exact version/u,
    ],
    [
      ui => {
        ui.rendererProfile.router.coreVersion = 'workspace:*';
      },
      /exact version/u,
    ],
    [
      ui => {
        ui.rendererProfile.hydration.version = '0';
      },
      /exact version/u,
    ],
  ];
  for (const [mutate, message] of cases) {
    const value = envelope();
    assert.ok(value.ui);
    mutate(value.ui);
    seal(value);
    assert.throws(() => assertReleaseEnvelopeRendererBinding(value), message);
  }
});

test('public renderer package identities retain exact SemVer metadata and mapped names', () => {
  const value = envelope({ renderer: 'octane' });
  assert.ok(value.ui);
  value.ui.rendererProfile = {
    renderer: 'octane',
    protocolVersion: 1,
    compiler: { name: '@octanejs/rspack-plugin', version: '0.1.55' },
    hydration: { name: 'octane', version: '0.7.1+ultramodern.aab0f1410f79' },
    router: {
      name: '@octanejs/tanstack-router',
      version: '0.1.60+ultramodern.681ca11f6bff',
      coreName: '@tanstack/router-core',
      coreVersion: '1.171.15',
    },
  };
  const { router } = value.ui.rendererProfile;
  const provider = { framework: 'octane', ...router };
  value.ui.routerBindings.main = {
    owner: '@bleedingdev/modern-js-renderer-octane',
    evidence: 'file-routes',
    defaultProvider: provider,
    providers: [provider],
  };
  seal(value);
  const expectedRendererProfile = structuredClone(value.ui.rendererProfile);
  const artifact = buildArtifact(value);
  assert.deepEqual(
    assertRendererReleaseArtifactBinding(value, artifact)?.rendererProfile,
    expectedRendererProfile,
  );
  assert.deepEqual(
    assertReleaseEnvelopeRendererBinding(value, { expectedRendererProfile })
      ?.routerBindings,
    value.ui.routerBindings,
  );
  const changed = structuredClone(value);
  assert.ok(changed.ui);
  changed.ui.rendererProfile.hydration.version = '0.7.1+ultramodern.different';
  seal(changed);
  assert.notEqual(changed.envelopeDigest, value.envelopeDigest);
  assert.throws(
    () =>
      assertReleaseEnvelopeRendererBinding(changed, {
        expectedRendererProfile,
      }),
    /must match the release envelope/u,
  );
  const solid = envelope({ renderer: 'solid' });
  assert.ok(solid.ui);
  // Profile identities use the canonical source specifier; the published
  // package name is an install-transport fact and never a router identity.
  solid.ui.rendererProfile.router.name = '@modern-js/renderer-solid';
  const canonicalProfile = structuredClone(solid.ui.rendererProfile);
  assert.deepEqual(
    assertReleaseEnvelopeRendererBinding(solid, {
      expectedRendererProfile: canonicalProfile,
    })?.rendererProfile,
    canonicalProfile,
  );
  solid.ui.rendererProfile.router.name =
    '@bleedingdev/modern-js-renderer-solid';
  assert.throws(
    () =>
      assertReleaseEnvelopeRendererBinding(solid, {
        expectedRendererProfile: canonicalProfile,
      }),
    /must match the release envelope/u,
  );
});

test('renderer package tuples reject partial, ranged, URL, and malformed SemVer versions', () => {
  for (const version of [
    '1',
    '1.2',
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '1.2.3-01',
    '1.2.3+',
    '1.2.3+build..id',
    '^1.2.3',
    'npm:octane@0.7.1',
    'https://example.test/octane.tgz',
  ]) {
    const value = envelope();
    assert.ok(value.ui);
    value.ui.rendererProfile.compiler.version = version;
    seal(value);
    assert.throws(
      () => assertReleaseEnvelopeRendererBinding(value),
      /exact version/u,
    );
  }
  for (const version of ['0.0.0', '2.0.0-rc.15', '1.2.3-alpha.0+build.001']) {
    const value = envelope();
    assert.ok(value.ui);
    value.ui.rendererProfile.compiler.version = version;
    assert.equal(
      assertReleaseEnvelopeRendererBinding(value)?.rendererProfile.compiler
        .version,
      version,
    );
  }
});

/** @param {Artifact} artifact
 * @returns {asserts artifact is UiArtifact}
 */
function assertUiArtifact(artifact) {
  assert.ok(artifact.surfaces.ui);
}

test('immutable renderer evidence cannot substitute another app, entry, build, or profile', () => {
  const value = envelope();
  /** @type {((artifact: UiArtifact) => void)[]} */
  const mutations = [
    artifact => {
      artifact.surfaces.ui.rendererIdentity.appId = 'checkout';
    },
    artifact => {
      artifact.surfaces.ui.rendererIdentity.entryName = 'checkout';
    },
    artifact => {
      artifact.surfaces.ui.rendererIdentity.buildId = 'other-build';
    },
    artifact => {
      artifact.surfaces.ui.rendererProfile.compiler.version = '2.0.0';
    },
    artifact => {
      artifact.surfaces.ui.rendererProfile.hydration.version = '2';
    },
  ];
  for (const mutate of mutations) {
    const artifact = buildArtifact(value);
    assertUiArtifact(artifact);
    mutate(artifact);
    assert.throws(
      () => assertRendererReleaseArtifactBinding(value, artifact),
      /must match|primary/u,
    );
  }
});

test('headless artifacts and API markers cannot advertise a renderer', () => {
  const value = envelope({ headless: true });
  const artifact = buildArtifact(value);
  Object.assign(artifact.surfaces.api, {
    rendererIdentity: rendererUi().rendererIdentity,
  });
  assert.throws(
    () => assertRendererReleaseArtifactBinding(value, artifact),
    /only allowed on the UI surface/u,
  );
  Reflect.deleteProperty(artifact.surfaces.api, 'rendererIdentity');
  const { ui } = buildArtifact(envelope()).surfaces;
  assert.ok(ui);
  artifact.surfaces.ui = ui;
  assert.throws(
    () => assertRendererReleaseArtifactBinding(value, artifact),
    /exactly api/u,
  );
});

test('immutable delivery records use the supported schema and matching surface metadata', () => {
  const value = envelope();
  /** @type {[(artifact: UiArtifact) => void, RegExp][]} */
  const mutations = [
    [
      artifact => {
        artifact.deliveryUnit.schemaVersion = 0;
      },
      /schemaVersion/u,
    ],
    [
      artifact => {
        artifact.deliveryUnit.kind = 'vertical';
      },
      /kind/u,
    ],
    [
      artifact => {
        artifact.deliveryUnit.deployProfile = 'node';
      },
      /deployProfile/u,
    ],
    [
      artifact => {
        artifact.deliveryUnit.appId = '';
      },
      /appId/u,
    ],
    [
      artifact => {
        artifact.deliveryUnit.packageName = '';
      },
      /packageName/u,
    ],
    [
      artifact => {
        artifact.surfaces.api.packageName = '@test/other';
      },
      /packageName/u,
    ],
    [
      artifact => {
        artifact.surfaces.api.schemaVersion = 0;
      },
      /schemaVersion/u,
    ],
    [
      artifact => {
        artifact.surfaces.ui.kind = 'vertical';
      },
      /kind/u,
    ],
    [
      artifact => {
        artifact.surfaces.ui.deployProfile = 'node';
      },
      /deployProfile/u,
    ],
    [
      artifact => {
        artifact.surfaces.api.appId = 'checkout';
      },
      /appId/u,
    ],
  ];
  for (const [mutate, message] of mutations) {
    const artifact = buildArtifact(value);
    assertUiArtifact(artifact);
    mutate(artifact);
    assert.throws(
      () => assertRendererReleaseArtifactBinding(value, artifact),
      message,
    );
  }
  const artifact = buildArtifact(value);
  Object.assign(artifact.deliveryUnit, { business: { domain: 'inventory' } });
  assert.ok(artifact.surfaces.ui);
  Object.assign(artifact.surfaces.ui, { business: { domain: 'inventory' } });
  assert.deepEqual(
    assertRendererReleaseArtifactBinding(value, artifact),
    value.ui,
  );
});

/** @param {string} projectDir
 * @param {{path:string, id:string, surfaceProfile?:string, deliveryUnit:{unitId:string,version:string,buildMarker:string}}} app
 * @param {string} renderer
 */
function writeFinalizedRuntimeAuthority(projectDir, app, renderer) {
  const appRoot = path.join(projectDir, app.path);
  const dependency = path.join(
    appRoot,
    'node_modules/@modern-js/ultramodern-app-tools',
  );
  fs.mkdirSync(path.dirname(dependency), { recursive: true });
  fs.symlinkSync(
    fileURLToPath(
      new URL(
        '../../../../packages/solutions/ultramodern-app-tools/',
        import.meta.url,
      ),
    ),
    dependency,
    'dir',
  );
  const appRequire = createRequire(path.join(appRoot, 'package.json'));
  const sdkEntry = appRequire.resolve('@modern-js/ultramodern-app-tools');
  const ownerRequire = createRequire(sdkEntry);
  const sdk = ownerRequire(sdkEntry);
  const contracts = ownerRequire('@modern-js/backend-federation-contracts');
  const record = {
    appId: app.id,
    deployProfile: contracts.DELIVERY_UNIT_DEPLOY_PROFILE,
    kind: contracts.DELIVERY_UNIT_KIND,
    schemaVersion: contracts.DELIVERY_UNIT_SCHEMA_VERSION,
    packageName: '@test/inventory',
    unitId: app.deliveryUnit.unitId,
    sourceRevision: 'workspace',
    version: app.deliveryUnit.version,
    buildMarker: app.deliveryUnit.buildMarker,
  };
  const sourceRevision = 'a'.repeat(40);
  let source;
  let finalized;
  let manifest;
  let ui;
  if (app.surfaceProfile === 'api-only') {
    source = contracts.createUltramodernBuildArtifact(record);
    const { createUltramodernReleaseBuildMarker } = ownerRequire(
      '@modern-js/app-tools-extensions/release-identity',
    );
    finalized = contracts.stampUltramodernBuildArtifactIdentity(source, {
      buildMarker: createUltramodernReleaseBuildMarker({
        generationBuildMarker: record.buildMarker,
        sourceRevision,
        unitId: record.unitId,
      }),
      sourceRevision,
    });
  } else {
    const profile = sdk.resolveRendererProfile(renderer);
    const { protocolVersion, compiler, hydration, router } = profile;
    const buildMarker = 'f'.repeat(64);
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
    ui = { rendererIdentity, rendererProfile, routerBindings };
    source = contracts.createUltramodernBuildArtifact(record, {
      ui: {
        identity: { ...rendererIdentity, buildId: record.buildMarker },
        profile: rendererProfile,
        routerBindings,
      },
    });
    // A public-validator fixture; this unit test does not run a compiler.
    manifest = sdk.validateRendererBuildManifest(
      {
        schema: 'ultramodern-renderer-build',
        version: 2,
        renderer: profile.renderer,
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
    finalized = stampFinalizedRendererBuildArtifact(
      source,
      { buildMarker, sourceRevision, ui },
      {
        appDirectory: appRoot,
        distDirectory: path.join(appRoot, '.output/node'),
        entrypoints: [{ entryName: 'main', isMainEntry: true }],
      },
    );
  }
  fs.mkdirSync(path.join(appRoot, 'shared'), { recursive: true });
  fs.writeFileSync(
    path.join(appRoot, 'shared/ultramodern-build.json'),
    JSON.stringify(source),
  );
  if (manifest !== undefined)
    fs.writeFileSync(
      path.join(appRoot, '.output/node/renderer-build.json'),
      JSON.stringify(manifest),
    );
  return { finalized, ui };
}

/** @param {import('node:test').TestContext} t */
function runtimeFixture(
  t,
  {
    headless = false,
    renderer = 'react',
    publicCarrier = false,
    finalized = false,
  } = {},
) {
  const { OWNED_TEMP_DIR } = process.env;
  const projectDir = fs.mkdtempSync(
    path.join(OWNED_TEMP_DIR ?? os.tmpdir(), 'renderer-release-'),
  );
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const app = {
    id: 'inventory',
    kind: 'vertical',
    path: 'apps/inventory',
    ...(headless ? { surfaceProfile: 'api-only' } : {}),
    deliveryUnit: {
      unitId: '@test/inventory',
      buildMarker: 'generation-build',
      version: '1.0.0',
    },
  };
  const buildMarker = crypto
    .createHash('sha256')
    .update(
      `ultramodern-delivery-unit-release-build-marker:v1:${app.deliveryUnit.unitId}:generation-build:${'a'.repeat(40)}`,
    )
    .digest('hex')
    .slice(0, 16);
  let value = envelope({ headless, renderer, buildMarker });
  const outputRoot = path.join(projectDir, app.path, '.output/node');
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, app.path, 'package.json'),
    JSON.stringify({
      ...(finalized ? { name: '@test/inventory' } : {}),
      version: '1.0.0',
    }),
  );
  const authority = finalized
    ? writeFinalizedRuntimeAuthority(projectDir, app, renderer)
    : undefined;
  if (authority !== undefined) {
    value = envelope({
      headless,
      renderer,
      buildMarker: authority.finalized.deliveryUnit.buildMarker,
    });
    if (authority.ui !== undefined) value.ui = authority.ui;
  }
  const carrier = publicCarrier
    ? 'public/ultramodern-build.json'
    : 'ultramodern-build.json';
  /** @type {Record<string,[string,string]>} */
  const files = {
    'api/index.js': ['nodejs', 'export const api = true;'],
    'backend-mf-manifest.json': ['module-federation-manifest', '{}'],
    'backendRemoteEntry.cjs': ['nodejs', 'exports.backend = true;'],
    [carrier]: [
      'release-identity-metadata',
      JSON.stringify(authority?.finalized ?? buildArtifact(value)),
    ],
    ...(headless
      ? {}
      : {
          'index.js': ['nodejs', 'export const ssr = true;'],
          'bundles/main.js': ['nodejs', 'export const render = true;'],
          'route.json': [
            'nodejs-deployment',
            JSON.stringify({
              routes: [
                {
                  entryName: 'main',
                  urlPath: '/en',
                  isSSR: true,
                  bundle: 'bundles/main.js',
                },
              ],
            }),
          ],
          'routes-manifest.json': [
            'nodejs-deployment',
            JSON.stringify({
              routeAssets: { main: { assets: ['static/main.js'] } },
            }),
          ],
          'static/main.js': ['browser', 'export const client = true;'],
        }),
  };
  for (const [logicalPath, [, bytes]] of Object.entries(files)) {
    const absolute = path.join(outputRoot, logicalPath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, bytes);
  }
  function reseal() {
    value.artifacts = Object.entries(files)
      .map(([logicalPath, [runtime]]) => {
        const bytes = fs.readFileSync(path.join(outputRoot, logicalPath));
        return {
          kind: 'file',
          logicalPath,
          runtime,
          byteLength: bytes.byteLength,
          sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        };
      })
      .sort((left, right) => left.logicalPath.localeCompare(right.logicalPath));
    seal(value);
    fs.mkdirSync(path.join(outputRoot, 'release'), { recursive: true });
    fs.writeFileSync(
      path.join(outputRoot, 'release/microvertical-release-envelope.json'),
      JSON.stringify(value),
    );
  }
  reseal();
  return { app, carrier, outputRoot, projectDir, reseal, value };
}

test('the executed artifact reader accepts each renderer and exposes schema 6 renderer evidence', t => {
  for (const renderer of ['react', 'solid', 'octane']) {
    const fixture = runtimeFixture(t, {
      renderer,
      publicCarrier: renderer === 'solid',
      finalized: true,
    });
    const evidence = releaseIdentity(fixture.projectDir, fixture.app, 'node');
    assert.equal(evidence.schemaVersion, 6);
    assert.deepEqual(evidence.ui, fixture.value.ui);
  }
});

test('the executed artifact reader accepts a native full-stack Shell without a federation producer', t => {
  const fixture = runtimeFixture(t, { finalized: true });
  fixture.app.kind = 'shell';
  fixture.value.kind = 'ultramodern-target-shell-release-envelope';
  Reflect.deleteProperty(fixture.value.surfaces, 'backendFederation');
  fixture.reseal();
  const evidence = releaseIdentity(fixture.projectDir, fixture.app, 'node');
  assert.equal(evidence.schemaVersion, 6);
  assert.deepEqual(evidence.ui, fixture.value.ui);
  assert.ok(evidence.surfaces.api);
});

test('the executed artifact reader accepts a headless schema 6 release without renderer evidence', t => {
  const fixture = runtimeFixture(t, { headless: true, finalized: true });
  const evidence = releaseIdentity(fixture.projectDir, fixture.app, 'node');
  assert.equal(evidence.schemaVersion, 6);
  assert.equal(Object.hasOwn(evidence, 'ui'), false);
});

test('the executed artifact reader rejects renderer changes outside the sealed digest', t => {
  const fixture = runtimeFixture(t);
  assert.ok(fixture.value.ui);
  fixture.value.ui.rendererProfile.compiler.version = '2.0.0';
  fs.writeFileSync(
    path.join(
      fixture.outputRoot,
      'release/microvertical-release-envelope.json',
    ),
    JSON.stringify(fixture.value),
  );
  assert.throws(
    () => releaseIdentity(fixture.projectDir, fixture.app, 'node'),
    /release envelope digest mismatch/u,
  );
});

test('valid envelope and artifact digests cannot hide a different immutable renderer profile', t => {
  const fixture = runtimeFixture(t, { publicCarrier: true });
  const artifactPath = path.join(fixture.outputRoot, fixture.carrier);
  const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  artifact.surfaces.ui.rendererProfile.router.coreVersion = '2.0.0';
  fs.writeFileSync(artifactPath, JSON.stringify(artifact));
  fixture.reseal();
  assert.throws(
    () => releaseIdentity(fixture.projectDir, fixture.app, 'node'),
    /renderer evidence must match/u,
  );
});

test('the executed artifact reader rejects unknown envelope versions and kinds even when resealed', t => {
  for (const change of [
    { schemaVersion: 5 },
    { schemaVersion: 999 },
    { kind: 'unknown-release-envelope' },
  ]) {
    const fixture = runtimeFixture(t);
    Object.assign(fixture.value, change);
    fixture.reseal();
    assert.throws(
      () => releaseIdentity(fixture.projectDir, fixture.app, 'node'),
      /unsupported release envelope schema/u,
    );
  }
});

test('the executed artifact reader requires an immutable renderer carrier', t => {
  const fixture = runtimeFixture(t);
  fixture.value.artifacts = fixture.value.artifacts.filter(
    artifact => artifact.logicalPath !== fixture.carrier,
  );
  seal(fixture.value);
  fs.writeFileSync(
    path.join(
      fixture.outputRoot,
      'release/microvertical-release-envelope.json',
    ),
    JSON.stringify(fixture.value),
  );
  assert.throws(
    () => releaseIdentity(fixture.projectDir, fixture.app, 'node'),
    /must bind an immutable build artifact/u,
  );
});

test('the executed artifact reader rejects a malformed source revision with a valid envelope digest', t => {
  const fixture = runtimeFixture(t);
  fixture.value.identity.sourceRevision = 'non-promotable-revision';
  fixture.reseal();
  assert.throws(
    () => releaseIdentity(fixture.projectDir, fixture.app, 'node'),
    /exact lowercase Git object ID/u,
  );
});
