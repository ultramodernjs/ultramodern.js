import { builtinModules, createRequire } from 'node:module';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { SERVICE_WORKER_ENVIRONMENT_NAME } from '@modern-js/builder';
import { fs } from '@modern-js/utils';
import { createRsbuild } from '@rsbuild/core';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import {
  DEFAULT_COMPATIBILITY_DATE,
  REQUIRED_COMPATIBILITY_FLAGS,
} from '../src/cloudflare/constants';
import { createWranglerConfig } from '../src/cloudflare/wrangler-config';
import {
  claimsByFunctionExternal,
  createAbsentOptionalDependencyFilter,
  createRequestRedirectMatcher,
  getCloudflareBuilderEnvironments,
  getCloudflareWorkerRspackConfig,
} from '../src/cloudflare-builder';
import {
  CLOUDFLARE_REQUIRED_COMPATIBILITY_FLAGS,
  CLOUDFLARE_WORKER_NODE_BUILTINS,
  CLOUDFLARE_WORKER_PLATFORM_MODULES,
} from '../src/cloudflare-output-contract';

const require = createRequire(import.meta.url);
const WORKER_TIMEOUT = 120_000;

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeNames = Schema.decodeUnknownEffect(Schema.Array(Schema.String));
const decodeStrings = Schema.decodeUnknownEffect(
  Schema.Record(Schema.String, Schema.String),
);

const createMiniflare = (
  options: Parameters<typeof convertV4MiniflareOptions>[0],
) =>
  Effect.acquireRelease(
    Effect.sync(
      () =>
        new Miniflare(
          convertV4MiniflareOptions({
            compatibilityDate: DEFAULT_COMPATIBILITY_DATE,
            compatibilityFlags: [...CLOUDFLARE_REQUIRED_COMPATIBILITY_FLAGS],
            ...options,
          }),
        ),
    ),
    worker => Effect.promise(() => worker.dispose()),
  );

const writeFile = (root: string, file: string, contents: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(root, file);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.writeFileString(target, contents);
  });

const writePackage = (
  root: string,
  name: string,
  manifest: Record<string, unknown>,
  source: string,
) =>
  Effect.gen(function* () {
    yield* writeFile(
      root,
      `node_modules/${name}/package.json`,
      yield* encodeJson({
        name,
        type: 'module',
        exports: './index.js',
        ...manifest,
      }),
    );
    yield* writeFile(root, `node_modules/${name}/index.js`, source);
  });

describe('Cloudflare worker Node.js compatibility', () => {
  it(
    'lists exactly the Node.js built-ins that workerd provides under nodejs_compat',
    () =>
      Effect.gen(function* () {
        const candidates = [
          ...new Set(builtinModules.map(name => name.replace(/^node:/u, ''))),
        ];
        const worker = yield* createMiniflare({
          modules: true,
          script: `export default { async fetch(request) {
          const available = [];
          for (const name of await request.json()) {
            try { await import('node:' + name); available.push(name); } catch {}
          }
          return Response.json(available);
        } };`,
        });
        const body = yield* encodeJson(candidates);
        const response = yield* Effect.promise(() =>
          worker.dispatchFetch('http://worker/', {
            body,
            method: 'POST',
          }),
        );
        const available = yield* decodeNames(
          yield* Effect.promise(() => response.json()),
        );
        expect([...available].sort()).toEqual(
          [...CLOUDFLARE_WORKER_NODE_BUILTINS].sort(),
        );
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
    WORKER_TIMEOUT,
  );

  it(
    'lists only platform modules that workerd provides',
    () =>
      Effect.gen(function* () {
        const worker = yield* createMiniflare({
          modules: true,
          script: `export default { async fetch(request) {
          const available = [];
          for (const name of await request.json()) {
            try { await import(name); available.push(name); } catch {}
          }
          return Response.json(available);
        } };`,
        });
        const body = yield* encodeJson(CLOUDFLARE_WORKER_PLATFORM_MODULES);
        const response = yield* Effect.promise(() =>
          worker.dispatchFetch('http://worker/', {
            body,
            method: 'POST',
          }),
        );
        expect(yield* Effect.promise(() => response.json())).toEqual([
          ...CLOUDFLARE_WORKER_PLATFORM_MODULES,
        ]);
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
    WORKER_TIMEOUT,
  );

  it('rejects compatibility dates older than the verified built-in contract', () => {
    const configFor = (compatibilityDate: string) =>
      createWranglerConfig('/app', {
        deploy: { worker: { compatibilityDate } },
      } as never);

    expect(() => configFor('2025-01-01')).toThrow(
      `deploy.worker.compatibilityDate must be ${DEFAULT_COMPATIBILITY_DATE} or later`,
    );
    expect(configFor(DEFAULT_COMPATIBILITY_DATE).compatibility_date).toBe(
      DEFAULT_COMPATIBILITY_DATE,
    );
    expect(configFor('2026-09-09').compatibility_date).toBe('2026-09-09');
    const wranglerConfigFor = (compatibility_date: unknown) =>
      createWranglerConfig('/app', {
        deploy: { worker: { wrangler: { compatibility_date } } },
      } as never);
    expect(() => wranglerConfigFor('2025-01-01')).toThrow(
      `deploy.worker.wrangler.compatibility_date must be ${DEFAULT_COMPATIBILITY_DATE} or later`,
    );
    expect(() => wranglerConfigFor(20260602)).toThrow('YYYY-MM-DD string');
    expect(wranglerConfigFor('2026-09-09').compatibility_date).toBe(
      '2026-09-09',
    );
    const envConfigFor = (staging: unknown) =>
      createWranglerConfig('/app', {
        deploy: {
          worker: { wrangler: { env: { staging, preview: { vars: {} } } } },
        },
      } as never);
    expect(() => envConfigFor({ compatibility_date: '2025-01-01' })).toThrow(
      `deploy.worker.wrangler.env.staging.compatibility_date must be ${DEFAULT_COMPATIBILITY_DATE} or later`,
    );
    expect(() => envConfigFor({ compatibility_date: 20260602 })).toThrow(
      'YYYY-MM-DD string',
    );
    expect(() =>
      envConfigFor({ compatibility_flags: 'nodejs_compat' }),
    ).toThrow(
      'deploy.worker.wrangler.env.staging.compatibility_flags must be an array of strings.',
    );
    expect(() => envConfigFor('staging')).toThrow(
      'deploy.worker.wrangler.env.staging must be an object.',
    );
    expect(
      envConfigFor({
        compatibility_date: '2026-09-09',
        compatibility_flags: ['streams_enable_constructors'],
      }).env,
    ).toEqual({
      staging: {
        compatibility_date: '2026-09-09',
        compatibility_flags: [
          'streams_enable_constructors',
          ...REQUIRED_COMPATIBILITY_FLAGS,
        ],
      },
      preview: { vars: {} },
    });
  });

  it('externalizes bare built-ins only where Node accepts the bare name', () => {
    const { externals } = getCloudflareWorkerRspackConfig(['worker']);

    for (const builtin of [
      'console',
      'diagnostics_channel',
      'perf_hooks',
      'querystring',
    ]) {
      expect(externals[builtin]).toBe(`module-import node:${builtin}`);
      expect(externals[`node:${builtin}`]).toBe(
        `module-import node:${builtin}`,
      );
    }
    expect(externals['node:sqlite']).toBe('module-import node:sqlite');
    expect(externals).not.toHaveProperty('sqlite');
    expect(externals).not.toHaveProperty('test');
    expect(externals['cloudflare:sockets']).toBe(
      'module-import cloudflare:sockets',
    );
    expect(externals['cloudflare:workers']).toBe(
      'module-import cloudflare:workers',
    );
  });

  it('leaves only absent optional dependencies missing at runtime', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'cf-optional-',
      });
      yield* writePackage(
        root,
        'consumer',
        {
          optionalDependencies: { 'absent-optional': '*' },
          peerDependencies: {
            'absent-peer': '*',
            'installed-peer': '*',
            'required-peer': '*',
          },
          peerDependenciesMeta: {
            'absent-peer': { optional: true },
            'installed-peer': { optional: true },
          },
        },
        '',
      );
      yield* writePackage(root, 'installed-peer', {}, '');
      const isIgnored = createAbsentOptionalDependencyFilter();
      const context = path.join(root, 'node_modules/consumer');

      expect(isIgnored('absent-peer', context)).toBe(true);
      expect(isIgnored('absent-peer/subpath', context)).toBe(true);
      expect(isIgnored('absent-optional', context)).toBe(true);
      expect(isIgnored('installed-peer', context)).toBe(false);
      expect(isIgnored('required-peer', context)).toBe(false);
      expect(isIgnored('./absent-peer', context)).toBe(false);
      expect(isIgnored('absent-peer', root)).toBe(false);

      yield* writeFile(root, 'vendor/absent-peer/package.json', '{}');
      yield* writeFile(
        root,
        'custom_modules/absent-optional/package.json',
        '{}',
      );
      const isIgnoredWithModules = createAbsentOptionalDependencyFilter(
        undefined,
        [path.join(root, 'vendor'), 'custom_modules', 'node_modules'],
      );
      expect(isIgnoredWithModules('absent-peer', context)).toBe(false);
      expect(isIgnoredWithModules('absent-optional', context)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('keeps package alias-field redirects ahead of the absent fallback', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'cf-alias-field-',
      });
      yield* writePackage(
        root,
        'consumer',
        {
          browser: { 'browser-peer': './worker-shim.js', 'empty-peer': false },
          exports: { worker: { 'nested-peer': './nested-shim.js' } },
          peerDependencies: {
            'absent-peer': '*',
            'browser-peer': '*',
            'empty-peer': '*',
            'nested-peer': '*',
          },
          peerDependenciesMeta: {
            'absent-peer': { optional: true },
            'browser-peer': { optional: true },
            'empty-peer': { optional: true },
            'nested-peer': { optional: true },
          },
        },
        '',
      );
      const context = path.join(root, 'node_modules/consumer');
      const withoutAliasFields = createAbsentOptionalDependencyFilter();
      expect(withoutAliasFields('browser-peer', context)).toBe(true);

      const isIgnored = createAbsentOptionalDependencyFilter(
        undefined,
        undefined,
        ['browser', ['exports', 'worker']],
      );
      expect(isIgnored('browser-peer', context)).toBe(false);
      expect(isIgnored('browser-peer/subpath', context)).toBe(true);
      expect(isIgnored('empty-peer', context)).toBe(false);
      expect(isIgnored('nested-peer', context)).toBe(false);
      expect(isIgnored('absent-peer', context)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('lets function externals claim a request before the absent fallback', () =>
    Effect.gen(function* () {
      const claims = (
        externals: Parameters<typeof claimsByFunctionExternal>[0],
      ) => claimsByFunctionExternal(externals, { request: 'optional-peer' });

      expect(yield* Effect.promise(() => claims([]))).toBe(false);
      expect(
        yield* Effect.promise(() =>
          claims([(_data, callback) => callback(null, undefined)]),
        ),
      ).toBe(false);
      expect(
        yield* Effect.promise(() =>
          claims([(_data, callback) => callback(null, false)]),
        ),
      ).toBe(false);
      expect(
        yield* Effect.promise(() =>
          claims([
            (_data, callback) => callback(null, undefined),
            ({ request }, callback) =>
              callback(null, `module-import ${request}`),
          ]),
        ),
      ).toBe(true);
      expect(
        yield* Effect.promise(() =>
          claims([() => Promise.resolve('module-import optional-peer')]),
        ),
      ).toBe(true);
      expect(
        yield* Effect.promise(() => claims([() => Promise.resolve(undefined)])),
      ).toBe(false);
      const synchronous = ((data: { request?: string }) =>
        data.request === 'optional-peer'
          ? 'module-import optional-peer'
          : undefined) as Parameters<
        typeof claimsByFunctionExternal
      >[0][number];
      expect(yield* Effect.promise(() => claims([synchronous]))).toBe(true);
      expect(
        yield* Effect.promise(() =>
          claims([
            (_data, callback) => callback(new Error('external lookup failed')),
          ]),
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('keeps app aliases and object externals ahead of the absent fallback', () => {
    const isRedirected = createRequestRedirectMatcher({
      externals: [
        {
          'disabled-peer': false,
          'external-peer': 'module-import external-peer',
        },
        /^regex-peer(?:\/.*)?$/u,
        'string-peer',
      ],
      resolve: {
        alias: { 'aliased-peer': '/replacement.js', 'exact-peer$': '/x' },
        fallback: { 'fallback-peer': '/fallback.js' },
      },
    });
    const isIgnored = createAbsentOptionalDependencyFilter(isRedirected);

    expect(isRedirected('aliased-peer')).toBe(true);
    expect(isRedirected('aliased-peer/subpath')).toBe(true);
    expect(isRedirected('aliased-peer-other')).toBe(false);
    expect(isRedirected('exact-peer')).toBe(true);
    expect(isRedirected('exact-peer/subpath')).toBe(false);
    expect(isRedirected('external-peer')).toBe(true);
    expect(isRedirected('disabled-peer')).toBe(false);
    expect(isRedirected('fallback-peer')).toBe(true);
    expect(isRedirected('fallback-peer/subpath')).toBe(true);
    expect(isRedirected('regex-peer')).toBe(true);
    expect(isRedirected('regex-peer/subpath')).toBe(true);
    expect(isRedirected('regex-peer-other')).toBe(false);
    expect(isRedirected('string-peer')).toBe(true);
    expect(isIgnored('aliased-peer', '/any/context')).toBe(false);
    expect(
      createRequestRedirectMatcher({
        resolve: { alias: [{ name: 'array-peer' }] },
      })('array-peer'),
    ).toBe(true);
    const isArrayRedirected = createRequestRedirectMatcher({
      resolve: { alias: [{ name: 'exact-array-peer', onlyModule: true }] },
    });
    expect(isArrayRedirected('exact-array-peer')).toBe(true);
    expect(isArrayRedirected('exact-array-peer/subpath')).toBe(false);
  });

  it(
    'bundles pg, the added built-ins, and an absent optional peer into a worker that loads in workerd',
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'cf-pg-worker-',
        });
        yield* fileSystem.makeDirectory(path.join(root, 'node_modules'), {
          recursive: true,
        });
        fs.symlinkSync(
          path.dirname(require.resolve('pg/package.json')),
          path.join(root, 'node_modules/pg'),
          'junction',
        );
        // Mirrors `@redis/client`, which guards an import of its optional
        // `@node-rs/xxhash` peer.
        yield* writePackage(
          root,
          'optional-peer-consumer',
          {
            peerDependencies: {
              'absent-optional-peer': '*',
              'aliased-optional-peer': '*',
              'function-external-peer': '*',
            },
            peerDependenciesMeta: {
              'absent-optional-peer': { optional: true },
              'aliased-optional-peer': { optional: true },
              'function-external-peer': { optional: true },
            },
          },
          `const load = async (importPeer) => {
            try { return (await importPeer()).value; }
            catch (error) { return error.code; }
          };
          export const loadOptionalPeer = () => load(() => import('absent-optional-peer'));
          export const loadAliasedPeer = () => load(() => import('aliased-optional-peer'));
          export const loadFunctionExternalPeer = () =>
            import('function-external-peer').then(
              peer => typeof peer.inspect,
              error => error.code,
            );`,
        );
        yield* writeFile(
          root,
          'aliased-peer.js',
          "export const value = 'aliased';\n",
        );
        // A CommonJS dependency that reads its own location, as `pg`'s
        // connection-string parser and many CLI-shaped packages do.
        yield* writePackage(
          root,
          'cjs-dirname-consumer',
          { type: 'commonjs' },
          "module.exports = __dirname + '|' + __filename;\n",
        );
        yield* writeFile(
          root,
          'worker.ts',
          `import { env } from 'cloudflare:workers';
import { Console } from 'console';
import diagnosticsChannel from 'node:diagnostics_channel';
import { performance } from 'perf_hooks';
import querystring from 'node:querystring';
import cjsLocation from 'cjs-dirname-consumer';
import pg from 'pg';
import {
  loadAliasedPeer,
  loadFunctionExternalPeer,
  loadOptionalPeer,
} from 'optional-peer-consumer';

export default {
  async fetch() {
    const pool = new pg.Pool({
      connectionString: 'postgres://user:secret@127.0.0.1:9/database',
      connectionTimeoutMillis: 5000,
    });
    const query = await pool.query('select 1').then(
      () => 'connected',
      error => String(error?.message ?? error),
    );
    await pool.end();
    return Response.json({
      channel: typeof diagnosticsChannel.channel('probe').publish,
      client: typeof pg.Client,
      cjsLocation,
      console: typeof Console,
      now: typeof performance.now(),
      aliasedPeer: await loadAliasedPeer(),
      // Module-scope binding access, as a Hyperdrive or VPC client needs
      // outside the request handler's arguments.
      binding: env.PLATFORM_PROBE,
      functionExternalPeer: await loadFunctionExternalPeer(),
      optionalPeer: await loadOptionalPeer(),
      query,
      search: querystring.stringify({ worker: 'workerd' }),
    });
  },
};
`,
        );
        const environments = getCloudflareBuilderEnvironments({
          appContext: {
            apiDirectory: path.join(root, 'api'),
            appDirectory: root,
            deployTarget: { target: 'cloudflare', explicit: true },
          },
          environments: {
            [SERVICE_WORKER_ENVIRONMENT_NAME]: {
              output: { target: 'web-worker' },
              source: { entry: { worker: path.join(root, 'worker.ts') } },
            },
          },
          normalizedConfig: {},
        });
        const rsbuild = yield* Effect.promise(() =>
          createRsbuild({
            cwd: root,
            rsbuildConfig: {
              environments: Object.fromEntries(
                Object.entries(environments).map(([name, environment]) => [
                  name,
                  {
                    ...environment,
                    resolve: {
                      alias: {
                        'aliased-optional-peer': path.join(
                          root,
                          'aliased-peer.js',
                        ),
                      },
                    },
                    tools: {
                      ...environment.tools,
                      rspack: (config: { externals?: unknown }) => {
                        config.externals = [
                          config.externals,
                          (
                            { request }: { request?: string },
                            callback: (error?: null, result?: string) => void,
                          ) =>
                            callback(
                              null,
                              request === 'function-external-peer'
                                ? 'module-import node:util'
                                : undefined,
                            ),
                        ];
                      },
                    },
                    output: {
                      ...environment.output,
                      distPath: { root: 'dist', js: 'worker' },
                      filenameHash: false,
                      minify: false,
                    },
                  },
                ]),
              ),
              mode: 'production',
            },
          }),
        );
        yield* Effect.promise(() => rsbuild.build());

        const outputDirectory = path.join(root, 'dist/worker');
        const chunks = (yield* fileSystem.readDirectory(
          outputDirectory,
        )).filter(file => file.endsWith('.js'));
        const bundle = (yield* Effect.forEach(chunks, file =>
          fileSystem.readFileString(path.join(outputDirectory, file)),
        )).join('\n');
        expect(bundle).toContain('from "node:perf_hooks"');
        expect(bundle).toContain('"cloudflare:sockets"');
        expect(bundle).toContain('"cloudflare:workers"');
        expect(bundle).not.toContain('pg-cloudflare/dist/empty.js');
        // Rspack replaces `__dirname` / `__filename` at compile time, so the
        // worker needs no runtime globals for them.
        expect(bundle).not.toMatch(/\b__(?:dirname|filename)\b/u);
        yield* writeFile(
          outputDirectory,
          'main.mjs',
          "import handler from './worker.js';\nexport default handler;\n",
        );
        const worker = yield* createMiniflare({
          modules: ['main.mjs', ...chunks].map(file => ({
            path: path.join(outputDirectory, file),
            type: 'ESModule' as const,
          })),
          modulesRoot: outputDirectory,
          bindings: { PLATFORM_PROBE: 'bound' },
        });
        const response = yield* Effect.promise(() =>
          worker.dispatchFetch('http://worker/'),
        );
        expect(response.status).toBe(200);
        const result = yield* decodeStrings(
          yield* Effect.promise(() => response.json()),
        );
        expect(result).toMatchObject({
          channel: 'function',
          cjsLocation: '/|/index.js',
          client: 'function',
          console: 'function',
          now: 'number',
          aliasedPeer: 'aliased',
          binding: 'bound',
          functionExternalPeer: 'function',
          optionalPeer: 'MODULE_NOT_FOUND',
          search: 'worker=workerd',
        });
        // The query reaches workerd's `cloudflare:sockets` connect through
        // `pg-cloudflare`; only the network refusal remains.
        expect(result['query']).not.toMatch(
          /not a constructor|require is not defined|No such module/u,
        );
        expect(result['query']).not.toBe('connected');
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
    WORKER_TIMEOUT,
  );
});
