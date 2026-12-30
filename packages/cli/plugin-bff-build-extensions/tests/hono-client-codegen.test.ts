import { createRequire } from 'node:module';
import { type GenClientOptions, generateClient } from '@modern-js/bff-core';
import type { OperationContractEntry } from '@modern-js/server-runtime-extensions/bff-policy';
import { createOperationContractHash } from '@modern-js/server-runtime-extensions/bff-policy/node';
import { fs } from '@modern-js/utils';
import { Effect } from 'effect';
import { build } from 'esbuild';
import path from 'path';

const PWD = path.resolve(__dirname, './fixtures/hono-client-codegen/api');
const fixtureRequire = createRequire(import.meta.url);

async function executeGeneratedClient(
  code: string,
  options: { configure?: boolean; realRuntime?: boolean } = {},
) {
  const result = await build({
    bundle: true,
    format: 'cjs',
    platform: 'node',
    stdin: {
      contents: code,
      resolveDir: __dirname,
      sourcefile: 'generated-bff-client.mjs',
    },
    write: false,
    plugins: [
      {
        name: 'generated-client-runtime',
        setup(buildApi) {
          buildApi.onResolve({ filter: /.*/ }, args => {
            if (args.kind === 'entry-point') {
              return undefined;
            }
            if (
              args.path === '@modern-js/plugin-bff-extensions/producer-runtime'
            ) {
              return { path: fixtureRequire.resolve(args.path) };
            }
            if (
              options.realRuntime === true &&
              args.path === '@modern-js/runtime-extensions/request-policy'
            ) {
              return {
                path: fixtureRequire.resolve(args.path),
                external: true,
              };
            }
            return { namespace: 'request-runtime', path: args.path };
          });
          buildApi.onLoad(
            { filter: /.*/, namespace: 'request-runtime' },
            () => ({
              contents: [
                'export const createRequest = (...args) => ({ kind: "request", args });',
                'export const createUploader = options => ({ kind: "uploader", options });',
                ...(options.configure === false
                  ? []
                  : ['export const configure = options => options;']),
                'export const fetch = (...args) => ({ kind: "fetch", args });',
              ].join('\n'),
              loader: 'js',
            }),
          );
        },
      },
    ],
  });
  const output = result.outputFiles[0]?.text;
  if (output === undefined || output.length === 0) {
    throw new Error('generated BFF client bundle was empty');
  }
  const moduleRecord: { exports: Record<string, any> } = { exports: {} };
  const evaluate = new Function('module', 'exports', 'require', output);
  evaluate(moduleRecord, moduleRecord.exports, fixtureRequire);
  return moduleRecord.exports;
}

type FixtureClientOptions = Pick<
  GenClientOptions,
  | 'prefix'
  | 'resourcePath'
  | 'requestId'
  | 'domain'
  | 'fetcher'
  | 'requestCreator'
> & {
  target?: 'bundle' | 'server';
};

async function generateFixtureSource(options: FixtureClientOptions) {
  const source = await fs.readFile(options.resourcePath, 'utf-8');
  const result = await generateClient({
    appDir: path.resolve(__dirname, './fixtures/hono-client-codegen'),
    ...options,
    port: 3000,
    source,
    apiDir: PWD,
    lambdaDir: path.join(PWD, './lambda'),
    clientCodegenPlugin: require.resolve(
      '@modern-js/plugin-bff-build-extensions/hono-client-codegen',
    ),
  });
  if (!result.isOk) {
    throw new Error(String(result.value));
  }
  return result.value;
}

async function generateFixtureClient(options: FixtureClientOptions) {
  return executeGeneratedClient(await generateFixtureSource(options));
}

describe('fork Hono client code generation', () => {
  test('executes generated requests for dynamic route handlers', async () => {
    const resourcePath = path.resolve(
      __dirname,
      './fixtures/hono-client-codegen/api/lambda/[id]/origin/foo.ts',
    );
    const { get, post, operationManifest } = await generateFixtureClient({
      prefix: '/api',
      resourcePath,
    });

    expect(get.kind).toBe('request');
    // Upstream contract: createRequest takes exactly one options object.
    expect(get.args).toHaveLength(1);
    expect(get.args[0]).toEqual({
      path: '/api/:id/origin/foo',
      method: 'GET',
      port: 3000,
      httpMethodDecider: 'functionName',
      operationContext: expect.objectContaining({
        method: 'GET',
        operationId: 'get',
        routePath: '/api/:id/origin/foo',
        operationVersion: 1,
      }),
    });
    expect(get.args[0].operationContext.schemaHash).toBe(
      createOperationContractHash(
        { name: 'get', httpMethod: 'GET', routePath: '/api/:id/origin/foo' },
        'default',
      ),
    );
    expect(post.args[0].method).toBe('POST');
    expect(operationManifest.operations).toHaveLength(2);
  });

  test('emits the configured bff domain for data requests', async () => {
    const resourcePath = path.resolve(
      __dirname,
      './fixtures/hono-client-codegen/api/lambda/[id]/origin/foo.ts',
    );
    const { get } = await generateFixtureClient({
      prefix: '/api',
      resourcePath,
      target: 'bundle',
      requestId: 'producer-app',
      domain: 'https://bff.example.com',
    });

    expect(get.args).toHaveLength(1);
    expect(get.args[0]).toMatchObject({
      path: '/api/:id/origin/foo',
      method: 'GET',
      port: 3000,
      httpMethodDecider: 'functionName',
      domain: 'https://bff.example.com',
      requestId: 'producer-app',
    });
  });

  test('emits the raw port expression for the server target', async () => {
    const resourcePath = path.resolve(
      __dirname,
      './fixtures/hono-client-codegen/api/lambda/[id]/origin/foo.ts',
    );
    const source = await generateFixtureSource({
      prefix: '/api',
      resourcePath,
      target: 'server',
      domain: 'https://bff.example.com',
    });

    using _env = rstest.stubEnv('PORT', '4567');
    const { get } = await executeGeneratedClient(source);
    expect(get.args[0].port).toBe('4567');
    expect(get.args[0].domain).toBe('https://bff.example.com');

    using _fallbackEnv = rstest.stubEnv('PORT', undefined);
    const { get: fallbackGet } = await executeGeneratedClient(source);
    expect(fallbackGet.args[0].port).toBe(3000);
  });

  test('executes generated default, method-named, and custom handlers', async () => {
    const resourcePath = path.resolve(
      __dirname,
      './fixtures/hono-client-codegen/api/lambda/normal/origin/index.ts',
    );
    const {
      default: defaultRequest,
      DELETE,
      putRepo,
      operationManifest,
    } = await generateFixtureClient({ prefix: '/', resourcePath });

    expect(defaultRequest.kind).toBe('request');
    expect(defaultRequest.args[0]).toMatchObject({
      path: '/normal/origin',
      method: 'GET',
    });
    expect(DELETE.args[0]).toMatchObject({
      path: '/normal/origin',
      method: 'DELETE',
    });
    expect(putRepo.args[0]).toMatchObject({
      path: '/put-repo',
      method: 'PUT',
    });
    expect(
      operationManifest.operations.map(
        (entry: OperationContractEntry) => entry.name,
      ),
    ).toEqual(['DELETE', 'default', 'putRepo']);
  });

  test('executes cross-project client manifests and secure bootstrap', async () => {
    const resourcePath = path.resolve(
      __dirname,
      './fixtures/hono-client-codegen/api/lambda/normal/origin/index.ts',
    );
    const {
      operationVersion,
      operationSchemaHash,
      operationManifest,
      initProducerClient,
    } = await generateFixtureClient({
      prefix: '/',
      resourcePath,
      target: 'bundle',
      requestId: 'producer-app',
    });

    expect(operationVersion).toBe(1);
    expect(operationSchemaHash).toHaveLength(64);
    expect(operationManifest).toMatchObject({
      operationVersion: 1,
      schemaHash: operationSchemaHash,
      operations: expect.arrayContaining([
        expect.objectContaining({
          httpMethod: 'GET',
          name: 'default',
          routePath: '/normal/origin',
        }),
      ]),
    });
    expect(initProducerClient()).toEqual({
      requestId: 'producer-app',
      requireEnvelope: true,
      identityBinding: {
        enabled: true,
        strict: true,
      },
      operationContract: {
        enabled: true,
        strict: true,
        requireSchemaHash: true,
        requireOperationVersion: true,
      },
    });
  });

  describe('upload operators', () => {
    test('executes producer upload clients with operation context', async () => {
      const { upload } = await generateFixtureClient({
        prefix: '/api',
        resourcePath: path.resolve(PWD, 'lambda/upload.ts'),
        target: 'bundle',
        requestId: 'producer-app',
      });

      expect(upload).toMatchObject({
        kind: 'uploader',
        options: {
          path: '/api/upload',
          requestId: 'producer-app',
          operationContext: {
            operationId: 'upload',
            routePath: '/api/upload',
            method: 'POST',
            operationVersion: 1,
          },
        },
      });
    });
  });
});

describe('canonical Hono policy generation', () => {
  const resourcePath = path.resolve(PWD, 'lambda/normal/origin/index.ts');

  test('retains explicit custom creators and their missing-configure diagnostic', () =>
    Effect.gen(function* () {
      const source = yield* Effect.promise(() =>
        generateFixtureSource({
          prefix: '/',
          resourcePath,
          requestId: 'producer-app',
          requestCreator: 'custom-runtime',
        }),
      );
      expect(source).toContain('from "custom-runtime"');
      expect(source).not.toContain(
        'from "@modern-js/runtime-extensions/request-policy"',
      );
      const warning = rstest
        .spyOn(console, 'warn')
        .mockImplementation(() => {});
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          warning.mockRestore();
        }),
      );

      const { initProducerClient } = yield* Effect.promise(() =>
        executeGeneratedClient(source, {
          configure: false,
        }),
      );
      expect(initProducerClient()).toBeUndefined();
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('does not expose configure()'),
      );
    }).pipe(Effect.scoped, Effect.runPromise));

  test('bootstrap configures the actual same policy client that generated requests use', async () => {
    const producerId = `hono-codegen-shared-runtime-${Date.now()}`;
    const source = await generateFixtureSource({
      prefix: '/api',
      resourcePath: path.join(PWD, 'lambda/[id]/origin/foo.ts'),
      requestId: producerId,
    });
    const { get, initProducerClient } = await executeGeneratedClient(source, {
      realRuntime: true,
    });
    expect(() => get('item')).toThrow();
    const request = rstest.fn(
      async (url: string, options: { headers: Record<string, string> }) => ({
        url,
        options,
      }),
    );
    initProducerClient({
      setDomain: () => 'https://producer.example',
      request,
    });
    await get('item');
    expect(request).toHaveBeenCalledTimes(1);
    const headers = request.mock.calls[0]?.[1].headers;
    expect(headers).toMatchObject({
      'x-modernjs-bff-envelope': expect.any(String),
      'x-operation-id': expect.any(String),
      'x-modernjs-bff-operation-context': expect.any(String),
    });
  });
});
