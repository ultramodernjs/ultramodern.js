import fs from 'node:fs';
import { createRequire } from 'node:module';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { createOperationContractHash } from '@modern-js/server-runtime-extensions/bff-policy/node';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Path from 'effect/Path';
import * as Schema from 'effect/Schema';
import { resolveEffectOperationContracts } from '../src/effect-source-loader';

const fixtureRequire = createRequire(import.meta.url);

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

const createFixtureApp = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appDir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: 'modern-bff-effect-client-',
  });
  const apiDir = path.join(appDir, 'api');
  const resourcePath = path.join(apiDir, 'index.js');
  yield* fileSystem.makeDirectory(apiDir, { recursive: true });
  const packageLinks = path.join(appDir, 'node_modules/@modern-js');
  yield* fileSystem.makeDirectory(packageLinks, { recursive: true });
  yield* Effect.promise(() =>
    fs.promises.symlink(
      path.dirname(
        fixtureRequire.resolve('@modern-js/bff-effect/package.json'),
      ),
      path.join(packageLinks, 'bff-effect'),
      'dir',
    ),
  );
  const appRequire = createRequire(resourcePath);
  expect(appRequire.resolve('@modern-js/bff-effect/effect-client')).toBe(
    fixtureRequire.resolve('@modern-js/bff-effect/effect-client'),
  );
  yield* fileSystem.writeFileString(
    path.join(appDir, 'package.json'),
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      name: 'test-effect-app',
      version: '2.1.0',
    }),
  );
  yield* fileSystem.writeFileString(
    resourcePath,
    `const { HttpApi, HttpApiEndpoint, HttpApiGroup, Layer, Schema } = require('@modern-js/bff-effect/effect-client');
const api = HttpApi.make('CodegenTestApi').add(
  HttpApiGroup.make('greetings').add(
    HttpApiEndpoint.get('ping', '/ping', { success: Schema.Boolean }),
  ),
);
module.exports = { api, layer: Layer.empty };`,
  );
  return { appDir, resourcePath };
});

describe('Effect server operation contracts', () => {
  test('derives policy identity from the shared HttpApi without generating a client', () =>
    Effect.gen(function* () {
      const { appDir, resourcePath } = yield* createFixtureApp;
      const contracts = yield* Effect.promise(() =>
        resolveEffectOperationContracts({
          appDir,
          resourcePath,
          prefix: '/api',
          requestId: 'catalog-service',
        }),
      );
      const expectedHash = createOperationContractHash(
        { name: 'ping', httpMethod: 'GET', routePath: '/api/ping' },
        'catalog-service',
      );
      expect(contracts?.['GET:/api/ping']).toMatchObject({
        method: 'GET',
        operationVersion: 2,
        requestId: 'catalog-service',
        routePath: '/api/ping',
        schemaHash: expectedHash,
      });
      const defaults = yield* Effect.promise(() =>
        resolveEffectOperationContracts({
          appDir,
          resourcePath,
          prefix: '/api',
        }),
      );
      expect(defaults?.['GET:/api/ping']).toMatchObject({
        requestId: 'test-effect-app',
        operationVersion: 2,
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('applies source.globalVars while it loads the HttpApi contract', () =>
    Effect.gen(function* () {
      const { appDir, resourcePath } = yield* createFixtureApp;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        resourcePath,
        `const { HttpApi, HttpApiEndpoint, HttpApiGroup, Layer, Schema } = require('@modern-js/bff-effect/effect-client');
const api = HttpApi.make('GlobalVarsApi').add(
  HttpApiGroup.make('build').add(
    HttpApiEndpoint.get('marker', BFF_MARKER_PATH, { success: Schema.String }),
  ),
);
module.exports = { api, layer: Layer.empty };`,
      );
      const contracts = yield* Effect.promise(() =>
        resolveEffectOperationContracts({
          appDir,
          resourcePath,
          prefix: '/api',
          globalVars: { BFF_MARKER_PATH: '/build-marker' },
        }),
      );
      expect(contracts?.['GET:/api/build-marker']).toMatchObject({
        method: 'GET',
        routePath: '/api/build-marker',
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
