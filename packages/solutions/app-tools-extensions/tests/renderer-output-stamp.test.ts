import fs from 'node:fs/promises';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import {
  createUltramodernBuildArtifact,
  type RendererName,
} from '@modern-js/backend-federation-contracts';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import {
  emitRendererBuildArtifact,
  type FinalizedRendererBuildOutput,
  type RendererBuildOutputContext,
  rendererBuildArtifactStampPlugin,
} from '../src/release-envelope/renderer-output-stamp';
import { reactReleaseUi } from './renderer-release-fixture';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Intercept the writer's next exclusive open; the scope restores the module. */
const interceptOpen = (implementation: typeof fs.open) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      rstest.spyOn(fs, 'open').mockImplementationOnce(implementation),
    ),
    spy => Effect.sync(() => spy.mockRestore()),
  );

function nativeUi(renderer: Exclude<RendererName, 'react'>, buildId: string) {
  const source = reactReleaseUi(buildId, 'native-ui');
  const provider = {
    framework: renderer,
    name:
      renderer === 'solid'
        ? '@modern-js/renderer-solid'
        : '@octanejs/tanstack-router',
    version: '0.0.1-unit',
    coreName: '@tanstack/router-core',
    coreVersion: '1.0.0-unit',
  } as const;
  const binding = {
    owner: `@modern-js/renderer-${renderer}`,
    evidence: 'file-routes' as const,
    defaultProvider: provider,
    providers: [provider] as const,
  };
  return {
    rendererIdentity: { ...source.rendererIdentity, renderer },
    rendererProfile: {
      ...source.rendererProfile,
      renderer,
      compiler: { name: `${renderer}/compiler`, version: '0.0.1-unit' },
      hydration: { name: renderer, version: '0.0.1-unit' },
      router: {
        name: provider.name,
        version: provider.version,
        coreName: provider.coreName,
        coreVersion: provider.coreVersion,
      },
    },
    routerBindings: { main: binding, csr: { ...binding } },
  };
}

const fixture = (renderer: 'solid' | 'octane') =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'native-output-stamp-unit-',
    });
    const context: RendererBuildOutputContext = {
      appDirectory,
      distDirectory: path.join(appDirectory, 'dist'),
      entrypoints: [
        { entryName: 'main', isMainEntry: true },
        { entryName: 'csr' },
      ],
    };
    const ui = nativeUi(renderer, 'generation-marker');
    const artifact = createUltramodernBuildArtifact(
      {
        schemaVersion: 1,
        kind: 'microvertical-delivery-unit',
        unitId: 'native-unit',
        appId: 'native-ui',
        buildMarker: 'generation-marker',
        sourceRevision: 'workspace',
        packageName: '@unit/native-app',
        version: '0.0.1-unit',
        deployProfile: 'cloudflare-ssr-mf-effect-v1',
      },
      {
        ui: {
          identity: ui.rendererIdentity,
          profile: ui.rendererProfile,
          routerBindings: ui.routerBindings,
        },
      },
    );
    const source = path.join(appDirectory, 'shared/ultramodern-build.json');
    yield* fileSystem.makeDirectory(path.dirname(source));
    const sourceBytes = `${yield* encodeJson(artifact)}\n`;
    yield* fileSystem.writeFileString(source, sourceBytes);
    const output = {
      buildMarker: 'compiled-marker',
      sourceRevision: 'actual-application-revision',
      ui: nativeUi(renderer, 'compiled-marker'),
    } satisfies FinalizedRendererBuildOutput;
    const options = {
      rendererBuildPlugin:
        `@modern-js/renderer-${renderer}-infrastructure` as const,
      resolveRendererBuild: async () => output,
    };
    return { context, source, sourceBytes, artifact, output, options };
  });

describe('finalized native UI output stamping', () => {
  it.each(['solid', 'octane'] as const)(
    'stamps actual %s identity in both carriers without a backend surface or generation edit',
    renderer =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { context, source, sourceBytes, artifact, output, options } =
          yield* fixture(renderer);
        const result = yield* Effect.promise(() =>
          emitRendererBuildArtifact(context, options),
        );
        expect(result?.deliveryUnit.buildMarker).toBe(output.buildMarker);
        expect(result?.deliveryUnit.sourceRevision).toBe(output.sourceRevision);
        expect(result?.surfaces.ui?.routerBindings).toEqual(
          output.ui.routerBindings,
        );
        if (result === undefined) throw new Error('Missing stamped artifact');
        expect(Object.keys(result.surfaces)).toEqual(
          Object.keys(artifact.surfaces),
        );
        const root = yield* fileSystem.readFile(
          path.join(context.distDirectory, 'ultramodern-build.json'),
        );
        const publicCarrier = yield* fileSystem.readFile(
          path.join(context.distDirectory, 'public/ultramodern-build.json'),
        );
        expect(Array.from(root)).toEqual(Array.from(publicCarrier));
        expect(yield* fileSystem.readFileString(source)).toBe(sourceBytes);
        expect(yield* fileSystem.readDirectory(context.distDirectory)).toEqual([
          'public',
          'ultramodern-build.json',
        ]);
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('runs only after its required metadata producer and leaves API-only output alone', () =>
    Effect.gen(function* () {
      const { context, options } = yield* fixture('solid');
      const resolver = rstest.fn(options.resolveRendererBuild);
      const plugin = rendererBuildArtifactStampPlugin({
        ...options,
        resolveRendererBuild: resolver,
      });
      expect(plugin.pre).toEqual([options.rendererBuildPlugin]);
      expect(plugin.required).toEqual([options.rendererBuildPlugin]);
      let callback: (() => Promise<void>) | undefined;
      plugin.setup({
        getAppContext: () => context,
        onAfterBuild: handler => {
          callback = handler;
        },
      });
      expect(resolver).not.toHaveBeenCalled();
      if (callback === undefined) throw new Error('Missing build callback');
      yield* Effect.promise(callback);
      expect(resolver).toHaveBeenCalledExactlyOnceWith(context);
      plugin.setup({
        getAppContext: () => ({ ...context, apiOnly: true }),
        onAfterBuild: handler => {
          callback = handler;
        },
      });
      if (callback === undefined) throw new Error('Missing build callback');
      yield* Effect.promise(callback);
      expect(resolver).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('does not invent a build carrier for an ordinary app and fails on a missing declared carrier', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { context, source, options } = yield* fixture('octane');
      yield* fileSystem.remove(source);
      const resolver = rstest.fn(options.resolveRendererBuild);
      expect(
        yield* Effect.promise(() =>
          emitRendererBuildArtifact(context, {
            ...options,
            resolveRendererBuild: resolver,
          }),
        ),
      ).toBeUndefined();
      expect(resolver).not.toHaveBeenCalled();
      yield* fileSystem.writeFileString(
        source.replace(/\.json$/u, '.ts'),
        'export const generatedArtifact = {};',
      );
      yield* Effect.promise(() =>
        expect(emitRendererBuildArtifact(context, options)).rejects.toThrow(
          'missing its build carrier',
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects malformed source, headless UI configuration, and full captured profile/map drift before any output write', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      for (const mode of [
        'malformed',
        'headless',
        'profile',
        'map',
        'primary',
        'duplicate',
      ]) {
        const { context, source, artifact, output, options } =
          yield* fixture('solid');
        if (mode === 'malformed')
          yield* fileSystem.writeFileString(source, '{}');
        else if (mode === 'headless') {
          const headless = createUltramodernBuildArtifact(
            artifact.deliveryUnit,
          );
          yield* fileSystem.writeFileString(
            source,
            yield* encodeJson(headless),
          );
        }
        const { rendererProfile, routerBindings, rendererIdentity } = output.ui;
        const ui = { ...output.ui };
        if (mode === 'profile')
          ui.rendererProfile = {
            ...rendererProfile,
            compiler: { ...rendererProfile.compiler, version: '0.0.2-unit' },
          };
        if (mode === 'map')
          ui.routerBindings = {
            ...routerBindings,
            csr: { ...routerBindings.csr, owner: '@unit/another-owner' },
          };
        if (mode === 'primary')
          ui.rendererIdentity = { ...rendererIdentity, entryName: 'csr' };
        const buildContext =
          mode === 'duplicate'
            ? {
                ...context,
                entrypoints: [...context.entrypoints, { entryName: 'main' }],
              }
            : context;
        yield* Effect.promise(() =>
          expect(
            emitRendererBuildArtifact(buildContext, {
              ...options,
              resolveRendererBuild: rstest
                .fn<typeof options.resolveRendererBuild>()
                .mockResolvedValue({ ...output, ui }),
            }),
          ).rejects.toThrow(),
        );
        expect(yield* fileSystem.exists(context.distDirectory)).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('names the drifted entry and the recapture command when modern.config renames the main entry after capture', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { context, output, options } = yield* fixture('solid');
      // The generator captured `main`; the edited config keeps the default `index`.
      const failure = emitRendererBuildArtifact(
        {
          ...context,
          entrypoints: [{ entryName: 'index', isMainEntry: true }],
        },
        {
          ...options,
          resolveRendererBuild: rstest
            .fn<() => Promise<FinalizedRendererBuildOutput>>()
            .mockResolvedValue({
              ...output,
              ui: {
                ...output.ui,
                rendererIdentity: {
                  ...output.ui.rendererIdentity,
                  entryName: 'index',
                },
                routerBindings: { index: output.ui.routerBindings.main },
              },
            }),
        },
      );
      yield* Effect.promise(() =>
        expect(failure).rejects.toThrow(
          'rendererIdentity (captured entry main, built entry index); routerBindings (captured entries main, csr, built entries index) differ from shared/ultramodern-build.json',
        ),
      );
      yield* Effect.promise(() =>
        expect(failure).rejects.toThrow(
          'ultramodern-create ultramodern sync-delivery-unit',
        ),
      );
      expect(yield* fileSystem.exists(context.distDirectory)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('preserves the exact selected fourth metadata producer without substituting a built-in owner', () => {
    const rendererBuildPlugin = '@fixture/fourth-native-infrastructure';
    const resolveRendererBuild = () => {
      throw new Error('Unexpected metadata resolution');
    };
    const plugin = rendererBuildArtifactStampPlugin({
      rendererBuildPlugin,
      resolveRendererBuild,
    });
    expect(plugin.pre).toEqual([rendererBuildPlugin]);
    expect(plugin.required).toEqual([rendererBuildPlugin]);
    for (const invalid of ['', ' ', ' @fixture/fourth-native-infrastructure']) {
      expect(() =>
        rendererBuildArtifactStampPlugin({
          rendererBuildPlugin: invalid,
          resolveRendererBuild,
        }),
      ).toThrow('owning metadata producer');
    }
  });

  it('rejects an unbound metadata resolver before registering a callback', () => {
    const options = {
      rendererBuildPlugin: '@fixture/producer',
      resolveRendererBuild: () => {
        throw new Error('Unexpected metadata resolution');
      },
    };
    Reflect.deleteProperty(options, 'rendererBuildPlugin');
    expect(() => rendererBuildArtifactStampPlugin(options)).toThrow(
      'owning metadata producer',
    );
  });

  it('retires a newly opened partial temp while preserving an existing output on write failure', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { context, options } = yield* fixture('solid');
      const target = path.join(context.distDirectory, 'ultramodern-build.json');
      yield* fileSystem.makeDirectory(context.distDirectory);
      yield* fileSystem.writeFileString(target, 'previous-successful-carrier');
      const open = fs.open.bind(fs);
      let temporary: string | undefined;
      yield* interceptOpen((file, flags) => {
        temporary = String(file);
        return open(file, flags).then(handle => {
          const write = handle.writeFile.bind(handle);
          rstest.spyOn(handle, 'writeFile').mockImplementationOnce(() =>
            write('partial-carrier').then(() => {
              throw Object.assign(new Error('Failed owned temp write'), {
                code: 'EIO',
              });
            }),
          );
          return handle;
        });
      });
      yield* Effect.promise(() =>
        expect(emitRendererBuildArtifact(context, options)).rejects.toThrow(
          'Failed owned temp write',
        ),
      );
      expect(temporary).toBeDefined();
      if (temporary === undefined) throw new Error('Missing temp path');
      expect(yield* fileSystem.exists(temporary)).toBe(false);
      expect(yield* fileSystem.readFileString(target)).toBe(
        'previous-successful-carrier',
      );
      expect(yield* fileSystem.readDirectory(context.distDirectory)).toEqual([
        'ultramodern-build.json',
      ]);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('preserves another owner\u0027s colliding temp and the prior output when exclusive open rejects', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { context, options } = yield* fixture('octane');
      const target = path.join(context.distDirectory, 'ultramodern-build.json');
      yield* fileSystem.makeDirectory(context.distDirectory);
      yield* fileSystem.writeFileString(target, 'previous-successful-carrier');
      const open = fs.open.bind(fs);
      const current = yield* Effect.context();
      let temporary: string | undefined;
      yield* interceptOpen((file, flags) => {
        temporary = String(file);
        return fileSystem
          .writeFileString(temporary, 'another-owner')
          .pipe(Effect.runPromiseWith(current))
          .then(() => open(file, flags));
      });
      yield* Effect.promise(() =>
        expect(emitRendererBuildArtifact(context, options)).rejects.toThrow(
          'EEXIST',
        ),
      );
      if (temporary === undefined) throw new Error('Missing temp path');
      expect(yield* fileSystem.readFileString(temporary)).toBe('another-owner');
      expect(yield* fileSystem.readFileString(target)).toBe(
        'previous-successful-carrier',
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
