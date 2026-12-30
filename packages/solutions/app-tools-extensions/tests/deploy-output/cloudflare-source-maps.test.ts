import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import { verifyCloudflareOutput } from '@modern-js/app-tools-extensions/cloudflare-output-verifier';
import {
  emitFrameworkMicroVerticalReleaseEnvelope,
  MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  verifyBuildOutputReleaseEnvelope,
  verifyCloudflareReleaseEnvelopeStaging,
} from '@modern-js/app-tools-extensions/release-envelope/framework-output';
import { createUltramodernBuildArtifact } from '@modern-js/backend-federation-contracts';
import { Cause, Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { uiBuildArtifactOptions } from '../renderer-release-fixture';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEnvelope = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      artifacts: Schema.Array(Schema.Struct({ logicalPath: Schema.String })),
    }),
  ),
);
const client = 'static/js/(lang)/index.1234abcd.js';
const stylesheet = 'static/css/index.1234abcd.css';
const sourceMap = '{"version":3,"sources":["src/private.ts"],"mappings":""}';
const withCompressedCopies = (file: string) => [
  file,
  `${file}.gz`,
  `${file}.br`,
];
const hiddenSourceMaps = [
  ...withCompressedCopies(`${client}.map`),
  'remoteEntry.js.map',
  'static/js/chunk.mjs.map',
];
const publicMapsIn = (files: string[]) =>
  files.filter(file => /\.map(?:\.|$)/u.test(file));

const listFiles = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* fileSystem.readDirectory(root, { recursive: true });
    const files = yield* Effect.filter(entries, entry =>
      Effect.map(
        fileSystem.stat(path.join(root, entry)),
        info => info.type === 'File',
      ),
    );
    return files.map(file => file.replaceAll('\\', '/')).sort();
  });

const createShellBuild = (distFiles: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'cloudflare-source-maps-',
    });
    const distDirectory = path.join(appDirectory, 'dist');
    const put = (file: string, content: string) =>
      Effect.gen(function* () {
        yield* fileSystem.makeDirectory(
          path.dirname(path.join(appDirectory, file)),
          {
            recursive: true,
          },
        );
        yield* fileSystem.writeFileString(
          path.join(appDirectory, file),
          content,
        );
      });
    const buildMarker = '0123456789abcdef';
    const buildArtifact = yield* encodeJson(
      createUltramodernBuildArtifact(
        {
          appId: 'shell',
          buildMarker,
          deployProfile: 'cloudflare-ssr-mf-effect-v1',
          kind: 'microvertical-delivery-unit',
          packageName: '@test/shell',
          schemaVersion: 1,
          sourceRevision: 'a'.repeat(40),
          unitId: 'test/shell',
          version: '1.0.0',
        },
        uiBuildArtifactOptions(buildMarker, 'shell'),
      ),
    );
    yield* put('shared/ultramodern-build.json', buildArtifact);
    const files: Record<string, string> = {
      'ultramodern-build.json': buildArtifact,
      'mf-manifest.json': yield* encodeJson({
        name: 'shell',
        metaData: {
          publicPath: '/',
          remoteEntry: { name: '', path: '', type: 'global' },
        },
        exposes: [],
        remotes: [],
      }),
      'routes-manifest.json': yield* encodeJson({
        routeAssets: { main: { assets: [client] } },
      }),
      'route.json': yield* encodeJson({
        routes: [
          {
            urlPath: '/',
            entryName: 'main',
            entryPath: 'html/main/index.html',
            isSSR: true,
            worker: 'worker/main.js',
          },
        ],
      }),
      'html/main/index.html': '<!doctype html>',
      // The SSR bundle keeps its reference, but it is not a public file.
      'worker/main.js':
        'exports.requestHandler = () => new Response("ok");\n//# sourceMappingURL=main.js.map',
      'worker/main.js.map': sourceMap,
      [client]: 'app();',
      [stylesheet]: 'body{}',
      ...Object.fromEntries(hiddenSourceMaps.map(file => [file, sourceMap])),
      ...distFiles,
    };
    for (const [file, content] of Object.entries(files)) {
      yield* put(path.join('dist', file), content);
    }
    yield* Effect.promise(() =>
      emitFrameworkMicroVerticalReleaseEnvelope({
        apiOnly: false,
        appDirectory,
        distDirectory,
        role: 'shell',
        target: 'cloudflare',
      }),
    );
    return { appDirectory, distDirectory, put };
  });

const deployCloudflare = (
  {
    appDirectory,
    distDirectory,
  }: Effect.Success<ReturnType<typeof createShellBuild>>,
  worker: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const outputDirectory = path.join(
      appDirectory,
      '.output',
      '.cloudflare-test',
    );
    const preset = createCloudflarePreset({
      appContext: {
        apiOnly: false,
        deployOutput: {
          target: 'cloudflare',
          stagingDirectory: outputDirectory,
        },
        appDirectory,
        distDirectory,
        serverPlugins: [],
      },
      modernConfig: {
        deploy: { releaseEnvelopeRole: 'shell', worker },
      } as any,
      api: { isPluginExists: () => true },
    });
    for (const step of [preset.prepare, preset.writeOutput, preset.genEntry]) {
      if (step !== undefined) yield* Effect.promise(() => step());
    }
    return {
      outputDirectory,
      publicFiles: yield* listFiles(path.join(outputDirectory, 'public')),
    };
  });

describe('Cloudflare source maps', () => {
  it('keeps hidden source maps private and both release envelopes valid', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const build = yield* createShellBuild();
      const { outputDirectory, publicFiles } = yield* deployCloudflare(build);

      expect(publicMapsIn(publicFiles)).toEqual([]);
      expect(publicFiles).toEqual(expect.arrayContaining([client, stylesheet]));

      // The private copy is the build output, still bound by its envelope.
      expect(yield* listFiles(build.distDirectory)).toEqual(
        expect.arrayContaining(hiddenSourceMaps),
      );
      yield* Effect.promise(() =>
        verifyBuildOutputReleaseEnvelope(build.distDirectory, 'cloudflare'),
      );

      yield* Effect.promise(() =>
        verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
      );
      const envelope = yield* decodeEnvelope(
        yield* fileSystem.readFileString(
          path.join(outputDirectory, MICROVERTICAL_RELEASE_ENVELOPE_PATH),
        ),
      );
      expect(
        publicMapsIn(envelope.artifacts.map(artifact => artifact.logicalPath)),
      ).toEqual([]);
      yield* Effect.promise(() =>
        expect(
          verifyCloudflareOutput({ outputDirectory, importWorker: false }),
        ).resolves.toEqual({ ok: true, issues: [] }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('refuses to re-sign modified build bytes during a fresh Cloudflare deploy', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const build = yield* createShellBuild();
      const envelope = path.join(
        build.distDirectory,
        MICROVERTICAL_RELEASE_ENVELOPE_PATH,
      );
      const original = yield* fileSystem.readFileString(envelope);
      yield* build.put(`dist/${client}`, 'substitute();');
      const failure = yield* deployCloudflare(build).pipe(
        Effect.sandbox,
        Effect.flip,
      );
      expect(String(Cause.squash(failure))).toMatch(
        /digest|byteLength|sha256/u,
      );
      expect(yield* fileSystem.readFileString(envelope)).toBe(original);
      expect(
        yield* fileSystem.exists(
          path.join(
            build.appDirectory,
            '.output',
            '.cloudflare-test',
            'public',
          ),
        ),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('publishes the source maps an app references from its public assets', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cdnClient = 'static/js/cdn.js';
      const relocatedMap = 'maps/static/js/relocated.js.map';
      const build = yield* createShellBuild({
        [client]: `app();\n//# sourceMappingURL=${path.basename(client)}.map`,
        [stylesheet]: `body{}\n/*# sourceMappingURL=${path.basename(stylesheet)}.map*/`,
        [`${stylesheet}.map`]: sourceMap,
        [cdnClient]: `cdn();\n//# sourceMappingURL=https://cdn.example.test/app/${cdnClient}.map`,
        [`${cdnClient}.map`]: sourceMap,
        'static/js/relocated.js': `app();\n//# sourceMappingURL=../../${relocatedMap}`,
        [relocatedMap]: sourceMap,
      });
      const { outputDirectory, publicFiles } = yield* deployCloudflare(build);

      expect(publicMapsIn(publicFiles)).toEqual(
        [
          ...withCompressedCopies(`${client}.map`),
          `${stylesheet}.map`,
          `${cdnClient}.map`,
          relocatedMap,
        ].sort(),
      );
      yield* Effect.promise(() =>
        verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('keeps app-owned files, including maps the app stages itself', () =>
    Effect.gen(function* () {
      const build = yield* createShellBuild({
        'upload/world.map': 'level data',
        'upload/sitemap.json': '{}',
        'public/vendor/widget.js.map': sourceMap,
      });
      yield* build.put('staging/deck.js.map', sourceMap);
      const { outputDirectory, publicFiles } = yield* deployCloudflare(build, {
        publicAssets: [{ from: 'staging', to: 'decks' }],
      });

      expect(publicFiles).toContain('upload/sitemap.json');
      expect(publicMapsIn(publicFiles)).toEqual([
        'decks/deck.js.map',
        'upload/world.map',
        'vendor/widget.js.map',
      ]);
      yield* Effect.promise(() =>
        verifyCloudflareReleaseEnvelopeStaging(outputDirectory),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
