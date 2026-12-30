import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import {
  createUltramodernBuildArtifact,
  DELIVERY_UNIT_DEPLOY_PROFILE,
  DELIVERY_UNIT_KIND,
  DELIVERY_UNIT_SCHEMA_VERSION,
  type RendererProfile,
} from '@modern-js/backend-federation-contracts';
import { fs as files } from '@modern-js/utils';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import {
  digestMicroVerticalReleaseEnvelopePayload,
  releaseEnvelopePayload,
} from '../src/release-envelope/canonical';
import {
  emitFrameworkMicroVerticalReleaseEnvelope,
  emitNodeStagedReleaseEnvelope,
  MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
  readFrameworkMicroVerticalReleaseEnvelope,
  verifyBuildOutputReleaseEnvelope,
} from '../src/release-envelope/framework-output';
import {
  createMicroVerticalReleaseEnvelope,
  MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION,
  verifyMicroVerticalReleaseEnvelope,
} from '../src/release-envelope/index';
import type {
  CreateMicroVerticalReleaseEnvelopeInput,
  MicroVerticalReleaseUi,
} from '../src/release-envelope/types';
import { reactReleaseUi } from './renderer-release-fixture';

const identity = {
  unitId: 'test/catalog',
  buildMarker: 'final-build-123',
  sourceRevision: 'a'.repeat(40),
  releaseVersion: '1.0.0',
};
const deliveryUnit = {
  ...identity,
  appId: 'catalog',
  version: identity.releaseVersion,
  packageName: '@test/catalog',
  schemaVersion: DELIVERY_UNIT_SCHEMA_VERSION,
  kind: DELIVERY_UNIT_KIND,
  deployProfile: DELIVERY_UNIT_DEPLOY_PROFILE,
} as const;

const nativeUi = (
  renderer: 'react' | 'solid' | 'octane',
): MicroVerticalReleaseUi => {
  const ui = reactReleaseUi(identity.buildMarker, deliveryUnit.appId);
  if (renderer === 'react') return ui;
  const rendererProfile: RendererProfile =
    renderer === 'solid'
      ? {
          renderer,
          protocolVersion: 1,
          compiler: { name: '@solidjs/compiler', version: '2.0.0-rc.15' },
          hydration: { name: '@solidjs/web', version: '2.0.0-rc.15' },
          router: {
            name: '@tanstack/solid-router',
            version: '2.0.0-rc.8',
            coreName: '@tanstack/router-core',
            coreVersion: '1.171.22',
          },
        }
      : {
          renderer,
          protocolVersion: 1,
          compiler: { name: '@octanejs/rspack-plugin', version: '0.1.55' },
          hydration: { name: 'octane', version: '0.7.1' },
          router: {
            name: '@octanejs/tanstack-router',
            version: '0.1.60',
            coreName: '@tanstack/router-core',
            coreVersion: '1.171.15',
          },
        };
  return {
    rendererIdentity: { ...ui.rendererIdentity, renderer },
    rendererProfile,
    routerBindings: {
      main: {
        owner: `@modern-js/renderer-${renderer}`,
        evidence: 'file-routes',
        defaultProvider: { framework: renderer, ...rendererProfile.router },
        providers: [{ framework: renderer, ...rendererProfile.router }],
      },
    },
  };
};

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const fixture = (ui: MicroVerticalReleaseUi) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'renderer-release-binding-',
    });
    const files = {
      'static/main.js': 'export const render = () => "client";',
      'bundles/main.js': 'export const render = () => "server";',
      'api/index.js': 'export const fetch = () => "api";',
      'backendRemoteEntry.cjs': 'exports.get = () => "api";',
      'remoteEntry.js': 'export const get = () => "catalog";',
      'mf-manifest.json': yield* encodeJson({
        metaData: {
          publicPath: '/',
          remoteEntry: { name: 'remoteEntry.js', path: '', type: 'global' },
        },
        remotes: [],
        exposes: [
          { path: './Route', assets: { js: { sync: ['static/main.js'] } } },
        ],
      }),
      'routes-manifest.json': yield* encodeJson({
        routeAssets: { main: { assets: ['static/main.js'] } },
      }),
      'route.json': yield* encodeJson({
        routes: [{ bundle: 'bundles/main.js' }],
      }),
      'backend-mf-manifest.json': yield* encodeJson({
        backendFederation: { deliveryUnit, versionBoundary: { deliveryUnit } },
      }),
      'ultramodern-build.json': yield* encodeJson(
        createUltramodernBuildArtifact(deliveryUnit, {
          ui: {
            identity: ui.rendererIdentity,
            profile: ui.rendererProfile,
            routerBindings: ui.routerBindings,
          },
        }),
      ),
    };
    for (const [name, contents] of Object.entries(files)) {
      yield* fileSystem.makeDirectory(path.dirname(path.join(root, name)), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(path.join(root, name), contents);
    }
    const input = {
      artifactRoot: root,
      target: 'node',
      identity,
      ui,
      artifacts: Object.keys(files).map(logicalPath => ({
        logicalPath,
        runtime:
          logicalPath === 'mf-manifest.json'
            ? 'browser'
            : logicalPath === 'backend-mf-manifest.json'
              ? 'module-federation-manifest'
              : logicalPath.startsWith('static/')
                ? 'browser'
                : 'nodejs',
      })),
      surfaces: {
        uiClient: ['static/main.js'],
        ssr: ['bundles/main.js'],
        apiBackend: ['api/index.js'],
        backendFederation: {
          manifest: 'backend-mf-manifest.json',
          container: 'backendRemoteEntry.cjs',
        },
      },
    } satisfies CreateMicroVerticalReleaseEnvelopeInput;
    return { root, input };
  });

describe('immutable renderer release binding', () => {
  it('retains and freezes nonprimary router bindings and rejects bound map drift', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const ui = nativeUi('solid');
      const main = ui.routerBindings['main'];
      if (main === undefined) throw new Error('Missing primary binding');
      const fullUi = {
        ...ui,
        routerBindings: {
          ...ui.routerBindings,
          csr: { ...main, owner: 'csr-source-owner' },
        },
      };
      const { root } = yield* fixture(fullUi);
      const envelope = yield* Effect.promise(() =>
        emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly: false,
          distDirectory: root,
          target: 'node',
        }),
      );
      if (envelope?.ui === undefined) throw new Error('Missing release UI');
      expect(envelope.ui.routerBindings).toEqual(fullUi.routerBindings);
      const csr = envelope.ui.routerBindings['csr'];
      if (csr === undefined) throw new Error('Missing CSR binding');
      expect(Object.isFrozen(csr.providers[0])).toBe(true);
      const changed = structuredClone(envelope);
      changed.ui = {
        ...envelope.ui,
        routerBindings: {
          ...envelope.ui.routerBindings,
          csr: {
            ...csr,
            owner: 'different-owner',
          },
        },
      };
      changed.envelopeDigest = digestMicroVerticalReleaseEnvelopePayload(
        releaseEnvelopePayload(changed),
      );
      yield* fileSystem.writeFileString(
        path.join(root, 'release/microvertical-release-envelope.json'),
        yield* encodeJson(changed),
      );
      yield* Effect.promise(() =>
        expect(
          readFrameworkMicroVerticalReleaseEnvelope({ artifactRoot: root }),
        ).rejects.toThrow(/routerBindings differ/),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('requires a canonical router map including the primary entry', () =>
    Effect.gen(function* () {
      const { input } = yield* fixture(nativeUi('solid'));
      for (const routerBindings of [
        undefined,
        {},
        { csr: input.ui.routerBindings['main'] },
        {
          main: {
            ...input.ui.routerBindings['main'],
            evidence: 'plugin-presence',
          },
        },
      ]) {
        yield* Effect.promise(() =>
          expect(
            createMicroVerticalReleaseEnvelope({
              ...input,
              ui: Object.defineProperty({ ...input.ui }, 'routerBindings', {
                value: routerBindings,
                enumerable: true,
              }),
            }),
          ).rejects.toThrow(/routerBindings|evidence/),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
  it.each(['react', 'solid', 'octane'] as const)(
    'preserves %s build evidence in an immutable framework envelope',
    renderer =>
      Effect.gen(function* () {
        const ui = nativeUi(renderer);
        const { root } = yield* fixture(ui);
        const envelope = yield* Effect.promise(() =>
          emitFrameworkMicroVerticalReleaseEnvelope({
            apiOnly: false,
            distDirectory: root,
            target: 'node',
            expectedRendererProfile: ui.rendererProfile,
          }),
        );
        expect(envelope?.schemaVersion).toBe(
          MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION,
        );
        expect(envelope?.ui).toEqual(ui);
        expect(Object.isFrozen(envelope?.ui?.rendererIdentity)).toBe(true);
        expect(Object.isFrozen(envelope?.ui?.rendererProfile.router)).toBe(
          true,
        );
        expect(
          envelope?.artifacts.some(
            artifact => artifact.logicalPath === 'ultramodern-build.json',
          ),
        ).toBe(true);
        yield* Effect.promise(() =>
          expect(
            readFrameworkMicroVerticalReleaseEnvelope({
              artifactRoot: root,
              expectedRendererProfile: ui.rendererProfile,
            }),
          ).resolves.toEqual(envelope),
        );
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('rejects a configured cross-renderer profile before release metadata is emitted', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* fixture(nativeUi('solid'));
      yield* Effect.promise(() =>
        expect(
          emitFrameworkMicroVerticalReleaseEnvelope({
            apiOnly: false,
            distDirectory: root,
            target: 'node',
            expectedRendererProfile: nativeUi('react').rendererProfile,
          }),
        ).rejects.toThrow(/cross-renderer/),
      );
      expect(yield* fileSystem.exists(path.join(root, 'release'))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('binds entry, app, build and compiler evidence to the digest', () =>
    Effect.gen(function* () {
      const { root, input } = yield* fixture(nativeUi('solid'));
      const envelope = yield* Effect.promise(() =>
        createMicroVerticalReleaseEnvelope(input),
      );
      for (const field of ['entryName', 'appId'] as const) {
        const changed = structuredClone(envelope);
        if (changed.ui === undefined) throw new Error('Missing release UI');
        changed.ui.rendererIdentity = {
          ...changed.ui.rendererIdentity,
          [field]: 'different',
        };
        yield* Effect.promise(() =>
          expect(
            verifyMicroVerticalReleaseEnvelope(changed, { artifactRoot: root }),
          ).rejects.toThrow(/canonical payload|primary/),
        );
      }
      const compiler = structuredClone(envelope);
      if (compiler.ui === undefined) throw new Error('Missing release UI');
      compiler.ui.rendererProfile = {
        ...compiler.ui.rendererProfile,
        compiler: {
          ...compiler.ui.rendererProfile.compiler,
          version: '2.0.0-rc.12',
        },
      };
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(compiler, { artifactRoot: root }),
        ).rejects.toThrow(/canonical payload/),
      );
      const build = structuredClone(envelope);
      if (build.ui === undefined) throw new Error('Missing release UI');
      build.ui.rendererIdentity = {
        ...build.ui.rendererIdentity,
        buildId: 'stale-build',
      };
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(build, { artifactRoot: root }),
        ).rejects.toThrow(/buildId.*buildMarker/),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects conflicting bound build carriers even when the envelope digest is valid', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* fixture(nativeUi('solid'));
      const envelope = yield* Effect.promise(() =>
        emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly: false,
          distDirectory: root,
          target: 'node',
        }),
      );
      if (envelope?.ui === undefined) throw new Error('Missing release UI');
      const changed = structuredClone(envelope);
      if (changed.ui === undefined) throw new Error('Missing release UI');
      changed.ui.rendererIdentity = {
        ...changed.ui.rendererIdentity,
        entryName: 'other-entry',
      };
      changed.envelopeDigest = digestMicroVerticalReleaseEnvelopePayload(
        releaseEnvelopePayload(changed),
      );
      yield* fileSystem.writeFileString(
        path.join(root, 'release/microvertical-release-envelope.json'),
        yield* encodeJson(changed),
      );
      yield* Effect.promise(() =>
        expect(
          readFrameworkMicroVerticalReleaseEnvelope({ artifactRoot: root }),
        ).rejects.toThrow(/entryName.*differs|primary/),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('does not trust a re-digested carrier list omitting a producer module', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root } = yield* fixture(nativeUi('react'));
      const original = yield* Effect.promise(() =>
        emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly: false,
          distDirectory: root,
          target: 'node',
        }),
      );
      if (original?.ui === undefined) throw new Error('Missing fixture UI');
      const { ui } = original;
      const metadataFile = path.join(
        root,
        MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
      );
      const metadata = files.readJSONSync(metadataFile);
      expect(metadata.carriers).toContainEqual(
        expect.objectContaining({
          logicalPath: 'remoteEntry.js',
          surfaces: ['uiClient'],
        }),
      );
      metadata.carriers = metadata.carriers.filter(
        (carrier: { logicalPath: string }) =>
          carrier.logicalPath !== 'remoteEntry.js',
      );
      yield* Effect.promise(() => files.writeJSON(metadataFile, metadata));
      const forged = yield* Effect.promise(() =>
        createMicroVerticalReleaseEnvelope({
          artifactRoot: root,
          target: 'node',
          identity: original.identity,
          ui,
          surfaces: original.surfaces,
          artifacts: original.artifacts.map(({ logicalPath, runtime }) => ({
            logicalPath,
            runtime,
          })),
        }),
      );
      yield* Effect.promise(() =>
        files.writeJSON(
          path.join(root, MICROVERTICAL_RELEASE_ENVELOPE_PATH),
          forged,
        ),
      );
      yield* Effect.promise(() =>
        expect(verifyBuildOutputReleaseEnvelope(root, 'node')).rejects.toThrow(
          /carrier metadata differs/u,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('checks the exact federation CSS projection against private route assets before sealing', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* fixture(nativeUi('react'));
      yield* fileSystem.writeFileString(
        path.join(root, 'static/site.css'),
        'body { color: blue }',
      );
      yield* Effect.promise(() =>
        files.writeJSON(path.join(root, 'routes-manifest.json'), {
          routeAssets: {
            main: {
              assets: ['static/main.js'],
              referenceCssAssets: ['static/site.css'],
            },
          },
        }),
      );
      const source = yield* Effect.promise(() =>
        emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly: false,
          distDirectory: root,
          target: 'node',
        }),
      );
      expect(source?.surfaces.uiClient).toContain('static/site.css');
      const outputDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'renderer-release-css-',
      });
      yield* Effect.promise(() =>
        files.copy(root, outputDirectory, {
          filter: file => path.basename(file) !== 'release',
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'index.js'),
        'start();',
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'package.json'),
        '{}',
      );
      const stagedCss = path.join(outputDirectory, 'mf-route-css.json');
      const emit = () =>
        emitNodeStagedReleaseEnvelope({
          distDirectory: root,
          outputDirectory,
        });
      yield* Effect.promise(() =>
        expect(emit()).rejects.toThrow(/CSS projection/u),
      );
      yield* fileSystem.writeFileString(
        stagedCss,
        '{"css":["static/another.css"]}',
      );
      yield* Effect.promise(() =>
        expect(emit()).rejects.toThrow(/CSS projection/u),
      );
      expect(
        yield* fileSystem.exists(path.join(outputDirectory, 'release')),
      ).toBe(false);
      yield* fileSystem.writeFileString(
        stagedCss,
        '{"css":["static/site.css"]}',
      );
      const staged = yield* Effect.promise(() => emit());
      expect(staged?.artifacts).toContainEqual(
        expect.objectContaining({ logicalPath: 'mf-route-css.json' }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('requires native UI evidence and rejects legacy envelopes', () =>
    Effect.gen(function* () {
      const { root, input } = yield* fixture(nativeUi('octane'));
      const { ui: _ui, ...missing } = input;
      yield* Effect.promise(() =>
        expect(createMicroVerticalReleaseEnvelope(missing)).rejects.toThrow(
          /envelope.ui must be an object/,
        ),
      );
      const envelope = yield* Effect.promise(() =>
        createMicroVerticalReleaseEnvelope(input),
      );
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(
            {
              ...envelope,
              schemaVersion: MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION - 1,
            },
            { artifactRoot: root },
          ),
        ).rejects.toThrow(
          `schemaVersion must be ${MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION}`,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects a consuming ABI or entry mismatch before reading release bytes', () =>
    Effect.gen(function* () {
      const { input } = yield* fixture(nativeUi('solid'));
      const envelope = yield* Effect.promise(() =>
        createMicroVerticalReleaseEnvelope(input),
      );
      const expected = nativeUi('solid');
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(envelope, {
            artifactRoot: '/missing-renderer-release-root',
            expectedRendererProfile: {
              ...expected.rendererProfile,
              hydration: {
                ...expected.rendererProfile.hydration,
                version: '2.0.0-rc.12',
              },
            },
          }),
        ).rejects.toThrow(/hydration.version.*consuming renderer profile/),
      );
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(envelope, {
            artifactRoot: '/missing-renderer-release-root',
            expectedRendererIdentity: {
              ...expected.rendererIdentity,
              entryName: 'other-entry',
            },
          }),
        ).rejects.toThrow(/entryName.*consuming renderer identity/),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects a sealed envelope that discards its immutable build carrier', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* fixture(nativeUi('octane'));
      const envelope = yield* Effect.promise(() =>
        emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly: false,
          distDirectory: root,
          target: 'node',
        }),
      );
      if (envelope?.ui === undefined) throw new Error('Missing release UI');
      const changed = structuredClone(envelope);
      changed.artifacts = changed.artifacts.filter(
        artifact => artifact.logicalPath !== 'ultramodern-build.json',
      );
      changed.envelopeDigest = digestMicroVerticalReleaseEnvelopePayload(
        releaseEnvelopePayload(changed),
      );
      yield* fileSystem.writeFileString(
        path.join(root, 'release/microvertical-release-envelope.json'),
        yield* encodeJson(changed),
      );
      yield* Effect.promise(() =>
        expect(
          readFrameworkMicroVerticalReleaseEnvelope({ artifactRoot: root }),
        ).rejects.toThrow(/immutable build artifact must be bound/),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('omits renderer evidence for headless releases and rejects a UI stamp', () =>
    Effect.gen(function* () {
      const { root, input } = yield* fixture(nativeUi('react'));
      const { ui, ...base } = input;
      const headless = {
        ...base,
        surfaces: { ...input.surfaces, uiClient: [], ssr: [] },
      };
      const envelope = yield* Effect.promise(() =>
        createMicroVerticalReleaseEnvelope(headless),
      );
      expect(Object.hasOwn(envelope, 'ui')).toBe(false);
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(envelope, { artifactRoot: root }),
        ).resolves.toEqual(envelope),
      );
      yield* Effect.promise(() =>
        expect(
          createMicroVerticalReleaseEnvelope({ ...headless, ui }),
        ).rejects.toThrow(/forbidden.*API-only/),
      );
      yield* Effect.promise(() =>
        expect(
          createMicroVerticalReleaseEnvelope(
            Object.defineProperty({ ...headless }, 'ui', {
              value: undefined,
              enumerable: true,
            }),
          ),
        ).rejects.toThrow(/forbidden.*API-only/),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
