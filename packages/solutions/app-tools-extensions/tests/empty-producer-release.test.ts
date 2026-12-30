import * as NodeChildProcessSpawner from '@effect/platform-node-shared/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import {
  createUltramodernBuildArtifact,
  DELIVERY_UNIT_DEPLOY_PROFILE,
  DELIVERY_UNIT_KIND,
  DELIVERY_UNIT_SCHEMA_VERSION,
  type DeliveryUnitRecord,
  isUltramodernBuildArtifact,
  stampUltramodernBuildArtifactIdentity,
} from '@modern-js/backend-federation-contracts';
import { fs as files } from '@modern-js/utils';
import { Effect, Layer, Schema, Stream } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import { resolveTopologyDeliveryUnit } from '../src/cloudflare/delivery-unit';
import { createWorkerManifest } from '../src/cloudflare/worker-manifest';
import { createWranglerConfig } from '../src/cloudflare/wrangler-config';
import {
  createMicroVerticalReleaseEnvelope,
  MICROVERTICAL_RELEASE_ENVELOPE_KIND,
  SHELL_RELEASE_ENVELOPE_KIND,
  verifyMicroVerticalReleaseEnvelope,
} from '../src/release-envelope';
import * as sourceFramework from '../src/release-envelope/framework-output';
import { resolveUltramodernReleaseIdentity } from '../src/release-identity';
import {
  reactReleaseUi,
  uiBuildArtifactOptions,
} from './renderer-release-fixture';

const client = 'static/js/index.js';
const ssr = 'bundles/main.js';
const wrangler = createWranglerConfig('/site', {});
const services = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, NodePath.layer),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const writeWorkerFile = (root: string, name: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(root, name);
    if (name !== 'server/modern-worker-manifest.json')
      return yield* fileSystem.writeFileString(
        file,
        yield* encodeJson(name === 'wrangler.json' ? wrangler : {}),
      );
    const artifact = yield* decodeJson(
      yield* fileSystem.readFileString(
        path.join(root, 'public/ultramodern-build.json'),
      ),
    );
    if (!isUltramodernBuildArtifact(artifact))
      throw new Error('Invalid fixture build artifact');
    const manifest = yield* Effect.promise(() =>
      createWorkerManifest(
        root,
        {},
        {
          apiOnly: artifact.surfaces.ui === undefined,
          appDirectory: root,
          distDirectory: path.join(root, 'server'),
          serverPlugins: [],
        },
        { ...artifact.deliveryUnit, surfaces: artifact.surfaces },
      ),
    );
    yield* fileSystem.writeFileString(file, yield* encodeJson(manifest));
  });

// The invoking Git process must not redirect the fixture repository.
const gitEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.toUpperCase().startsWith('GIT_'),
  ),
);

/** Standard output of a Git command that must succeed. */
const git = (cwd: string, args: string[]) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make('git', args, {
      cwd,
      env: gitEnvironment,
      stdin: 'ignore',
    });
    const [stdout, stderr, status] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: 3 },
    );
    expect({ status, stderr }).toMatchObject({ status: 0 });
    return stdout.trim();
  }).pipe(Effect.scoped);

/** The scope restores the variable even when a yielded step fails. */
const withoutEnv = (name: string) =>
  Effect.acquireRelease(
    Effect.sync(() => rstest.stubEnv(name, undefined)),
    stub => Effect.sync(() => stub[Symbol.dispose]()),
  );

const api = 'api/index.js';
const publicPath = 'https://assets.example.test/app/';
const deliveryUnit: DeliveryUnitRecord = {
  appId: 'catalog',
  buildMarker: '0123456789abcdef',
  deployProfile: DELIVERY_UNIT_DEPLOY_PROFILE,
  kind: DELIVERY_UNIT_KIND,
  packageName: '@test/catalog',
  schemaVersion: DELIVERY_UNIT_SCHEMA_VERSION,
  sourceRevision: 'a'.repeat(40),
  unitId: 'test/catalog',
  version: '1.0.0',
};

const fixture = (
  framework: typeof sourceFramework,
  role: 'microvertical' | 'shell' = 'microvertical',
  target: 'node' | 'cloudflare' = 'node',
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'empty-mf-release-',
    });
    const distDirectory = role === 'shell' ? path.join(root, 'dist') : root;
    const unit =
      role === 'shell'
        ? {
            ...deliveryUnit,
            appId: 'shell',
            packageName: '@test/shell',
            unitId: 'test/shell',
          }
        : deliveryUnit;
    const put = (name: string, contents: string) =>
      Effect.gen(function* () {
        yield* fileSystem.makeDirectory(
          path.dirname(path.join(distDirectory, name)),
          {
            recursive: true,
          },
        );
        yield* fileSystem.writeFileString(
          path.join(distDirectory, name),
          contents,
        );
      });
    const json = (name: string, value: unknown) =>
      Effect.flatMap(encodeJson(value), source => put(name, source));
    const manifest = {
      exposes: [],
      remotes:
        role === 'shell'
          ? [
              {
                federationContainerName: 'catalog',
                moduleName: 'catalog',
                alias: 'catalog',
                entry: 'https://assets.example.test/catalog/mf-manifest.json',
              },
            ]
          : [],
      metaData: {
        publicPath,
        remoteEntry: { name: '', path: '', type: 'global' },
      },
    };
    const artifact = createUltramodernBuildArtifact(
      unit,
      uiBuildArtifactOptions(unit.buildMarker, unit.appId),
    );
    if (role === 'shell') {
      // The generated Shell carrier, and the build artifact the renderer build
      // finalized from it. A Shell has no backend producer to restamp it.
      yield* fileSystem.makeDirectory(path.join(root, 'shared'), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(root, 'shared/ultramodern-build.json'),
        yield* encodeJson(artifact),
      );
      yield* json('ultramodern-build.json', artifact);
    } else {
      yield* json('ultramodern-build.json', artifact);
      yield* json('backend-mf-manifest.json', {
        backendFederation: {
          deliveryUnit: unit,
          versionBoundary: { deliveryUnit: unit },
        },
      });
      yield* put('backendRemoteEntry.cjs', 'console.log("compiled fixture");');
    }
    yield* json('mf-manifest.json', manifest);
    const routes = (assets: unknown[]) =>
      json('routes-manifest.json', {
        routeAssets: { index: { assets } },
      });
    yield* routes([`${publicPath}${client}`]);
    yield* json('route.json', {
      routes: [
        target === 'node' ? { bundle: ssr } : { worker: 'worker/main.js' },
      ],
    });
    yield* json('package.json', { type: 'module' });
    const modules =
      target === 'node'
        ? [client, ssr, api, 'index.js']
        : [
            client,
            'worker/main.js',
            'worker/__modern_bff_effect.js',
            'worker/__modern_worker_runtime.js',
            'worker/__modern_worker_shared.js',
          ];
    for (const name of modules) {
      yield* put(name, 'console.log("compiled fixture");');
    }
    const emit = () =>
      framework.emitFrameworkMicroVerticalReleaseEnvelope({
        apiOnly: false,
        ...(role === 'shell' ? { appDirectory: root, role } : {}),
        distDirectory,
        target,
      });
    return { root, distDirectory, put, json, manifest, routes, emit };
  });

describe('workspace source revision', () => {
  const framework = sourceFramework;

  const workspaceFixture = () =>
    Effect.gen(function* () {
      const f = yield* fixture(framework);
      const workspaceUnit = { ...deliveryUnit, sourceRevision: 'workspace' };
      yield* f.json(
        'ultramodern-build.json',
        createUltramodernBuildArtifact(
          workspaceUnit,
          uiBuildArtifactOptions(
            workspaceUnit.buildMarker,
            workspaceUnit.appId,
          ),
        ),
      );
      yield* f.json('backend-mf-manifest.json', {
        backendFederation: {
          deliveryUnit: workspaceUnit,
          versionBoundary: { deliveryUnit: workspaceUnit },
        },
      });
      return f;
    });

  test('a plain build emits no envelope instead of failing', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* workspaceFixture();
      yield* Effect.promise(() =>
        expect(
          framework.emitFrameworkMicroVerticalReleaseEnvelope({
            apiOnly: false,
            distDirectory: f.root,
            requirePromotable: false,
            target: 'node',
          }),
        ).resolves.toBeUndefined(),
      );
      expect(
        yield* fileSystem.exists(
          path.join(f.root, framework.MICROVERTICAL_RELEASE_ENVELOPE_PATH),
        ),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('a promotion still refuses the non-promotable identity', () =>
    Effect.gen(function* () {
      const f = yield* workspaceFixture();
      yield* Effect.promise(() =>
        expect(
          framework.emitFrameworkMicroVerticalReleaseEnvelope({
            apiOnly: false,
            distDirectory: f.root,
            target: 'node',
          }),
        ).rejects.toThrow(/cannot produce a promotable envelope/),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});

describe('Shell consumer release', () => {
  const framework = sourceFramework;

  test('binds the clean-Git Shell identity the renderer build stamped on every record', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* withoutEnv('ULTRAMODERN_SOURCE_REVISION');
      const f = yield* fixture(framework, 'shell');
      yield* git(f.root, ['init', '--quiet']);
      yield* fileSystem.writeFileString(
        path.join(f.root, '.gitignore'),
        'dist/\n.output/\n',
      );
      const generatedIdentity = resolveUltramodernReleaseIdentity({
        generationBuildMarker: deliveryUnit.buildMarker,
        unitId: 'test/shell',
        workspaceRoot: f.root,
      });
      expect(generatedIdentity.sourceRevision).toBe('workspace');
      const generatedUnit = {
        ...deliveryUnit,
        ...generatedIdentity,
        appId: 'shell',
        packageName: '@test/shell',
        unitId: 'test/shell',
      };
      const generatedArtifact = createUltramodernBuildArtifact(
        generatedUnit,
        uiBuildArtifactOptions(generatedUnit.buildMarker, 'shell'),
      );
      yield* fileSystem.writeFileString(
        path.join(f.root, 'shared/ultramodern-build.json'),
        yield* encodeJson(generatedArtifact),
      );
      yield* fileSystem.makeDirectory(path.join(f.root, 'topology'), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(f.root, 'topology/reference-topology.json'),
        yield* encodeJson({
          shell: {
            id: 'shell',
            kind: 'shell',
            path: '.',
            surfaceProfile: 'full-stack',
            deliveryUnit: generatedUnit,
            renderer: 'react',
            ...reactReleaseUi(generatedUnit.buildMarker, 'shell'),
          },
          verticals: [],
        }),
      );
      yield* git(f.root, ['add', '.']);
      yield* git(f.root, [
        '-c',
        'user.name=Shell fixture',
        '-c',
        'user.email=shell-fixture@example.test',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        'commit',
        '--quiet',
        '-m',
        'Commit the generated Shell fixture',
      ]);
      const cleanRevision = yield* git(f.root, ['rev-parse', 'HEAD']);
      expect(
        yield* git(f.root, ['status', '--porcelain', '--untracked-files=all']),
      ).toBe('');
      // The renderer build finalizes the generated carrier from the declared
      // delivery unit, which resolves the clean Git identity.
      const stamp = yield* Effect.promise(() =>
        resolveTopologyDeliveryUnit(f.root),
      );
      if (stamp === undefined) {
        throw new Error('Expected the native clean Shell delivery-unit stamp.');
      }
      expect(stamp.sourceRevision).toBe(cleanRevision);
      expect(stamp.buildMarker).not.toBe(generatedIdentity.buildMarker);
      const finalized = stampUltramodernBuildArtifactIdentity(
        generatedArtifact,
        stamp,
      );
      yield* f.json('ultramodern-build.json', {
        ...finalized,
        surfaces: {
          ...finalized.surfaces,
          api: { ...finalized.surfaces.api, sourceRevision: 'b'.repeat(40) },
        },
      });
      yield* Effect.promise(() =>
        expect(f.emit()).rejects.toThrow(
          /surfaces\.api\.sourceRevision: must match artifact\.deliveryUnit\.sourceRevision/u,
        ),
      );
      yield* f.json('ultramodern-build.json', finalized);
      const envelope = yield* Effect.promise(() => f.emit());
      expect(envelope?.identity).toMatchObject({
        buildMarker: stamp.buildMarker,
        sourceRevision: cleanRevision,
      });
      const emitted: unknown = yield* decodeJson(
        yield* fileSystem.readFileString(
          path.join(f.distDirectory, 'ultramodern-build.json'),
        ),
      );
      expect(isUltramodernBuildArtifact(emitted)).toBe(true);
      if (!isUltramodernBuildArtifact(emitted)) {
        throw new Error(
          'Expected a valid native stamped Shell build artifact.',
        );
      }
      for (const identity of [
        emitted.deliveryUnit,
        emitted.surfaces.ui,
        emitted.surfaces.api,
      ]) {
        expect(identity).toMatchObject({
          unitId: stamp.unitId,
          build: stamp.buildMarker,
          buildMarker: stamp.buildMarker,
          sourceRevision: cleanRevision,
        });
      }
      yield* Effect.promise(() =>
        framework.verifyBuildOutputReleaseEnvelope(f.distDirectory, 'node'),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('binds complete Node build and staged output without a backend producer', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework, 'shell');
      const envelope = yield* Effect.promise(() => f.emit());
      if (envelope?.kind !== SHELL_RELEASE_ENVELOPE_KIND) {
        throw new Error('Expected the native Shell release envelope.');
      }
      expect(envelope.identity).toMatchObject({
        unitId: 'test/shell',
        sourceRevision: deliveryUnit.sourceRevision,
      });
      expect(envelope.surfaces).toEqual({
        uiClient: ['mf-manifest.json', 'routes-manifest.json', client],
        ssr: [ssr],
        apiBackend: [api],
      });
      const boundPaths = [
        api,
        ssr,
        client,
        'index.js',
        'mf-manifest.json',
        'package.json',
        'route.json',
        'routes-manifest.json',
        'ultramodern-build.json',
        framework.MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
      ].sort((left, right) => left.localeCompare(right));
      expect(envelope.artifacts.map(artifact => artifact.logicalPath)).toEqual(
        boundPaths,
      );
      const created = yield* Effect.promise(() =>
        createMicroVerticalReleaseEnvelope({
          artifactRoot: f.distDirectory,
          kind: SHELL_RELEASE_ENVELOPE_KIND,
          target: 'node',
          identity: envelope.identity,
          ...(envelope.ui !== undefined ? { ui: envelope.ui } : {}),
          artifacts: envelope.artifacts.map(({ logicalPath, runtime }) => ({
            logicalPath,
            runtime,
          })),
          surfaces: envelope.surfaces,
        }),
      );
      yield* Effect.promise(() =>
        verifyMicroVerticalReleaseEnvelope(created, {
          artifactRoot: f.distDirectory,
          expectedKind: SHELL_RELEASE_ENVELOPE_KIND,
          expectedTarget: 'node',
        }),
      );
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(created, {
            artifactRoot: f.distDirectory,
            expectedKind: MICROVERTICAL_RELEASE_ENVELOPE_KIND,
          }),
        ).rejects.toThrow(/kind/u),
      );
      yield* Effect.promise(() =>
        framework.verifyBuildOutputReleaseEnvelope(f.distDirectory, 'node'),
      );
      const outputDirectory = path.join(f.root, '.output');
      yield* fileSystem.copy(f.distDirectory, outputDirectory, {
        overwrite: true,
      });
      const staged = yield* Effect.promise(() =>
        framework.emitNodeStagedReleaseEnvelope({
          distDirectory: f.distDirectory,
          outputDirectory,
        }),
      );
      expect(staged?.kind).toBe(SHELL_RELEASE_ENVELOPE_KIND);
      expect(staged?.surfaces).toEqual({
        uiClient: envelope.surfaces.uiClient,
        ssr: [ssr, 'index.js'],
        apiBackend: [api],
      });
      expect(staged?.artifacts.map(artifact => artifact.logicalPath)).toEqual(
        boundPaths,
      );
      yield* Effect.promise(() =>
        framework.verifyNodeReleaseEnvelopeStaging({ outputDirectory }),
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, api),
        'tampered staged API',
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyNodeReleaseEnvelopeStaging({ outputDirectory }),
        ).rejects.toThrow(/digest/u),
      );
      yield* f.put(client, 'tampered build client');
      yield* Effect.promise(() =>
        expect(
          framework.verifyBuildOutputReleaseEnvelope(f.distDirectory, 'node'),
        ).rejects.toThrow(/digest/u),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('binds complete Cloudflare build and staged output without a backend producer', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework, 'shell', 'cloudflare');
      const apiPaths = [
        'worker/__modern_bff_effect.js',
        'worker/__modern_worker_runtime.js',
        'worker/__modern_worker_shared.js',
      ];
      const source = yield* Effect.promise(() => f.emit());
      expect(source?.kind).toBe(SHELL_RELEASE_ENVELOPE_KIND);
      expect(source?.surfaces).toEqual({
        uiClient: ['mf-manifest.json', 'routes-manifest.json', client],
        ssr: ['worker/main.js'],
        apiBackend: apiPaths,
      });
      expect(source?.artifacts.map(artifact => artifact.logicalPath)).toEqual(
        [
          client,
          'mf-manifest.json',
          'package.json',
          'route.json',
          'routes-manifest.json',
          'ultramodern-build.json',
          framework.MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
          ...apiPaths,
          'worker/main.js',
        ].sort((left, right) => left.localeCompare(right)),
      );
      yield* Effect.promise(() =>
        framework.verifyBuildOutputReleaseEnvelope(
          f.distDirectory,
          'cloudflare',
        ),
      );
      const outputDirectory = path.join(f.root, '.output');
      for (const [from, to] of [
        ['static', 'public/static'],
        ['mf-manifest.json', 'server/mf-manifest.json'],
        ['routes-manifest.json', 'server/routes-manifest.json'],
        ['ultramodern-build.json', 'public/ultramodern-build.json'],
        ['worker', 'worker'],
        ['route.json', 'server/route.json'],
      ] as const) {
        yield* fileSystem.makeDirectory(
          path.dirname(path.join(outputDirectory, to)),
          {
            recursive: true,
          },
        );
        yield* fileSystem.copy(
          path.join(f.distDirectory, from),
          path.join(outputDirectory, to),
          { overwrite: true },
        );
      }
      for (const name of [
        'server/modern-worker-manifest.json',
        'wrangler.json',
        'package.json',
        'worker/package.json',
      ]) {
        yield* writeWorkerFile(outputDirectory, name);
      }
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'server/index.mjs'),
        'export default {};',
      );
      yield* Effect.promise(() =>
        framework.stageCloudflareReleaseEnvelope({
          distDirectory: f.distDirectory,
          outputDirectory,
        }),
      );
      const staged = yield* Effect.promise(() =>
        framework.emitCloudflareStagedReleaseEnvelope({
          distDirectory: f.distDirectory,
          outputDirectory,
        }),
      );
      expect(staged?.kind).toBe(SHELL_RELEASE_ENVELOPE_KIND);
      expect(staged?.surfaces).toEqual({
        uiClient: [`public/${client}`],
        ssr: ['server/index.mjs', 'worker/main.js'],
        apiBackend: apiPaths,
      });
      expect(staged?.artifacts.map(artifact => artifact.logicalPath)).toEqual(
        [
          'package.json',
          'server/mf-manifest.json',
          'server/routes-manifest.json',
          `public/${client}`,
          'public/ultramodern-build.json',
          framework.MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
          'server/index.mjs',
          'server/modern-worker-manifest.json',
          'server/route.json',
          ...apiPaths,
          'worker/main.js',
          'worker/package.json',
          'wrangler.json',
        ].sort((left, right) => left.localeCompare(right)),
      );
      yield* Effect.promise(() =>
        framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'public', client),
        'tampered staged client',
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
        ).rejects.toThrow(/digest/u),
      );
      yield* f.put('worker/main.js', 'tampered build SSR');
      yield* Effect.promise(() =>
        expect(
          framework.verifyBuildOutputReleaseEnvelope(
            f.distDirectory,
            'cloudflare',
          ),
        ).rejects.toThrow(/digest/u),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects a producer pair and API-only Shell while allowing no local API', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const producer = yield* fixture(framework, 'shell');
      yield* producer.json('backend-mf-manifest.json', {
        backendFederation: { deliveryUnit },
      });
      yield* producer.put(
        'backendRemoteEntry.cjs',
        'exports.handler = () => null;',
      );
      yield* Effect.promise(() =>
        expect(producer.emit()).rejects.toThrow(/Shell.*backend federation/u),
      );

      const apiOnly = yield* fixture(framework, 'shell');
      yield* Effect.promise(() =>
        expect(
          framework.emitFrameworkMicroVerticalReleaseEnvelope({
            apiOnly: true,
            appDirectory: apiOnly.root,
            distDirectory: apiOnly.distDirectory,
            role: 'shell',
            target: 'node',
          }),
        ).rejects.toThrow(/Shell requires a full-stack application/u),
      );

      const missingApi = yield* fixture(framework, 'shell');
      yield* fileSystem.remove(path.join(missingApi.distDirectory, api));
      const envelope = yield* Effect.promise(() => missingApi.emit());
      expect(envelope?.kind).toBe(SHELL_RELEASE_ENVELOPE_KIND);
      expect(envelope?.surfaces.apiBackend).toEqual([]);
      yield* Effect.promise(() =>
        framework.verifyBuildOutputReleaseEnvelope(
          missingApi.distDirectory,
          'node',
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});

describe('empty MF producer', () => {
  const framework = sourceFramework;

  test('retains complete build and Node staged release evidence', () =>
    Effect.gen(function* () {
      const f = yield* fixture(framework);
      const envelope = yield* Effect.promise(() => f.emit());
      expect(envelope?.surfaces.uiClient).toContain(client);
      expect(envelope?.surfaces.ssr).toEqual([ssr]);
      expect(envelope?.surfaces.apiBackend).toEqual([api]);
      yield* Effect.promise(() =>
        framework.verifyBuildOutputReleaseEnvelope(f.root, 'node'),
      );
      const staged = yield* Effect.promise(() =>
        framework.emitNodeStagedReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory: f.root,
        }),
      );
      expect(staged?.surfaces.uiClient).toContain(client);
      yield* Effect.promise(() =>
        framework.verifyNodeReleaseEnvelopeStaging({
          outputDirectory: f.root,
        }),
      );
      yield* f.put(client, 'console.log("tampered");');
      yield* Effect.promise(() =>
        expect(
          framework.verifyBuildOutputReleaseEnvelope(f.root, 'node'),
        ).rejects.toThrow(/digest|hash|size/iu),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('binds route assets under the final Cloudflare public directory', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework);
      yield* f.put('worker/main.js', 'export const render = () => "catalog";');
      yield* f.put(
        'worker/__modern_bff_effect.js',
        'export const handler = () => "api";',
      );
      yield* f.json('route.json', { routes: [{ worker: 'worker/main.js' }] });
      yield* Effect.promise(() =>
        framework.emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly: false,
          distDirectory: f.root,
          target: 'cloudflare',
        }),
      );
      const outputDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'empty-mf-cloudflare-',
      });
      for (const [from, to] of [
        ['static', 'public/static'],
        ['mf-manifest.json', 'server/mf-manifest.json'],
        ['routes-manifest.json', 'server/routes-manifest.json'],
        ['backend-mf-manifest.json', 'public/backend-mf-manifest.json'],
        ['backendRemoteEntry.cjs', 'public/backendRemoteEntry.cjs'],
        ['ultramodern-build.json', 'public/ultramodern-build.json'],
        ['worker', 'worker'],
        ['route.json', 'server/route.json'],
      ] as const) {
        yield* fileSystem.makeDirectory(
          path.dirname(path.join(outputDirectory, to)),
          {
            recursive: true,
          },
        );
        yield* fileSystem.copy(
          path.join(f.root, from),
          path.join(outputDirectory, to),
          { overwrite: true },
        );
      }
      for (const name of [
        'server/modern-worker-manifest.json',
        'wrangler.json',
        'package.json',
        'worker/package.json',
      ]) {
        yield* writeWorkerFile(outputDirectory, name);
      }
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'server/index.mjs'),
        'export default {};',
      );
      const envelope = yield* Effect.promise(() =>
        framework.emitCloudflareStagedReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory,
        }),
      );
      expect(envelope?.surfaces.uiClient).toContain(`public/${client}`);
      yield* Effect.promise(() =>
        framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'public', client),
        'tampered',
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
        ).rejects.toThrow(/digest|hash|size/iu),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('requires every live SSR route reference even when another route has a valid renderer', () =>
    Effect.gen(function* () {
      const f = yield* fixture(framework);
      for (const badRoute of [
        { isSSR: true, bundle: 'bundles/missing.js' },
        { isSSR: true, bundle: 'index.js' },
        { isSSR: true, bundle: api },
        { isSSR: true },
      ]) {
        yield* f.json('route.json', {
          routes: [{ isSSR: true, bundle: ssr }, badRoute],
        });
        yield* Effect.promise(() =>
          expect(f.emit()).rejects.toThrow(
            /no emitted Node SSR execution module/u,
          ),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('refuses empty runtime inputs instead of signing a placeholder as execution evidence', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const empty of [ssr, api, 'backendRemoteEntry.cjs']) {
        const f = yield* fixture(framework);
        yield* f.put(empty, '');
        yield* Effect.promise(() =>
          expect(f.emit()).rejects.toThrow(/Empty release identity carrier/u),
        );
        expect(yield* fileSystem.exists(path.join(f.root, 'release'))).toBe(
          false,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('binds a non-federated live browser from its private route assets, not an unrelated JS file', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework);
      yield* fileSystem.remove(path.join(f.root, 'mf-manifest.json'));
      yield* f.put('static/js/not-used.js', 'console.log("decoy");');
      yield* f.routes([client]);
      expect(
        (yield* Effect.promise(() => f.emit()))?.surfaces.uiClient,
      ).toContain(client);
      yield* Effect.promise(() =>
        framework.verifyBuildOutputReleaseEnvelope(f.root, 'node'),
      );
      yield* f.routes(['static/js/missing.js']);
      yield* Effect.promise(() =>
        expect(f.emit()).rejects.toThrow(/missing.*static\/js\/missing\.js/u),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('does not re-sign substituted Node client, API, backend, SSR or manifest bytes', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework);
      yield* Effect.promise(() => f.emit());
      const outputDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'node-release-proof-',
      });
      yield* Effect.promise(() =>
        files.copy(f.root, outputDirectory, {
          filter: file => path.basename(file) !== 'release',
        }),
      );
      const emit = () =>
        framework.emitNodeStagedReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory,
        });
      for (const file of [
        client,
        api,
        ssr,
        'backendRemoteEntry.cjs',
        'backend-mf-manifest.json',
        'route.json',
        'routes-manifest.json',
        'mf-manifest.json',
        'ultramodern-build.json',
      ]) {
        const target = path.join(outputDirectory, file);
        // A byte change to valid JSON must also fail; parsing the same data is not proof of origin.
        yield* fileSystem.writeFileString(target, ' ', { flag: 'a' });
        yield* Effect.promise(() =>
          expect(emit()).rejects.toThrow(/digest does not match build input/u),
        );
        expect(
          yield* fileSystem.exists(path.join(outputDirectory, 'release')),
        ).toBe(false);
        yield* fileSystem.copyFile(path.join(f.root, file), target);
      }
      yield* Effect.promise(() => emit());
      yield* Effect.promise(() =>
        framework.verifyNodeReleaseEnvelopeStaging({ outputDirectory }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('requires an exact build inventory but permits declared staged data and a crawler policy replacement', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework);
      yield* f.put('public/robots.txt', 'Disallow: /');
      yield* Effect.promise(() => f.emit());
      yield* f.put('public/site.webmanifest', '{}');
      yield* Effect.promise(() =>
        expect(
          framework.verifyBuildOutputReleaseEnvelope(f.root, 'node'),
        ).rejects.toThrow(/inventory|surfaces/u),
      );
      yield* Effect.promise(() => f.emit());
      const outputDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'node-release-assets-',
      });
      yield* fileSystem.copy(f.root, outputDirectory, { overwrite: true });
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'public/robots.txt'),
        'Allow: /',
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'public/docs.html'),
        '<main>App-owned guide</main>',
      );
      const staged = yield* Effect.promise(() =>
        framework.emitNodeStagedReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory,
          declaredPublicAssets: ['public/docs.html'],
        }),
      );
      expect(staged?.artifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            logicalPath: 'public/robots.txt',
            runtime: 'crawler-policy',
          }),
          expect.objectContaining({
            logicalPath: 'public/site.webmanifest',
            runtime: 'public-metadata',
          }),
          expect.objectContaining({
            logicalPath: 'public/docs.html',
            runtime: 'public-asset',
          }),
        ]),
      );
      yield* Effect.promise(() =>
        framework.verifyNodeReleaseEnvelopeStaging({ outputDirectory }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('binds auto and root-relative publicPath route assets', () =>
    Effect.gen(function* () {
      for (const [base, reference] of [
        ['auto', `/${client}`],
        ['/app/', `/app/${client}`],
        ['/', client],
      ] as const) {
        const f = yield* fixture(framework);
        f.manifest.metaData.publicPath = base;
        yield* f.json('mf-manifest.json', f.manifest);
        yield* f.routes([reference]);
        expect(
          (yield* Effect.promise(() => f.emit()))?.surfaces.uiClient,
        ).toContain(client);
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects undeclared, foreign, traversing, missing, and nonbrowser assets', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const reference of [
        `https://foreign.example.test/app/${client}`,
        `${publicPath}../app/${client}`,
        `${publicPath}static/js/missing.js`,
      ]) {
        const f = yield* fixture(framework);
        yield* f.routes([reference]);
        yield* Effect.promise(() =>
          expect(f.emit()).rejects.toThrow(
            /UI\/client manifest references no compiled execution module/u,
          ),
        );
      }
      const f = yield* fixture(framework);
      yield* f.routes([]);
      yield* Effect.promise(() =>
        expect(f.emit()).rejects.toThrow(/no compiled execution module/u),
      );
      yield* fileSystem.remove(path.join(f.root, 'routes-manifest.json'));
      yield* Effect.promise(() => expect(f.emit()).rejects.toThrow(/ENOENT/u));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects browser-named symlinks to server bytes', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework);
      yield* fileSystem.remove(path.join(f.root, client));
      yield* fileSystem.symlink(
        path.join(f.root, api),
        path.join(f.root, client),
      );
      yield* Effect.promise(() =>
        expect(f.emit()).rejects.toThrow(
          /symbolic link.*static\/js\/index\.js/u,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('requires proven empty exposes, remotes, and a native empty remote entry', () =>
    Effect.gen(function* () {
      const f = yield* fixture(framework);
      for (const manifest of [
        { ...f.manifest, exposes: [{ name: './Page' }] },
        { ...f.manifest, remotes: [{ name: 'shell' }] },
        { metaData: f.manifest.metaData, remotes: [] },
        { metaData: f.manifest.metaData, exposes: [] },
        {
          ...f.manifest,
          metaData: {
            ...f.manifest.metaData,
            remoteEntry: { name: '', path: '' },
          },
        },
      ]) {
        yield* f.json('mf-manifest.json', manifest);
        yield* Effect.promise(() =>
          expect(f.emit()).rejects.toThrow(
            /UI\/client manifest references no compiled execution module/u,
          ),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects a mixed delivery-unit identity in empty producer output', () =>
    Effect.gen(function* () {
      const f = yield* fixture(framework);
      yield* f.json('backend-mf-manifest.json', {
        backendFederation: {
          deliveryUnit: { ...deliveryUnit, sourceRevision: 'b'.repeat(40) },
        },
      });
      yield* Effect.promise(() =>
        expect(f.emit()).rejects.toThrow(/must match/u),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});

describe('API-only release', () => {
  const framework = sourceFramework;

  const apiOnlyFixture = (target: 'node' | 'cloudflare') =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework);
      yield* f.json(
        'ultramodern-build.json',
        createUltramodernBuildArtifact(deliveryUnit),
      );
      for (const name of [
        'static',
        'bundles',
        'mf-manifest.json',
        'routes-manifest.json',
        'route.json',
      ]) {
        yield* fileSystem.remove(path.join(f.root, name), {
          force: true,
          recursive: true,
        });
      }
      if (target === 'cloudflare') {
        yield* f.put(
          'worker/__modern_bff_effect.js',
          'exports.fetch = () => "api";',
        );
      }
      const emit = () =>
        framework.emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly: true,
          distDirectory: f.root,
          target,
        });
      return { ...f, emit };
    });

  test('binds the real Node API, backend container and build identity', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* apiOnlyFixture('node');
      yield* f.put('public/robots.txt', 'User-agent: *\nDisallow: /\n');
      yield* f.json('public/.well-known/ontos-module-manifest.json', {
        kind: 'api-contract',
      });
      yield* f.put(
        'public/_headers',
        '/.well-known/ontos-module-manifest.json\n  Cache-Control: no-cache\n',
      );
      const envelope = yield* Effect.promise(() => f.emit());
      expect(envelope?.surfaces).toMatchObject({
        uiClient: [],
        ssr: [],
        apiBackend: [api],
        backendFederation: {
          manifest: 'backend-mf-manifest.json',
          container: 'backendRemoteEntry.cjs',
        },
      });
      expect(envelope?.artifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            logicalPath: 'public/robots.txt',
            runtime: 'crawler-policy',
          }),
          expect.objectContaining({
            logicalPath: 'public/.well-known/ontos-module-manifest.json',
            runtime: 'public-metadata',
          }),
          expect.objectContaining({
            logicalPath: 'public/_headers',
            runtime: 'public-metadata',
          }),
        ]),
      );
      yield* Effect.promise(() =>
        framework.verifyBuildOutputReleaseEnvelope(f.root, 'node'),
      );
      const staged = yield* Effect.promise(() =>
        framework.emitNodeStagedReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory: f.root,
        }),
      );
      expect(staged?.surfaces.uiClient).toEqual([]);
      expect(staged?.surfaces.ssr).toEqual([]);
      expect(staged?.artifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            logicalPath: 'public/robots.txt',
            runtime: 'crawler-policy',
          }),
          expect.objectContaining({
            logicalPath: 'public/.well-known/ontos-module-manifest.json',
            runtime: 'public-metadata',
          }),
          expect.objectContaining({
            logicalPath: 'public/_headers',
            runtime: 'public-metadata',
          }),
        ]),
      );
      yield* Effect.promise(() =>
        framework.verifyNodeReleaseEnvelopeStaging({
          outputDirectory: f.root,
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(f.root, 'public/robots.txt'),
        'Allow: /\n',
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyNodeReleaseEnvelopeStaging({
            outputDirectory: f.root,
          }),
        ).rejects.toThrow(/digest/u),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects missing backend evidence, foreign revision and undeclared UI', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const missing = yield* apiOnlyFixture('node');
      yield* fileSystem.remove(
        path.join(missing.root, 'backendRemoteEntry.cjs'),
      );
      yield* Effect.promise(() =>
        expect(missing.emit()).rejects.toThrow(/manifest and container/u),
      );

      const missingApi = yield* apiOnlyFixture('node');
      yield* fileSystem.remove(path.join(missingApi.root, api));
      yield* Effect.promise(() =>
        expect(missingApi.emit()).rejects.toThrow(
          /no actual compiled Node Effect API artifact/u,
        ),
      );

      const missingEnvelope = yield* apiOnlyFixture('node');
      yield* Effect.promise(() => missingEnvelope.emit());
      yield* fileSystem.remove(
        path.join(
          missingEnvelope.root,
          framework.MICROVERTICAL_RELEASE_ENVELOPE_PATH,
        ),
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyBuildOutputReleaseEnvelope(
            missingEnvelope.root,
            'node',
          ),
        ).rejects.toThrow(/required envelope is missing/u),
      );

      const foreign = yield* apiOnlyFixture('node');
      yield* foreign.json('backend-mf-manifest.json', {
        backendFederation: {
          deliveryUnit: { ...deliveryUnit, sourceRevision: 'b'.repeat(40) },
          versionBoundary: { deliveryUnit },
        },
      });
      yield* Effect.promise(() =>
        expect(foreign.emit()).rejects.toThrow(/must match/u),
      );

      const undeclared = yield* apiOnlyFixture('node');
      yield* undeclared.put(client, 'console.log("unexpected UI")');
      yield* Effect.promise(() =>
        expect(undeclared.emit()).rejects.toThrow(/undeclared UI\/client/u),
      );

      const publicUi = yield* apiOnlyFixture('node');
      yield* publicUi.put('public/index.html', '<main>unexpected UI</main>');
      yield* Effect.promise(() =>
        expect(publicUi.emit()).rejects.toThrow(/undeclared UI\/client/u),
      );

      const wellKnownScript = yield* apiOnlyFixture('node');
      yield* wellKnownScript.put(
        'public/.well-known/client.js',
        'console.log("unexpected UI")',
      );
      yield* Effect.promise(() =>
        expect(wellKnownScript.emit()).rejects.toThrow(
          /undeclared UI\/client/u,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('binds a Cloudflare API worker through final output', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* apiOnlyFixture('cloudflare');
      yield* f.put('public/robots.txt', 'User-agent: *\nDisallow: /\n');
      yield* f.json('public/.well-known/ontos-module-manifest.json', {
        kind: 'api-contract',
      });
      yield* f.put(
        'public/_headers',
        '/.well-known/ontos-module-manifest.json\n  Cache-Control: no-cache\n',
      );
      for (const name of [
        'worker/__modern_worker_runtime.js',
        'worker/__modern_worker_shared.js',
      ]) {
        yield* f.put(name, `export const chunk = '${name}';`);
      }
      const source = yield* Effect.promise(() => f.emit());
      expect(source?.surfaces.uiClient).toEqual([]);
      expect(source?.surfaces.ssr).toEqual([]);
      expect(source?.artifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            logicalPath: 'public/robots.txt',
            runtime: 'crawler-policy',
          }),
          expect.objectContaining({
            logicalPath: 'public/.well-known/ontos-module-manifest.json',
            runtime: 'public-metadata',
          }),
          expect.objectContaining({
            logicalPath: 'public/_headers',
            runtime: 'public-metadata',
          }),
        ]),
      );
      expect(source?.surfaces.apiBackend).toEqual([
        'worker/__modern_bff_effect.js',
        'worker/__modern_worker_runtime.js',
        'worker/__modern_worker_shared.js',
      ]);
      expect(source?.artifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            logicalPath: 'worker/__modern_worker_runtime.js',
            runtime: 'workerd-effect',
          }),
          expect.objectContaining({
            logicalPath: 'worker/__modern_worker_shared.js',
            runtime: 'workerd-effect',
          }),
        ]),
      );
      const outputDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'api-only-cloudflare-release-',
      });
      for (const [from, to] of [
        ['backend-mf-manifest.json', 'public/backend-mf-manifest.json'],
        ['backendRemoteEntry.cjs', 'public/backendRemoteEntry.cjs'],
        ['ultramodern-build.json', 'public/ultramodern-build.json'],
        ['public/robots.txt', 'public/robots.txt'],
        [
          'public/.well-known/ontos-module-manifest.json',
          'public/.well-known/ontos-module-manifest.json',
        ],
        ['public/_headers', 'public/_headers'],
        ['worker/__modern_bff_effect.js', 'worker/__modern_bff_effect.js'],
        [
          'worker/__modern_worker_runtime.js',
          'worker/__modern_worker_runtime.js',
        ],
        [
          'worker/__modern_worker_shared.js',
          'worker/__modern_worker_shared.js',
        ],
      ] as const) {
        yield* fileSystem.makeDirectory(
          path.dirname(path.join(outputDirectory, to)),
          {
            recursive: true,
          },
        );
        yield* fileSystem.copyFile(
          path.join(f.root, from),
          path.join(outputDirectory, to),
        );
      }
      for (const name of [
        'server/index.mjs',
        'server/modern-worker-manifest.json',
        'wrangler.json',
        'package.json',
        'worker/package.json',
      ]) {
        yield* fileSystem.makeDirectory(
          path.dirname(path.join(outputDirectory, name)),
          {
            recursive: true,
          },
        );
        yield* writeWorkerFile(outputDirectory, name);
      }
      yield* Effect.promise(() =>
        framework.stageCloudflareReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory,
        }),
      );
      const staged = yield* Effect.promise(() =>
        framework.emitCloudflareStagedReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory,
        }),
      );
      expect(staged?.surfaces.uiClient).toEqual([]);
      expect(staged?.surfaces.ssr).toEqual([]);
      expect(staged?.surfaces.apiBackend).toEqual(source?.surfaces.apiBackend);
      expect(staged?.artifacts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            logicalPath: 'public/robots.txt',
            runtime: 'crawler-policy',
          }),
          expect.objectContaining({
            logicalPath: 'public/.well-known/ontos-module-manifest.json',
            runtime: 'public-metadata',
          }),
          expect.objectContaining({
            logicalPath: 'public/_headers',
            runtime: 'public-metadata',
          }),
          expect.objectContaining({
            logicalPath: 'public/ultramodern-build.json',
            runtime: 'release-identity-metadata',
          }),
          expect.objectContaining({
            logicalPath: 'worker/__modern_worker_shared.js',
            runtime: 'workerd-effect',
          }),
        ]),
      );
      yield* Effect.promise(() =>
        framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'public/ultramodern-build.json'),
        '{}',
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
        ).rejects.toThrow(/digest/u),
      );
      yield* fileSystem.copyFile(
        path.join(f.root, 'ultramodern-build.json'),
        path.join(outputDirectory, 'public/ultramodern-build.json'),
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'worker/__modern_worker_shared.js'),
        'export const chunk = "tampered";',
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
        ).rejects.toThrow(/digest/u),
      );
      yield* fileSystem.copyFile(
        path.join(f.root, 'worker/__modern_worker_shared.js'),
        path.join(outputDirectory, 'worker/__modern_worker_shared.js'),
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'public/app.js'),
        'console.log("unexpected UI")',
      );
      yield* Effect.promise(() =>
        expect(
          framework.emitCloudflareStagedReleaseEnvelope({
            distDirectory: f.root,
            outputDirectory,
          }),
        ).rejects.toThrow(/undeclared UI\/client/u),
      );
      yield* fileSystem.remove(path.join(outputDirectory, 'public/app.js'));
      yield* fileSystem.remove(
        path.join(outputDirectory, 'worker/__modern_bff_effect.js'),
      );
      yield* Effect.promise(() =>
        expect(
          framework.emitCloudflareStagedReleaseEnvelope({
            distDirectory: f.root,
            outputDirectory,
          }),
        ).rejects.toThrow(/no actual Effect API\/BFF worker/u),
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
        ).rejects.toThrow(/does not exist/u),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects worker support chunks without an API entry and actual SSR code', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const missingApi = yield* apiOnlyFixture('cloudflare');
      yield* fileSystem.remove(
        path.join(missingApi.root, 'worker/__modern_bff_effect.js'),
      );
      yield* missingApi.put('worker/__modern_worker_runtime.js', 'export {};');
      yield* Effect.promise(() =>
        expect(missingApi.emit()).rejects.toThrow(
          /no actual Effect API\/BFF worker artifact/u,
        ),
      );

      const undeclaredSsr = yield* apiOnlyFixture('cloudflare');
      yield* undeclaredSsr.put(
        'worker/main.js',
        'export const render = () => null;',
      );
      yield* Effect.promise(() =>
        expect(undeclaredSsr.emit()).rejects.toThrow(
          /undeclared UI\/client or SSR surface/u,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});

describe('UI-only Cloudflare worker support', () => {
  const framework = sourceFramework;
  const supportPaths = [
    'worker/__modern_worker_runtime.js',
    'worker/__modern_worker_shared.js',
  ];

  const uiOnlyFixture = () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* fixture(framework);
      yield* fileSystem.remove(path.join(f.root, 'api'), { recursive: true });
      yield* fileSystem.remove(path.join(f.root, 'backend-mf-manifest.json'));
      yield* fileSystem.remove(path.join(f.root, 'backendRemoteEntry.cjs'));
      const appDirectory = path.join(f.root, 'apps/catalog');
      const ui = uiBuildArtifactOptions(
        deliveryUnit.buildMarker,
        deliveryUnit.appId,
      ).ui;
      yield* f.json('topology/reference-topology.json', {
        shell: { id: 'host', kind: 'shell', path: 'apps/host' },
        verticals: [
          {
            id: deliveryUnit.appId,
            kind: 'vertical',
            path: 'apps/catalog',
            surfaceProfile: 'ui-only',
            deliveryUnit,
            renderer: ui.profile.renderer,
            rendererIdentity: ui.identity,
            rendererProfile: ui.profile,
            routerBindings: ui.routerBindings,
          },
        ],
      });
      yield* f.json(
        'apps/catalog/shared/ultramodern-build.json',
        createUltramodernBuildArtifact(deliveryUnit, { ui }),
      );
      yield* f.json('route.json', { routes: [{ worker: 'worker/main.js' }] });
      for (const name of ['worker/main.js', ...supportPaths])
        yield* f.put(name, `export const chunk = '${name}';`);
      const emit = () =>
        framework.emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly: false,
          appDirectory,
          distDirectory: f.root,
          target: 'cloudflare',
        });
      const stage = () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const outputDirectory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: 'ui-only-cloudflare-release-',
          });
          for (const [from, to] of [
            ['static', 'public/static'],
            ['mf-manifest.json', 'server/mf-manifest.json'],
            ['routes-manifest.json', 'server/routes-manifest.json'],
            ['ultramodern-build.json', 'public/ultramodern-build.json'],
            ['worker', 'worker'],
            ['route.json', 'server/route.json'],
          ] as const) {
            yield* fileSystem.makeDirectory(
              path.dirname(path.join(outputDirectory, to)),
              {
                recursive: true,
              },
            );
            yield* fileSystem.copy(
              path.join(f.root, from),
              path.join(outputDirectory, to),
              { overwrite: true },
            );
          }
          for (const name of [
            'server/index.mjs',
            'server/modern-worker-manifest.json',
            'wrangler.json',
            'package.json',
            'worker/package.json',
          ]) {
            yield* fileSystem.makeDirectory(
              path.dirname(path.join(outputDirectory, name)),
              {
                recursive: true,
              },
            );
            yield* writeWorkerFile(outputDirectory, name);
          }
          return outputDirectory;
        });
      return { ...f, emit, stage };
    });

  test('binds generic runtime/shared chunks to UI SSR through final staging', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* uiOnlyFixture();
      const source = yield* Effect.promise(() => f.emit());
      expect(source?.surfaces.apiBackend).toEqual([]);
      if (source?.kind !== MICROVERTICAL_RELEASE_ENVELOPE_KIND)
        throw new Error('Expected UI-only microvertical');
      expect(source?.surfaces.backendFederation).toBeUndefined();
      expect(source?.surfaces.ssr).toEqual(
        ['worker/main.js', ...supportPaths].sort(),
      );
      for (const logicalPath of supportPaths)
        expect(source?.artifacts).toContainEqual(
          expect.objectContaining({ logicalPath, runtime: 'workerd' }),
        );
      yield* Effect.promise(() =>
        framework.verifyBuildOutputReleaseEnvelope(f.root, 'cloudflare'),
      );
      const outputDirectory = yield* f.stage();
      const staged = yield* Effect.promise(() =>
        framework.emitCloudflareStagedReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory,
        }),
      );
      expect(staged?.surfaces.apiBackend).toEqual([]);
      if (staged?.kind !== MICROVERTICAL_RELEASE_ENVELOPE_KIND)
        throw new Error('Expected UI-only microvertical');
      expect(staged?.surfaces.backendFederation).toBeUndefined();
      expect(staged?.surfaces.ssr).toEqual(
        ['server/index.mjs', 'worker/main.js', ...supportPaths].sort(),
      );
      for (const logicalPath of supportPaths)
        expect(staged?.artifacts).toContainEqual(
          expect.objectContaining({ logicalPath, runtime: 'workerd' }),
        );
      yield* Effect.promise(() =>
        framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, supportPaths[1]!),
        'export const chunk = "tampered";',
      );
      yield* Effect.promise(() =>
        expect(
          framework.verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
        ).rejects.toThrow(/digest/u),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects a stale UI-only build revision before creating release metadata', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* uiOnlyFixture();
      yield* f.json(
        'ultramodern-build.json',
        createUltramodernBuildArtifact(
          { ...deliveryUnit, sourceRevision: 'b'.repeat(40) },
          uiBuildArtifactOptions(deliveryUnit.buildMarker, deliveryUnit.appId),
        ),
      );
      yield* Effect.promise(() =>
        expect(f.emit()).rejects.toThrow(
          /sourceRevision.*declared delivery unit/u,
        ),
      );
      expect(yield* fileSystem.exists(path.join(f.root, 'release'))).toBe(
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects a Worker with stale embedded rendering data even when staged private files match the build', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* uiOnlyFixture();
      yield* Effect.promise(() => f.emit());
      const outputDirectory = yield* f.stage();
      const file = path.join(
        outputDirectory,
        'server/modern-worker-manifest.json',
      );
      const manifest = files.readJSONSync(file);
      for (const [changed, diagnostic] of [
        [
          {
            ...manifest,
            deliveryUnit: {
              ...manifest.deliveryUnit,
              sourceRevision: 'b'.repeat(40),
            },
          },
          /deliveryUnit/u,
        ],
        [
          { ...manifest, routeSpec: { ...manifest.routeSpec, routes: [] } },
          /routeSpec/u,
        ],
        [
          {
            ...manifest,
            resources: { ...manifest.resources, routeManifest: '{}' },
          },
          /Worker resources/u,
        ],
      ] as const) {
        yield* Effect.promise(() => files.writeJSON(file, changed));
        yield* Effect.promise(() =>
          expect(
            framework.emitCloudflareStagedReleaseEnvelope({
              distDirectory: f.root,
              outputDirectory,
            }),
          ).rejects.toThrow(diagnostic),
        );
        expect(
          yield* fileSystem.exists(path.join(outputDirectory, 'release')),
        ).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('requires immutable private manifests and rejects public leakage or links before Worker sealing', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const f = yield* uiOnlyFixture();
      yield* Effect.promise(() => f.emit());
      const outputDirectory = yield* f.stage();
      const emit = () =>
        framework.emitCloudflareStagedReleaseEnvelope({
          distDirectory: f.root,
          outputDirectory,
        });
      for (const file of [
        'server/route.json',
        'server/routes-manifest.json',
        'server/mf-manifest.json',
        `public/${client}`,
        'worker/main.js',
        ...supportPaths,
      ]) {
        const target = path.join(outputDirectory, file);
        const bytes = yield* fileSystem.readFile(target);
        yield* fileSystem.writeFileString(target, ' ', { flag: 'a' });
        yield* Effect.promise(() =>
          expect(emit()).rejects.toThrow(/digest does not match build input/u),
        );
        yield* fileSystem.writeFile(target, bytes);
      }
      for (const file of [
        'public/route.json',
        'public/renderer-build.json',
        'public/mf-stats.json.gz',
        'public/release/proof.json',
        'public/server/route.json',
      ]) {
        const target = path.join(outputDirectory, file);
        yield* fileSystem.makeDirectory(path.dirname(target), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(target, '{}');
        yield* Effect.promise(() =>
          expect(emit()).rejects.toThrow(/Private release input/u),
        );
        yield* fileSystem.remove(target);
      }
      const manifest = path.join(outputDirectory, 'server/route.json');
      yield* fileSystem.rename(manifest, `${manifest}.copy`);
      yield* fileSystem.symlink('route.json.copy', manifest);
      yield* Effect.promise(() =>
        expect(emit()).rejects.toThrow(/symbolic link.*server\/route\.json/u),
      );
      expect(
        yield* fileSystem.exists(path.join(outputDirectory, 'release')),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('does not downgrade a live Worker without main or honor an environment that redirects static assets', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const f = yield* uiOnlyFixture();
      yield* Effect.promise(() => f.emit());
      const outputDirectory = yield* f.stage();
      for (const config of [
        { assets: wrangler.assets },
        { ...wrangler, main: 'worker/main.js' },
        {
          ...wrangler,
          assets: { ...wrangler.assets, run_worker_first: false },
        },
        {
          ...wrangler,
          env: {
            preview: {
              assets: { ...wrangler.assets, directory: './server' },
            },
          },
        },
      ]) {
        yield* Effect.promise(() =>
          files.writeJSON(path.join(outputDirectory, 'wrangler.json'), config),
        );
        yield* Effect.promise(() =>
          expect(
            framework.emitCloudflareStagedReleaseEnvelope({
              distDirectory: f.root,
              outputDirectory,
            }),
          ).rejects.toThrow(/wrangler.json/u),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects actual BFF entries, API code and backend federation output at build and staging', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const backendPaths of [
        ['worker/__modern_bff_effect.js'],
        ['api/index.js'],
        ['backend-mf-manifest.json', 'backendRemoteEntry.cjs'],
      ]) {
        const f = yield* uiOnlyFixture();
        for (const name of backendPaths) yield* f.put(name, '{}');
        yield* Effect.promise(() =>
          expect(f.emit()).rejects.toThrow(/UI-only application/u),
        );
      }
      const f = yield* uiOnlyFixture();
      yield* Effect.promise(() => f.emit());
      for (const backendPaths of [
        ['worker/__modern_bff_effect.js'],
        ['api/index.js'],
        ['public/backend-mf-manifest.json', 'public/backendRemoteEntry.cjs'],
      ]) {
        const outputDirectory = yield* f.stage();
        for (const name of backendPaths) {
          yield* fileSystem.makeDirectory(
            path.dirname(path.join(outputDirectory, name)),
            {
              recursive: true,
            },
          );
          yield* fileSystem.writeFileString(
            path.join(outputDirectory, name),
            '{}',
          );
        }
        yield* Effect.promise(() =>
          expect(
            framework.emitCloudflareStagedReleaseEnvelope({
              distDirectory: f.root,
              outputDirectory,
            }),
          ).rejects.toThrow(
            /undeclared API\/backend or backend federation artifact/u,
          ),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
