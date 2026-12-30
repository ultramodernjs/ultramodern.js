import { createHash } from 'node:crypto';
import {
  EFFECT_BFF_CONTEXT_STORAGE_SHARE,
  EFFECT_BFF_HANDLER_FACTORY_REGISTRY_SHARE,
} from '@modern-js/bff-effect/effect-edge';
import type { BackendFederationCommonJsEvaluator } from '@modern-js/server-runtime-extensions/backend-federation-security';
import { evaluateNodeBackendFederationCommonJs } from '@modern-js/server-runtime-extensions/backend-federation-security/node';
import type { ModuleFederationRuntimePlugin } from '@module-federation/runtime';
import { Effect } from 'effect';
import {
  type BackendFederationRemote,
  type BackendFederationRuntimeOptions,
  createBackendFederationLoadEntryPlugin,
  createBackendFederationRuntime,
} from '../src/backend-federation';
import { loadBackendFederatedEffectApi } from '../src/backend-federation/node';
import { effectBffHostShared } from '../src/backend-federation/node-shared';
import { loadBackendFederatedEffectApiFromManifest } from '../src/backend-federation-manifest/node';

const remoteName = 'verticalIntegrityBackend';

// Each evaluation owns fresh container state; `./init-scopes` reports the
// share scopes this evaluation's init() received.
const containerSource = `
const initScopes = [];
const state = { evaluation: {} };
module.exports = {
  init(shareScope) { initScopes.push(shareScope); },
  get(id) {
    if (id === './init-scopes') return () => initScopes;
    if (id === './effect-api' || id === './other-api') return () => ({ id, state });
    throw new Error('Unexpected expose ' + id);
  },
};
`;

const dataEntry = `data:text/javascript;charset=utf-8,${encodeURIComponent(
  containerSource,
)}`;

function countingEvaluator() {
  const sources: string[] = [];
  const evaluateCommonJs: BackendFederationCommonJsEvaluator = (
    source,
    context,
  ) => {
    sources.push(source);
    return evaluateNodeBackendFederationCommonJs(source, context);
  };
  return { evaluateCommonJs, sources };
}

function createRuntime(
  remote: BackendFederationRemote,
  options: Partial<BackendFederationRuntimeOptions> = {},
) {
  const evaluator = countingEvaluator();
  const runtime = createBackendFederationRuntime({
    hostName: 'integrityHost',
    remote,
    shared: effectBffHostShared(),
    ...options,
    entryPolicy: {
      evaluateCommonJs: evaluator.evaluateCommonJs,
      ...options.entryPolicy,
    },
  });
  return { evaluator, runtime };
}

describe('backend federation integrity plugin', () => {
  const globals = globalThis as Record<string, unknown>;

  afterEach(() => {
    delete globals[remoteName];
  });

  test('never uses a preset global container for an unverified or unprovided remote', () =>
    Effect.gen(function* () {
      const presetGet = rs.fn();
      globals[remoteName] = { init() {}, get: presetGet };

      yield* Effect.promise(() =>
        expect(
          createRuntime({
            entry: 'https://catalog.example.test/backendRemoteEntry.cjs',
            name: remoteName,
            type: 'commonjs-module',
          }).runtime.loadRemote(`${remoteName}/effect-api`),
        ).rejects.toThrow(/requires verified entry bytes/u),
      );
      yield* Effect.promise(() =>
        expect(
          createRuntime({
            entry: `static:${remoteName}`,
            name: remoteName,
          }).runtime.loadRemote(`${remoteName}/effect-api`),
        ).rejects.toThrow(`${remoteName} has no entry provider`),
      );

      expect(presetGet).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  test('evaluates and initializes a container once across exposes with the host share scope', () =>
    Effect.gen(function* () {
      const { evaluator, runtime } = createRuntime({
        entry: dataEntry,
        name: remoteName,
        type: 'commonjs-module',
      });

      const first = yield* Effect.promise(() =>
        runtime.loadRemote<{ id: string }>(`${remoteName}/effect-api`),
      );
      const second = yield* Effect.promise(() =>
        runtime.loadRemote<{ id: string }>(`${remoteName}/other-api`),
      );
      const initScopes = yield* Effect.promise(() =>
        runtime.loadRemote<Record<string, unknown>[]>(
          `${remoteName}/init-scopes`,
        ),
      );

      expect([first?.id, second?.id]).toEqual(['./effect-api', './other-api']);
      expect(evaluator.sources).toHaveLength(1);
      expect(initScopes).toHaveLength(1);
      expect(Object.keys(initScopes?.[0] ?? {})).toContain(
        EFFECT_BFF_HANDLER_FACTORY_REGISTRY_SHARE,
      );
    }).pipe(Effect.runPromise));

  test('isolates runtimes that load the same remote entry', () =>
    Effect.gen(function* () {
      const remote: BackendFederationRemote = {
        entry: dataEntry,
        name: remoteName,
        type: 'commonjs-module',
      };
      const first = createRuntime(remote);
      const second = createRuntime(remote);

      const [firstModule, secondModule] = yield* Effect.promise(() =>
        Promise.all([
          first.runtime.loadRemote<{ state: object }>(
            `${remoteName}/effect-api`,
          ),
          second.runtime.loadRemote<{ state: object }>(
            `${remoteName}/effect-api`,
          ),
        ]),
      );

      expect(firstModule?.state).not.toBe(secondModule?.state);
      expect(first.evaluator.sources).toHaveLength(1);
      expect(second.evaluator.sources).toHaveLength(1);
      expect(
        first.runtime.options.remotes.map(remote =>
          'entry' in remote ? remote.entry : undefined,
        ),
      ).toEqual([dataEntry]);
    }).pipe(Effect.runPromise));

  test('lets caller plugins observe Module Federation lifecycle hooks', () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const observer: ModuleFederationRuntimePlugin = {
        name: 'lifecycle-observer',
        async afterMatchRemote({ remoteInfo }) {
          events.push(`afterMatchRemote:${remoteInfo?.name}`);
        },
        async beforeInitContainer(args) {
          events.push(`beforeInitContainer:${args.remoteInfo.name}`);
          return args;
        },
        async onLoad({ expose }) {
          events.push(`onLoad:${expose}`);
        },
      };
      const { runtime } = createRuntime(
        { entry: dataEntry, name: remoteName, type: 'commonjs-module' },
        { plugins: [observer] },
      );

      yield* Effect.promise(() =>
        runtime.loadRemote(`${remoteName}/effect-api`),
      );

      expect(events).toEqual([
        `afterMatchRemote:${remoteName}`,
        `beforeInitContainer:${remoteName}`,
        'onLoad:./effect-api',
      ]);
    }).pipe(Effect.runPromise));

  test('rejects entry bytes whose SHA-256 does not match before evaluation', () =>
    Effect.gen(function* () {
      const entryUrl = 'https://catalog.example.test/backendRemoteEntry.cjs';
      const tampered = containerSource.replace('evaluation', 'tampered__');
      const { evaluator, runtime } = createRuntime(
        {
          entry: entryUrl,
          name: remoteName,
          type: 'commonjs-module',
          verification: {
            byteLength: Buffer.byteLength(containerSource),
            entryUrl,
            remoteName,
            sha256: createHash('sha256').update(containerSource).digest('hex'),
          },
        },
        { entryPolicy: { fetch: async () => new Response(tampered) } },
      );

      yield* Effect.promise(() =>
        expect(
          runtime.loadRemote(`${remoteName}/effect-api`),
        ).rejects.toMatchObject({ code: 'integrity_mismatch' }),
      );
      expect(evaluator.sources).toHaveLength(0);
    }).pipe(Effect.runPromise));

  test('uses the first entry provider that serves a remote', () =>
    Effect.gen(function* () {
      const provider = (brand: string) =>
        createBackendFederationLoadEntryPlugin({
          resolveEntry: rs.fn(() => ({
            get: () => () => ({ brand }),
          })),
        });
      const specific = provider('specific');
      const fallback = provider('fallback');
      const { runtime } = createRuntime(
        { entry: `service:${remoteName}`, name: remoteName },
        { plugins: [specific, fallback] },
      );

      yield* Effect.promise(() =>
        expect(runtime.loadRemote(`${remoteName}/effect-api`)).resolves.toEqual(
          { brand: 'specific' },
        ),
      );
      yield* Effect.promise(() =>
        expect(runtime.loadRemote(`${remoteName}/effect-api`)).resolves.toEqual(
          { brand: 'specific' },
        ),
      );
    }).pipe(Effect.runPromise));

  test('names the remote when its entry scheme has no load path', () =>
    expect(
      createRuntime({
        entry: 'ftp://catalog.example.test/backendRemoteEntry.cjs',
        name: remoteName,
      }).runtime.loadRemote(`${remoteName}/effect-api`),
    ).rejects.toThrow(`${remoteName} uses unsupported entry ftp:`));

  test.each([
    EFFECT_BFF_HANDLER_FACTORY_REGISTRY_SHARE,
    EFFECT_BFF_CONTEXT_STORAGE_SHARE,
  ])('Node loaders reject a caller share that replaces the host %s', name =>
    Effect.gen(function* () {
      const shared = { [name]: { version: '0.0.0', lib: () => ({}) } };
      const reserved = `Share ${name} is reserved`;
      yield* Effect.promise(() =>
        expect(
          loadBackendFederatedEffectApi({
            shared,
          } as unknown as Parameters<typeof loadBackendFederatedEffectApi>[0]),
        ).rejects.toThrow(reserved),
      );
      yield* Effect.promise(() =>
        expect(
          loadBackendFederatedEffectApiFromManifest({
            hostName: 'integrityHost',
            shared,
          } as unknown as Parameters<
            typeof loadBackendFederatedEffectApiFromManifest
          >[0]),
        ).rejects.toThrow(reserved),
      );
    }).pipe(Effect.runPromise),
  );
});
