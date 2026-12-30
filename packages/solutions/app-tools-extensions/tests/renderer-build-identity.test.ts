import * as NodeChildProcessSpawner from '@effect/platform-node-shared/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import { resolveUltramodernReleaseIdentity } from '../src/release-identity';
import {
  type RendererBuildIdentityOptions,
  rendererProfileKey,
  resolveRendererBuildIdentities,
} from '../src/renderer-build-identity';

const services = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, NodePath.layer),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// Git hooks export GIT_* variables that would redirect the fixture repository.
const gitFreeEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
);

const commitAll = (cwd: string) =>
  Effect.forEach(
    [
      ['init'],
      ['add', '.'],
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'fixture',
      ],
    ],
    args =>
      Effect.gen(function* () {
        const child = yield* ChildProcess.make('git', args, {
          cwd,
          env: gitFreeEnvironment,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        });
        expect(yield* child.exitCode).toBe(0);
      }).pipe(Effect.scoped),
    { discard: true },
  );

const solidProfile: RendererBuildIdentityOptions['profile'] = {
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
  dependencies: { 'solid-js': '2.0.0-rc.15' },
};

function routerBindings(profile: RendererBuildIdentityOptions['profile']) {
  const provider = { framework: 'solid' as const, ...profile.router };
  return {
    main: {
      owner: '@fixture/solid-native-router',
      evidence: 'file-routes' as const,
      defaultProvider: { ...provider },
      providers: [{ ...provider }] satisfies [typeof provider],
    },
  };
}

const fixture = (options: { git?: boolean } = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projectRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'renderer-build-identity-',
    });
    yield* fileSystem.writeFileString(
      path.join(projectRoot, 'package.json'),
      yield* encodeJson({ name: '@demo/shop', version: '1.0.0' }),
    );
    yield* fileSystem.writeFileString(
      path.join(projectRoot, 'pnpm-lock.yaml'),
      'lock: 1\n',
    );
    yield* fileSystem.writeFileString(
      path.join(projectRoot, 'App.tsx'),
      'export {};\n',
    );
    if (options.git === true) yield* commitAll(projectRoot);
    return {
      projectRoot,
      renderer: 'solid',
      profile: solidProfile,
      routerBindings: routerBindings(solidProfile),
      entryNames: ['main'],
      mode: 'production',
    } satisfies RendererBuildIdentityOptions;
  });

test('one buildId per build feeds every entry identity', () =>
  Effect.gen(function* () {
    const options = yield* fixture();
    const resolved = resolveRendererBuildIdentities(options);
    expect(resolved.buildId).toMatch(/^[a-f0-9]{64}$/u);
    expect(resolved.profileKey).toBe(rendererProfileKey(solidProfile));
    expect(resolved.identities['main']).toEqual({
      renderer: 'solid',
      appId: '@demo/shop',
      entryName: 'main',
      protocolVersion: 1,
      buildId: resolved.buildId,
    });
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('a clean checkout yields a reproducible buildId bound to its lockfile', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const options = yield* fixture({ git: true });
    const first = resolveRendererBuildIdentities(options);
    expect(first.sourceRevision).toMatch(/^[a-f0-9]{40}$/u);
    expect(resolveRendererBuildIdentities(options).buildId).toBe(first.buildId);
    // Editing source makes the tree dirty; the buildId then becomes per-process.
    yield* fileSystem.writeFileString(
      path.join(options.projectRoot, 'App.tsx'),
      'export {}\n',
    );
    const dirty = resolveRendererBuildIdentities(options);
    expect(dirty.sourceRevision).toBe('workspace');
    expect(dirty.buildId).not.toBe(first.buildId);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('a fixed revision binds the production buildId to the lockfile', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const options = {
      ...(yield* fixture()),
      sourceRevision: 'f'.repeat(40),
    };
    const first = resolveRendererBuildIdentities(options);
    expect(first.sourceRevision).toBe('f'.repeat(40));
    expect(resolveRendererBuildIdentities(options).buildId).toBe(first.buildId);
    yield* fileSystem.writeFileString(
      path.join(options.projectRoot, 'pnpm-lock.yaml'),
      'lock: 2\n',
    );
    const relocked = resolveRendererBuildIdentities(options);
    expect(relocked.buildId).not.toBe(first.buildId);
    expect(resolveRendererBuildIdentities(options).buildId).toBe(
      relocked.buildId,
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('development uses a per-process buildId, not the clean revision', () =>
  Effect.gen(function* () {
    const options = { ...(yield* fixture()), sourceRevision: 'f'.repeat(40) };
    const production = resolveRendererBuildIdentities(options);
    const development = resolveRendererBuildIdentities({
      ...options,
      mode: 'development',
    });
    expect(development.buildId).not.toBe(production.buildId);
    expect(
      resolveRendererBuildIdentities({ ...options, mode: 'development' })
        .buildId,
    ).toBe(development.buildId);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('the profile key changes with renderer, versions and protocol only', () => {
  const key = rendererProfileKey(solidProfile);
  expect(rendererProfileKey({ ...solidProfile })).toBe(key);
  expect(
    rendererProfileKey({
      ...solidProfile,
      dependencies: { 'solid-js': '2.0.0-rc.14' },
    }),
  ).not.toBe(key);
  expect(
    rendererProfileKey({
      ...solidProfile,
      compiler: { ...solidProfile.compiler, version: '2.0.0-rc.14' },
    }),
  ).not.toBe(key);
});

test('a renderer that disagrees with its profile is rejected', () =>
  Effect.gen(function* () {
    const options = yield* fixture();
    expect(() =>
      resolveRendererBuildIdentities({ ...options, renderer: 'octane' }),
    ).toThrow(/Renderer\/profile identity mismatch/u);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('apps of one workspace at one clean commit adopt their distinct release identities', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'renderer-build-identity-workspace-',
    });
    yield* fileSystem.writeFileString(
      path.join(workspaceRoot, 'pnpm-lock.yaml'),
      'lock: 1\n',
    );
    for (const app of ['shell', 'catalog']) {
      yield* fileSystem.makeDirectory(path.join(workspaceRoot, 'apps', app), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, 'apps', app, 'package.json'),
        yield* encodeJson({ name: `@demo/${app}`, version: '1.0.0' }),
      );
    }
    yield* commitAll(workspaceRoot);
    // Each unit's release identity, as consumers resolve it before the build.
    const release = (app: string) =>
      resolveUltramodernReleaseIdentity({
        generationBuildMarker: `${app}-generation`,
        unitId: `demo/${app}`,
        workspaceRoot,
      });
    const resolve = (
      app: string,
      deliveryUnit: RendererBuildIdentityOptions['deliveryUnit'] | undefined = {
        unitId: `demo/${app}`,
        ...release(app),
      },
      mode: RendererBuildIdentityOptions['mode'] = 'production',
    ) =>
      resolveRendererBuildIdentities({
        projectRoot: path.join(workspaceRoot, 'apps', app),
        renderer: 'solid',
        profile: solidProfile,
        routerBindings: routerBindings(solidProfile),
        entryNames: ['main'],
        mode,
        appId: app,
        ...(deliveryUnit !== undefined ? { deliveryUnit } : {}),
      });
    const shell = resolve('shell');
    const catalog = resolve('catalog');
    // Same revision, lockfile and renderer profile: only the unit differs.
    expect(shell.sourceRevision).toMatch(/^[a-f0-9]{40}$/u);
    expect(catalog.sourceRevision).toBe(shell.sourceRevision);
    expect(catalog.profileKey).toBe(shell.profileKey);
    expect(catalog.buildId).not.toBe(shell.buildId);
    // A promotable build adopts the unit's pre-build release identity.
    expect(shell.buildId).toBe(release('shell').buildMarker);
    expect(catalog.buildId).toBe(release('catalog').buildMarker);
    expect(shell.buildId).toMatch(/^[a-f0-9]{64}$/u);
    expect(shell.identities['main']?.buildId).toBe(shell.buildId);
    // Undeclared apps still get distinct per-app ids.
    expect(resolve('shell', undefined).buildId).not.toBe(
      resolve('catalog', undefined).buildId,
    );
    // Development stays per process, never the release identity.
    expect(resolve('shell', undefined, 'development').buildId).not.toBe(
      shell.buildId,
    );
    expect(() =>
      resolve('shell', { unitId: ' demo/shell', ...release('shell') }),
    ).toThrow(/unitId/u);
    expect(() =>
      resolve('shell', {
        unitId: 'demo/shell',
        ...release('shell'),
        buildMarker: 'shell-generation',
      }),
    ).toThrow(/must carry the release identity/u);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
