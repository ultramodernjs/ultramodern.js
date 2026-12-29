import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import backendFederationBuildPlugin from '@modern-js/app-tools-extensions/backend-federation-build';
import {
  resolveTopologyDeliveryUnit,
  resolveWorkerDeliveryUnitStamp,
} from '@modern-js/app-tools-extensions/cloudflare/delivery-unit';
import { verifyDeliveryUnitIdentity } from '@modern-js/app-tools-extensions/cloudflare-output-verifier/identity';
import {
  createUltramodernBuildArtifact,
  type RendererName,
  type RendererProfile,
  stampUltramodernBuildArtifactIdentity,
} from '@modern-js/backend-federation-contracts';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;
const decodeTopology = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        verticals: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]),
      }),
      Rest,
    ),
  ),
);
const profiles = {
  react: {
    renderer: 'react',
    protocolVersion: 1,
    compiler: { name: '@rsbuild/plugin-react', version: '2.1.1' },
    hydration: { name: 'react-dom', version: '19.3.0' },
    router: {
      name: '@tanstack/react-router',
      version: '1.170.44',
      coreName: '@tanstack/router-core',
      coreVersion: '1.171.37',
    },
  },
  solid: {
    renderer: 'solid',
    protocolVersion: 1,
    compiler: { name: '@solidjs/compiler', version: '2.0.0-rc.15' },
    hydration: { name: '@solidjs/web', version: '2.0.0-rc.15' },
    router: {
      name: '@tanstack/solid-router',
      version: '2.0.0-rc.8',
      coreName: '@tanstack/router-core',
      coreVersion: '1.171.22',
    },
  },
  octane: {
    renderer: 'octane',
    protocolVersion: 1,
    compiler: { name: '@octanejs/rspack-plugin', version: '0.1.55' },
    hydration: { name: 'octane', version: '0.7.1' },
    router: {
      name: '@octanejs/tanstack-router',
      version: '0.1.60',
      coreName: '@tanstack/router-core',
      coreVersion: '1.171.15',
    },
  },
} satisfies Record<RendererName, RendererProfile>;

const createDeliveryUnit = (appId: string) => ({
  appId,
  buildMarker: `build-${appId}`,
  deployProfile: 'cloudflare-ssr-mf-effect-v1' as const,
  kind: 'microvertical-delivery-unit' as const,
  packageName: `@profile-test/${appId}`,
  schemaVersion: 1 as const,
  sourceRevision: 'profile-test-revision',
  unitId: `profile-test/${appId}`,
  version: '0.1.0',
});

const uiOptions = (
  appId: string,
  renderer: keyof typeof profiles = 'react',
) => ({
  identity: {
    renderer,
    appId,
    entryName: 'main',
    protocolVersion: 1 as const,
    buildId: createDeliveryUnit(appId).buildMarker,
  },
  profile: profiles[renderer],
  routerBindings: {
    main: {
      owner: 'fixture-file-routes',
      evidence: 'file-routes' as const,
      defaultProvider: {
        framework: renderer === 'react' ? ('tanstack' as const) : renderer,
        ...profiles[renderer].router,
      },
      providers: [
        {
          framework: renderer === 'react' ? ('tanstack' as const) : renderer,
          ...profiles[renderer].router,
        },
      ] as const,
    },
  },
});

const writeWorkspace = ({
  surfaceProfile = 'full-stack',
  renderer = 'react',
  artifact,
  rendererProjection = true,
}: {
  surfaceProfile?: 'api-only' | 'ui-only' | 'full-stack';
  renderer?: keyof typeof profiles;
  artifact?: unknown;
  /** False for a topology authored before renderer selection. */
  rendererProjection?: boolean;
} = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appId = 'catalog';
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'cloudflare-delivery-profile-',
    });
    const appDirectory = path.join(workspaceRoot, 'verticals', appId);
    const ui = uiOptions(appId, renderer);
    yield* fileSystem.makeDirectory(path.join(workspaceRoot, 'topology'), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(
      path.join(workspaceRoot, 'topology/reference-topology.json'),
      `${yield* encodeJson({
        shell: { id: 'shell', kind: 'shell', path: 'shell' },
        verticals: [
          {
            id: appId,
            kind: 'vertical',
            path: `verticals/${appId}`,
            surfaceProfile,
            deliveryUnit: createDeliveryUnit(appId),
            ...(surfaceProfile === 'api-only' || !rendererProjection
              ? {}
              : {
                  renderer,
                  rendererIdentity: ui.identity,
                  rendererProfile: ui.profile,
                  routerBindings: ui.routerBindings,
                }),
          },
        ],
      })}\n`,
    );
    yield* fileSystem.makeDirectory(path.join(appDirectory, 'shared'), {
      recursive: true,
    });
    const emittedArtifact =
      artifact ??
      createUltramodernBuildArtifact(
        createDeliveryUnit(appId),
        surfaceProfile === 'api-only' ? {} : { ui },
      );
    yield* fileSystem.writeFileString(
      path.join(appDirectory, 'shared/ultramodern-build.json'),
      `${yield* encodeJson(emittedArtifact)}\n`,
    );
    yield* fileSystem.makeDirectory(path.join(appDirectory, 'dist'), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(
      path.join(appDirectory, 'dist/ultramodern-build.json'),
      yield* encodeJson(emittedArtifact),
    );
    return { appDirectory, artifact: emittedArtifact };
  });

it.each(['api-only', 'ui-only', 'full-stack'] as const)(
  'stamps only topology-emitted surfaces for %s without inventing UI',
  surfaceProfile =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { appDirectory } = yield* writeWorkspace({ surfaceProfile });
      const topology = yield* Effect.promise(() =>
        resolveTopologyDeliveryUnit(appDirectory),
      );
      const worker = yield* Effect.promise(() =>
        resolveWorkerDeliveryUnitStamp(
          appDirectory,
          path.join(appDirectory, 'dist'),
        ),
      );

      expect(Boolean(topology?.surfaces.ui)).toBe(
        surfaceProfile !== 'api-only',
      );
      expect(Boolean(worker?.surfaces.ui)).toBe(surfaceProfile !== 'api-only');
      expect(Boolean(topology?.surfaces.api)).toBe(
        surfaceProfile !== 'ui-only',
      );
      expect(Boolean(worker?.surfaces.api)).toBe(surfaceProfile !== 'ui-only');
      if (surfaceProfile === 'api-only') {
        expect(Object.hasOwn(worker?.surfaces ?? {}, 'ui')).toBe(false);
      }

      const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];
      verifyDeliveryUnitIdentity(
        issues,
        { deliveryUnit: worker },
        'modern-worker-manifest.json',
        topology,
      );
      expect(issues).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

it('accepts a UI topology authored without a renderer projection', () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { appDirectory } = yield* writeWorkspace({
      rendererProjection: false,
    });
    const topology = yield* Effect.promise(() =>
      resolveTopologyDeliveryUnit(appDirectory),
    );
    expect(topology?.appId).toBe('catalog');
    expect(topology?.surfaces.ui).toMatchObject({
      unitId: createDeliveryUnit('catalog').unitId,
      surface: 'ui',
    });
    expect(topology?.surfaces.ui?.rendererIdentity).toBeUndefined();
    const worker = yield* Effect.promise(() =>
      resolveWorkerDeliveryUnitStamp(
        appDirectory,
        path.join(appDirectory, 'dist'),
      ),
    );
    // The finalized build carries the identity the app config resolved.
    expect(worker?.surfaces.ui).toMatchObject({
      rendererIdentity: uiOptions('catalog').identity,
      rendererProfile: profiles.react,
    });
    const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];
    verifyDeliveryUnitIdentity(
      issues,
      { deliveryUnit: worker },
      'modern-worker-manifest.json',
      topology,
    );
    expect(issues).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('rejects a partial UI renderer projection in the topology', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory } = yield* writeWorkspace();
    const topologyPath = path.join(
      appDirectory,
      '../../topology/reference-topology.json',
    );
    const topology = yield* decodeTopology(
      yield* fileSystem.readFileString(topologyPath),
    );
    const { rendererIdentity, ...partial } = topology.verticals[0];
    expect(rendererIdentity).toBeDefined();
    yield* fileSystem.writeFileString(
      topologyPath,
      yield* encodeJson({ ...topology, verticals: [partial] }),
    );
    yield* Effect.promise(() =>
      expect(resolveTopologyDeliveryUnit(appDirectory)).rejects.toThrow(
        /cloudflare-delivery-unit/,
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it.each(['react', 'solid', 'octane'] as const)(
  'preserves the actual %s UI renderer identity and profile in the worker stamp',
  renderer =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { appDirectory } = yield* writeWorkspace({ renderer });
      const worker = yield* Effect.promise(() =>
        resolveWorkerDeliveryUnitStamp(
          appDirectory,
          path.join(appDirectory, 'dist'),
        ),
      );

      expect(worker).toMatchObject(createDeliveryUnit('catalog'));
      expect(worker?.surfaces.ui).toMatchObject({
        ...createDeliveryUnit('catalog'),
        surface: 'ui',
        rendererIdentity: uiOptions('catalog', renderer).identity,
        rendererProfile: profiles[renderer],
        routerBindings: uiOptions('catalog', renderer).routerBindings,
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

it('preserves the compiled build identity without restamping generation inputs', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const initial = createUltramodernBuildArtifact(
      createDeliveryUnit('catalog'),
      { ui: uiOptions('catalog') },
    );
    const finalized = stampUltramodernBuildArtifactIdentity(initial, {
      buildMarker: 'compiled-build-marker',
      sourceRevision: 'b'.repeat(40),
    });
    const { appDirectory } = yield* writeWorkspace({ artifact: finalized });
    yield* fileSystem.writeFileString(
      path.join(appDirectory, 'shared/ultramodern-build.json'),
      yield* encodeJson(initial),
    );
    const worker = yield* Effect.promise(() =>
      resolveWorkerDeliveryUnitStamp(
        appDirectory,
        path.join(appDirectory, 'dist'),
      ),
    );
    expect(worker?.buildMarker).toBe('compiled-build-marker');
    expect(worker?.sourceRevision).toBe('b'.repeat(40));
    expect(worker?.surfaces.ui?.rendererIdentity.buildId).toBe(
      'compiled-build-marker',
    );
    expect(
      yield* decodeJson(
        yield* fileSystem.readFileString(
          path.join(appDirectory, 'shared/ultramodern-build.json'),
        ),
      ),
    ).toEqual(initial);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('persists finalized UI-only output for cold deployment without backend federation', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory, artifact } = yield* writeWorkspace({
      surfaceProfile: 'ui-only',
    });
    const distDirectory = path.join(appDirectory, 'dist-cloudflare');
    const ui = uiOptions('catalog');
    const buildMarker = '9'.repeat(64);
    const sourceRevision = 'b'.repeat(40);
    const resolveRendererBuild = rstest.fn(async () => ({
      buildMarker,
      sourceRevision,
      ui: {
        rendererIdentity: { ...ui.identity, buildId: buildMarker },
        rendererProfile: ui.profile,
        routerBindings: ui.routerBindings,
      },
    }));
    yield* Effect.promise(() =>
      expect(
        resolveWorkerDeliveryUnitStamp(appDirectory, distDirectory),
      ).rejects.toThrow(/Finalized build artifact is required/),
    );

    const afterBuild: Array<() => Promise<void>> = [];
    backendFederationBuildPlugin({
      resolveRendererBuild,
      rendererBuildPlugin: '@modern-js/renderer-react-build-metadata',
    }).setup({
      getAppContext: () => ({
        appDirectory,
        distDirectory,
        entrypoints: [{ entryName: 'main', isMainEntry: true }],
      }),
      onAfterBuild: handler => afterBuild.push(handler),
    });
    expect(resolveRendererBuild).not.toHaveBeenCalled();
    expect(afterBuild).toHaveLength(1);
    yield* Effect.promise(() => afterBuild[0]!());

    const persisted = yield* fileSystem.readFileString(
      path.join(distDirectory, 'ultramodern-build.json'),
    );
    expect(
      yield* fileSystem.readFileString(
        path.join(distDirectory, 'public/ultramodern-build.json'),
      ),
    ).toBe(persisted);
    const worker = yield* Effect.promise(() =>
      resolveWorkerDeliveryUnitStamp(appDirectory, distDirectory),
    );
    expect(worker?.buildMarker).toBe(buildMarker);
    expect(worker?.sourceRevision).toBe(sourceRevision);
    expect(worker?.surfaces.ui?.rendererIdentity).toEqual({
      ...ui.identity,
      buildId: buildMarker,
    });
    expect(worker?.surfaces.ui?.rendererProfile).toEqual(ui.profile);
    expect(worker?.surfaces.ui?.routerBindings).toEqual(ui.routerBindings);
    expect(Object.hasOwn(worker?.surfaces ?? {}, 'api')).toBe(false);
    expect(
      yield* decodeJson(
        yield* fileSystem.readFileString(
          path.join(appDirectory, 'shared/ultramodern-build.json'),
        ),
      ),
    ).toEqual(artifact);
    for (const file of ['backendRemoteEntry.cjs', 'backend-mf-manifest.json'])
      expect(yield* fileSystem.exists(path.join(distDirectory, file))).toBe(
        false,
      );
    expect(resolveRendererBuild).toHaveBeenCalledOnce();
    expect(resolveRendererBuild).toHaveBeenCalledWith({
      appDirectory,
      distDirectory,
      entrypoints: [{ entryName: 'main', isMainEntry: true }],
    });
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('does not manufacture a finalized UI-only artifact when its compiler output is missing', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory } = yield* writeWorkspace({
      surfaceProfile: 'ui-only',
    });
    const distDirectory = path.join(appDirectory, 'dist-cloudflare');
    const afterBuild: Array<() => Promise<void>> = [];
    backendFederationBuildPlugin({
      resolveRendererBuild: async () => {
        throw new Error('Finalized renderer output is missing');
      },
      rendererBuildPlugin: '@modern-js/renderer-react-build-metadata',
    }).setup({
      getAppContext: () => ({
        appDirectory,
        distDirectory,
        entrypoints: [{ entryName: 'main', isMainEntry: true }],
      }),
      onAfterBuild: handler => afterBuild.push(handler),
    });
    yield* Effect.promise(() =>
      expect(afterBuild[0]!()).rejects.toThrow(
        'Finalized renderer output is missing',
      ),
    );
    expect(
      yield* fileSystem.exists(
        path.join(distDirectory, 'ultramodern-build.json'),
      ),
    ).toBe(false);
    yield* Effect.promise(() =>
      expect(
        resolveWorkerDeliveryUnitStamp(appDirectory, distDirectory),
      ).rejects.toThrow(/Finalized build artifact is required/),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('rejects a generation-only artifact before worker output and preserves required final bindings', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory } = yield* writeWorkspace();
    yield* fileSystem.remove(
      path.join(appDirectory, 'dist/ultramodern-build.json'),
    );
    yield* Effect.promise(() =>
      expect(
        resolveWorkerDeliveryUnitStamp(
          appDirectory,
          path.join(appDirectory, 'dist'),
        ),
      ).rejects.toThrow(/Finalized build artifact is required/),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('rejects a record-only artifact for a UI topology instead of inventing a UI stamp', () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { appDirectory } = yield* writeWorkspace({
      artifact: createUltramodernBuildArtifact(createDeliveryUnit('catalog')),
    });
    yield* Effect.promise(() =>
      expect(
        resolveWorkerDeliveryUnitStamp(
          appDirectory,
          path.join(appDirectory, 'dist'),
        ),
      ).rejects.toThrow('Build artifact UI surface must match'),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('rejects an actual UI artifact for API-only topology', () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { appDirectory } = yield* writeWorkspace({
      surfaceProfile: 'api-only',
      artifact: createUltramodernBuildArtifact(createDeliveryUnit('catalog'), {
        ui: uiOptions('catalog'),
      }),
    });
    yield* Effect.promise(() =>
      expect(
        resolveWorkerDeliveryUnitStamp(
          appDirectory,
          path.join(appDirectory, 'dist'),
        ),
      ).rejects.toThrow('Build artifact UI surface must match'),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('rejects an API-only artifact belonging to another app despite identical delivery identity', () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { appDirectory } = yield* writeWorkspace({
      surfaceProfile: 'api-only',
      artifact: createUltramodernBuildArtifact({
        ...createDeliveryUnit('catalog'),
        appId: 'inventory',
      }),
    });
    yield* Effect.promise(() =>
      expect(
        resolveWorkerDeliveryUnitStamp(
          appDirectory,
          path.join(appDirectory, 'dist'),
        ),
      ).rejects.toThrow('Build artifact appId must match'),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('rejects compiler profile drift even when delivery-unit identity matches', () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const ui = uiOptions('catalog');
    const { appDirectory } = yield* writeWorkspace({
      artifact: createUltramodernBuildArtifact(createDeliveryUnit('catalog'), {
        ui: {
          ...ui,
          profile: {
            ...ui.profile,
            compiler: { ...ui.profile.compiler, version: '2.0.0' },
          },
        },
      }),
    });
    yield* Effect.promise(() =>
      expect(
        resolveWorkerDeliveryUnitStamp(
          appDirectory,
          path.join(appDirectory, 'dist'),
        ),
      ).rejects.toThrow('rendererProfile.compiler.version'),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('rejects obsolete artifact schema before stamping a worker identity', () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const artifact = createUltramodernBuildArtifact(
      createDeliveryUnit('catalog'),
    );
    const { appDirectory } = yield* writeWorkspace({
      surfaceProfile: 'api-only',
      artifact: { ...artifact, schemaVersion: 1 },
    });
    yield* Effect.promise(() =>
      expect(
        resolveWorkerDeliveryUnitStamp(
          appDirectory,
          path.join(appDirectory, 'dist'),
        ),
      ).rejects.toThrow('artifact.schemaVersion'),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

it('rejects a worker manifest that invents a UI surface for api-only', () => {
  const deliveryUnit = createDeliveryUnit('catalog');
  const api = { ...deliveryUnit, surface: 'api' as const };
  const ui = { ...deliveryUnit, surface: 'ui' as const };
  const topology = { ...deliveryUnit, surfaces: { api } };
  const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];

  verifyDeliveryUnitIdentity(
    issues,
    { deliveryUnit: { ...deliveryUnit, surfaces: { api, ui } } },
    'modern-worker-manifest.json',
    topology,
  );

  expect(issues).toEqual([
    expect.objectContaining({
      code: 'delivery-unit-drift',
      message: expect.stringContaining('unexpected ui delivery-unit surface'),
    }),
  ]);
});

it('rejects a missing declared API surface marker', () => {
  const deliveryUnit = createDeliveryUnit('catalog');
  const topology = {
    ...deliveryUnit,
    surfaces: { api: { ...deliveryUnit, surface: 'api' as const } },
  };
  const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];

  verifyDeliveryUnitIdentity(
    issues,
    { deliveryUnit: { ...deliveryUnit, surfaces: {} } },
    'modern-worker-manifest.json',
    topology,
  );

  expect(issues).toEqual([
    expect.objectContaining({
      code: 'missing-delivery-unit',
      message: expect.stringContaining(
        'missing the api delivery-unit surface marker',
      ),
    }),
  ]);
});

it.each([undefined, []])(
  'rejects absent or invalid delivery-unit surfaces %j',
  surfaces => {
    const deliveryUnit = createDeliveryUnit('catalog');
    const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];

    verifyDeliveryUnitIdentity(
      issues,
      { deliveryUnit: { ...deliveryUnit, surfaces } },
      'modern-worker-manifest.json',
      {
        ...deliveryUnit,
        surfaces: { api: { ...deliveryUnit, surface: 'api' } },
      },
    );

    expect(issues).toEqual([
      expect.objectContaining({
        code: 'missing-delivery-unit',
        message: expect.stringContaining(
          'missing delivery-unit surface markers',
        ),
      }),
    ]);
  },
);

it('rejects changed UI renderer ABI despite unchanged delivery identity', () => {
  const artifact = createUltramodernBuildArtifact(
    createDeliveryUnit('catalog'),
    {
      ui: uiOptions('catalog'),
    },
  );
  const marker = artifact.surfaces.ui;
  if (marker === undefined) {
    throw new Error('Test artifact must contain a UI surface.');
  }
  const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];

  verifyDeliveryUnitIdentity(
    issues,
    {
      deliveryUnit: {
        ...artifact.deliveryUnit,
        surfaces: {
          ...artifact.surfaces,
          ui: {
            ...marker,
            rendererProfile: {
              ...marker.rendererProfile,
              hydration: {
                ...marker.rendererProfile.hydration,
                version: '19.2.0',
              },
            },
          },
        },
      },
    },
    'modern-worker-manifest.json',
    { ...artifact.deliveryUnit, surfaces: artifact.surfaces },
  );

  expect(issues).toContainEqual(
    expect.objectContaining({
      code: 'delivery-unit-drift',
      message: expect.stringContaining('rendererProfile.hydration.version'),
    }),
  );
});

it('rejects a UI marker with no renderer metadata', () => {
  const deliveryUnit = createDeliveryUnit('catalog');
  const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];

  verifyDeliveryUnitIdentity(
    issues,
    {
      deliveryUnit: {
        ...deliveryUnit,
        surfaces: { ui: { ...deliveryUnit, surface: 'ui' } },
      },
    },
    'modern-worker-manifest.json',
    undefined,
  );

  expect(issues).toContainEqual(
    expect.objectContaining({
      code: 'delivery-unit-drift',
      message: expect.stringContaining('UI rendererIdentity must be an object'),
    }),
  );
});

it('rejects a delivery-unit stamp that has no known surfaces without a topology declaration', () => {
  const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];
  verifyDeliveryUnitIdentity(
    issues,
    { deliveryUnit: { ...createDeliveryUnit('catalog'), surfaces: {} } },
    'modern-worker-manifest.json',
    undefined,
  );
  expect(issues).toContainEqual(
    expect.objectContaining({ code: 'missing-delivery-unit' }),
  );
});

it.each(['missing root appId', 'wrong root appId', 'missing UI appId'])(
  'rejects %s before a verified worker can fail its renderer guard',
  corruption => {
    const artifact = createUltramodernBuildArtifact(
      createDeliveryUnit('catalog'),
      {
        ui: uiOptions('catalog'),
      },
    );
    const manifest = JSON.parse(
      JSON.stringify({
        deliveryUnit: { ...artifact.deliveryUnit, surfaces: artifact.surfaces },
      }),
    );
    if (corruption === 'missing root appId') {
      delete manifest.deliveryUnit.appId;
    } else if (corruption === 'wrong root appId') {
      manifest.deliveryUnit.appId = 'inventory';
    } else {
      delete manifest.deliveryUnit.surfaces.ui.appId;
    }
    const issues: Parameters<typeof verifyDeliveryUnitIdentity>[0] = [];
    verifyDeliveryUnitIdentity(
      issues,
      manifest,
      'modern-worker-manifest.json',
      {
        ...artifact.deliveryUnit,
        surfaces: artifact.surfaces,
      },
    );
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'delivery-unit-drift',
        message: expect.stringContaining('appId'),
      }),
    );
  },
);
