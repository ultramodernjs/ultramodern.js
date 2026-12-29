import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import { verifyCloudflareOutput } from '@modern-js/app-tools-extensions/cloudflare-output-verifier';
import {
  emitFrameworkMicroVerticalReleaseEnvelope,
  MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  verifyBuildOutputReleaseEnvelope,
  verifyCloudflareReleaseEnvelopeStaging,
} from '@modern-js/app-tools-extensions/release-envelope/framework-output';
import { createUltramodernBuildArtifact } from '@modern-js/backend-federation-contracts';
import { Effect } from 'effect';
import { uiBuildArtifactOptions } from '../renderer-release-fixture';

const roots: string[] = [];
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

const listFiles = async (root: string) =>
  (await fs.readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry =>
      path
        .relative(root, path.join(entry.parentPath, entry.name))
        .replaceAll('\\', '/'),
    )
    .sort();

const createShellBuild = async (distFiles: Record<string, string> = {}) => {
  const appDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'cloudflare-source-maps-'),
  );
  roots.push(appDirectory);
  const distDirectory = path.join(appDirectory, 'dist');
  const put = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(appDirectory, file)), {
      recursive: true,
    });
    await fs.writeFile(path.join(appDirectory, file), content);
  };
  const buildMarker = '0123456789abcdef';
  const buildArtifact = JSON.stringify(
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
  await put('shared/ultramodern-build.json', buildArtifact);
  const files: Record<string, string> = {
    'ultramodern-build.json': buildArtifact,
    'mf-manifest.json': JSON.stringify({
      name: 'shell',
      metaData: {
        publicPath: '/',
        remoteEntry: { name: '', path: '', type: 'global' },
      },
      exposes: [],
      remotes: [],
    }),
    'routes-manifest.json': JSON.stringify({
      routeAssets: { main: { assets: [client] } },
    }),
    'route.json': JSON.stringify({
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
    await put(path.join('dist', file), content);
  }
  await emitFrameworkMicroVerticalReleaseEnvelope({
    apiOnly: false,
    appDirectory,
    distDirectory,
    role: 'shell',
    target: 'cloudflare',
  });
  return { appDirectory, distDirectory, put };
};

const deployCloudflare = async (
  { appDirectory, distDirectory }: Awaited<ReturnType<typeof createShellBuild>>,
  worker: Record<string, unknown> = {},
) => {
  const outputDirectory = path.join(
    appDirectory,
    '.output',
    '.cloudflare-test',
  );
  const preset = createCloudflarePreset({
    appContext: {
      apiOnly: false,
      deployOutput: { target: 'cloudflare', stagingDirectory: outputDirectory },
      appDirectory,
      distDirectory,
      serverPlugins: [],
    },
    modernConfig: {
      deploy: { releaseEnvelopeRole: 'shell', worker },
    } as any,
    api: { isPluginExists: () => true },
  });
  await preset.prepare?.();
  await preset.writeOutput?.();
  await preset.genEntry?.();
  return {
    outputDirectory,
    publicFiles: await listFiles(path.join(outputDirectory, 'public')),
  };
};

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(root => fs.rm(root, { force: true, recursive: true })),
  );
});

describe('Cloudflare source maps', () => {
  it('keeps hidden source maps private and both release envelopes valid', async () => {
    const build = await createShellBuild();
    const { outputDirectory, publicFiles } = await deployCloudflare(build);

    expect(publicMapsIn(publicFiles)).toEqual([]);
    expect(publicFiles).toEqual(expect.arrayContaining([client, stylesheet]));

    // The private copy is the build output, still bound by its envelope.
    expect(await listFiles(build.distDirectory)).toEqual(
      expect.arrayContaining(hiddenSourceMaps),
    );
    await verifyBuildOutputReleaseEnvelope(build.distDirectory, 'cloudflare');

    await verifyCloudflareReleaseEnvelopeStaging(outputDirectory);
    const envelope = JSON.parse(
      await fs.readFile(
        path.join(outputDirectory, MICROVERTICAL_RELEASE_ENVELOPE_PATH),
        'utf8',
      ),
    );
    expect(
      publicMapsIn(
        envelope.artifacts.map(
          (artifact: { logicalPath: string }) => artifact.logicalPath,
        ),
      ),
    ).toEqual([]);
    await expect(
      verifyCloudflareOutput({ outputDirectory, importWorker: false }),
    ).resolves.toEqual({ ok: true, issues: [] });
  });

  it('refuses to re-sign modified build bytes during a fresh Cloudflare deploy', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const build = yield* Effect.promise(() => createShellBuild());
        const envelope = path.join(
          build.distDirectory,
          MICROVERTICAL_RELEASE_ENVELOPE_PATH,
        );
        const original = yield* Effect.promise(() =>
          fs.readFile(envelope, 'utf8'),
        );
        yield* Effect.promise(() =>
          build.put(`dist/${client}`, 'substitute();'),
        );
        yield* Effect.promise(() =>
          expect(deployCloudflare(build)).rejects.toThrow(
            /digest|byteLength|sha256/u,
          ),
        );
        expect(yield* Effect.promise(() => fs.readFile(envelope, 'utf8'))).toBe(
          original,
        );
        yield* Effect.promise(() =>
          expect(
            fs.access(
              path.join(
                build.appDirectory,
                '.output',
                '.cloudflare-test',
                'public',
              ),
            ),
          ).rejects.toThrow(/ENOENT/u),
        );
      }),
    ));

  it('publishes the source maps an app references from its public assets', async () => {
    const cdnClient = 'static/js/cdn.js';
    const relocatedMap = 'maps/static/js/relocated.js.map';
    const build = await createShellBuild({
      [client]: `app();\n//# sourceMappingURL=${path.basename(client)}.map`,
      [stylesheet]: `body{}\n/*# sourceMappingURL=${path.basename(stylesheet)}.map*/`,
      [`${stylesheet}.map`]: sourceMap,
      [cdnClient]: `cdn();\n//# sourceMappingURL=https://cdn.example.test/app/${cdnClient}.map`,
      [`${cdnClient}.map`]: sourceMap,
      'static/js/relocated.js': `app();\n//# sourceMappingURL=../../${relocatedMap}`,
      [relocatedMap]: sourceMap,
    });
    const { outputDirectory, publicFiles } = await deployCloudflare(build);

    expect(publicMapsIn(publicFiles)).toEqual(
      [
        ...withCompressedCopies(`${client}.map`),
        `${stylesheet}.map`,
        `${cdnClient}.map`,
        relocatedMap,
      ].sort(),
    );
    await verifyCloudflareReleaseEnvelopeStaging(outputDirectory);
  });

  it('keeps app-owned files, including maps the app stages itself', async () => {
    const build = await createShellBuild({
      'upload/world.map': 'level data',
      'upload/sitemap.json': '{}',
      'public/vendor/widget.js.map': sourceMap,
    });
    await build.put('staging/deck.js.map', sourceMap);
    const { outputDirectory, publicFiles } = await deployCloudflare(build, {
      publicAssets: [{ from: 'staging', to: 'decks' }],
    });

    expect(publicFiles).toContain('upload/sitemap.json');
    expect(publicMapsIn(publicFiles)).toEqual([
      'decks/deck.js.map',
      'upload/world.map',
      'vendor/widget.js.map',
    ]);
    await verifyCloudflareReleaseEnvelopeStaging(outputDirectory);
  });
});
