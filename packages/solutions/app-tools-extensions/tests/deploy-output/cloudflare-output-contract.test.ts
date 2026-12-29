import { pathToFileURL } from 'node:url';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import { verifyCloudflareOutput } from '@modern-js/app-tools-extensions/cloudflare-output-verifier';
import { Clock, Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const writeFile = (root: string, filename: string, content: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(root, filename);
    yield* fileSystem.makeDirectory(path.dirname(filePath), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(filePath, content);
  });

const writeJson = (root: string, filename: string, value: unknown) =>
  Effect.flatMap(encodeJson(value), source =>
    writeFile(root, filename, source),
  );

const createCloudflareDeployOutput = () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'modern-cloudflare-output-contract-',
    });
    const distDirectory = path.join(appDirectory, 'dist');

    yield* writeFile(
      distDirectory,
      'html/main/index.html',
      '<!doctype html><html><head></head><body>main</body></html>',
    );
    yield* writeFile(
      distDirectory,
      'html/plain/index.html',
      '<!doctype html><html><head></head><body>plain</body></html>',
    );
    yield* writeFile(
      distDirectory,
      'static/app.js',
      'globalThis.appLoaded = true;\n',
    );
    yield* writeFile(
      distDirectory,
      'static/app.css',
      'body { color: #123456; }\n',
    );
    yield* writeFile(
      distDirectory,
      'worker/main.js',
      `exports.requestHandler = function requestHandler() { return new Response('fixture worker'); };\n`,
    );
    yield* writeJson(distDirectory, 'routes-manifest.json', {
      routeAssets: {
        main: {
          assets: ['static/app.js', 'static/app.css'],
          referenceCssAssets: ['static/app.css'],
        },
      },
    });
    yield* writeJson(distDirectory, 'loadable-stats.json', {
      name: 'cloudflare-output-contract',
    });
    yield* writeJson(distDirectory, 'route.json', {
      routes: [
        {
          urlPath: '/',
          entryName: 'main',
          entryPath: 'html/main/index.html',
          isSSR: true,
          worker: 'worker/main.js',
          bundle: 'bundles/main.js',
        },
        {
          urlPath: '/plain',
          entryName: 'plain',
          entryPath: 'html/plain/index.html',
          isSSR: false,
        },
      ],
    });
    yield* writeFile(
      distDirectory,
      '_headers',
      `/*\n  X-Frame-Options: DENY\n\n/static/*\n  Cache-Control: public, max-age=31536000, immutable\n`,
    );
    yield* writeJson(distDirectory, '_routes.json', {
      version: 1,
      include: ['/*'],
      exclude: ['/static/*'],
    });

    const outputDirectory = path.join(
      appDirectory,
      '.output',
      '.cloudflare-test',
    );
    const preset = createCloudflarePreset({
      appContext: {
        deployOutput: {
          target: 'cloudflare',
          stagingDirectory: outputDirectory,
        },
        appDirectory,
        distDirectory,
        serverPlugins: [],
      } as any,
      modernConfig: {
        deploy: {
          worker: {
            compatibilityDate: '2026-06-02',
            name: 'modern-cloudflare-output-contract',
            wrangler: {
              observability: { enabled: true },
              vars: { FEATURE_FLAG: 'contract' },
            },
          },
        },
      } as any,
      api: { isPluginExists: () => false } as any,
    });

    for (const step of [preset.prepare, preset.writeOutput, preset.genEntry]) {
      if (step !== undefined) yield* Effect.promise(() => step());
    }
    return outputDirectory;
  });

describe('cloudflare deploy output contract', () => {
  it('emits a verifiable package whose worker and assets execute', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const context = yield* Effect.context();
      const outputDirectory = yield* createCloudflareDeployOutput();
      yield* Effect.promise(() =>
        expect(verifyCloudflareOutput({ outputDirectory })).resolves.toEqual({
          ok: true,
          issues: [],
        }),
      );

      const cacheKey = yield* Clock.currentTimeMillis;
      const worker = (yield* Effect.promise(
        () =>
          import(
            `${pathToFileURL(path.join(outputDirectory, 'server/index.mjs')).href}?t=${cacheKey}`
          ),
      )).default;
      const assets = {
        fetch: (request: Request) =>
          fileSystem
            .readFile(
              path.join(
                outputDirectory,
                'public',
                new URL(request.url).pathname,
              ),
            )
            .pipe(
              Effect.map(bytes => new Response(new Uint8Array(bytes))),
              Effect.orElseSucceed(
                () => new Response('missing', { status: 404 }),
              ),
              Effect.runPromiseWith(context),
            ),
      };

      const ssrResponse = yield* Effect.promise(() =>
        worker.fetch(new Request('https://example.com/'), { ASSETS: assets }),
      );
      if (!(ssrResponse instanceof Response))
        throw new Error('Expected a Worker response');
      expect(ssrResponse.status).toBe(200);
      yield* Effect.promise(() =>
        expect(ssrResponse.text()).resolves.toBe('fixture worker'),
      );

      const staticResponse = yield* Effect.promise(() =>
        worker.fetch(new Request('https://example.com/static/app.js'), {
          ASSETS: assets,
        }),
      );
      if (!(staticResponse instanceof Response))
        throw new Error('Expected a Worker response');
      expect(staticResponse.status).toBe(200);
      expect(yield* Effect.promise(() => staticResponse.text())).toBe(
        'globalThis.appLoaded = true;\n',
      );

      const wrangler = yield* decodeJson(
        yield* fileSystem.readFileString(
          path.join(outputDirectory, 'wrangler.json'),
        ),
      );
      expect(wrangler).toMatchObject({
        main: 'server/index.mjs',
        observability: { enabled: true },
        vars: { FEATURE_FLAG: 'contract' },
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
