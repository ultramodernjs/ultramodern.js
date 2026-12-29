import os from 'node:os';
import { fs, logger, upath } from '@modern-js/utils';
import { Effect } from 'effect';
import { createCloudflarePreset } from '../../src/cloudflare';
import type { CloudflareWorkerDeployConfig } from '../../src/config';
import {
  type DeployOutputContext,
  resolveDeployOutputDirectory,
  withDeployOutput,
} from '../../src/deploy-output/target';
import { verifyCloudflareReleaseEnvelopeStaging } from '../../src/release-envelope/framework-output';
import {
  releaseFixture,
  story,
  write,
} from '../release-static-delivery-fixture';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-static-preset-'));
});
afterEach(() => {
  rstest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function site(mode: 'worker' | 'assets-only') {
  const fixture = releaseFixture(root, mode, { producer: true });
  const { distDirectory } = fixture;
  const appDirectory = path.dirname(distDirectory);
  const context = {
    appDirectory,
    distDirectory,
    serverPlugins: [{ name: '@module-federation/modern-js-v3/server' }],
    apiOnly: false,
    deployTarget: { target: 'cloudflare' as const, explicit: true },
    metaName: 'modern-js',
  };
  const outputDirectory = resolveDeployOutputDirectory(
    appDirectory,
    'cloudflare',
  );
  const deploy = (
    worker: CloudflareWorkerDeployConfig,
    beforeVerify?: (directory: string) => void,
  ) => {
    let staging: DeployOutputContext = {};
    return withDeployOutput(
      {
        getAppContext: () => context,
        updateAppContext: update => {
          staging = update;
        },
      },
      () => {
        const preset = createCloudflarePreset({
          api: {
            isPluginExists: name =>
              name === '@modern-js/ultramodern-release-envelope',
          },
          appContext: { ...context, ...staging },
          modernConfig: { deploy: { worker } },
        });
        return Promise.resolve(preset.writeOutput!()).then(() => {
          beforeVerify?.(staging.deployOutput!.stagingDirectory);
          return preset.genEntry!();
        });
      },
    );
  };
  return {
    ...fixture,
    deploy,
    outputDirectory,
    read: (file: string) =>
      fs.promises.readFile(path.join(outputDirectory, file), 'utf8'),
  };
}

it('seals only assets, headers and private inputs for a generated static producer', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const f = site('assets-only');
      f.put('public/robots.txt', 'User-agent: *\nDisallow: /\n');
      yield* Effect.promise(() => f.emit());
      yield* Effect.promise(() => f.deploy({ mode: 'assets-only' }));
      const config = fs.readJSONSync(
        path.join(f.outputDirectory, 'wrangler.json'),
      );
      expect(config).not.toHaveProperty('main');
      expect(config.assets).toEqual({
        directory: './public',
        html_handling: 'auto-trailing-slash',
        not_found_handling: 'none',
      });
      expect(
        yield* Effect.promise(() => f.read('public/en/blog/hello/index.html')),
      ).toContain('<h1>/en/blog/hello</h1>');
      const headers = yield* Effect.promise(() => f.read('public/_headers'));
      expect(headers).toMatch(/Content-Security-Policy-Report-Only:/iu);
      expect(headers).toContain(
        '/remoteEntry.js\n  Access-Control-Allow-Origin: *',
      );
      expect(
        yield* Effect.promise(() => f.read('public/robots.txt')),
      ).toContain('Disallow: /');
      expect(
        yield* Effect.promise(() => f.read('public/remoteEntry.js')),
      ).toContain('register()');
      for (const file of [
        'server/index.mjs',
        'server/modern-worker-manifest.json',
        'worker',
        'package.json',
        'public/route.json',
        'public/routes-manifest.json',
      ]) {
        yield* Effect.promise(() =>
          expect(f.read(file)).rejects.toMatchObject({ code: 'ENOENT' }),
        );
      }
      const envelope = yield* Effect.promise(() =>
        verifyCloudflareReleaseEnvelopeStaging(
          f.outputDirectory,
          'assets-only',
        ),
      );
      expect(envelope?.surfaces).toMatchObject({
        ssr: [],
        staticDocuments: { mode: 'assets-only', producer: true },
      });
      expect(
        envelope?.artifacts.map(artifact => artifact.logicalPath),
      ).toContain('public/_headers');
      yield* Effect.promise(() =>
        expect(
          verifyCloudflareReleaseEnvelopeStaging(f.outputDirectory, 'worker'),
        ).rejects.toThrow(),
      );
    }),
  ));

it('refuses late header substitution and missing 404 assets before replacing a published site', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const f = site('assets-only');
      yield* Effect.promise(() => f.emit());
      yield* Effect.promise(() => f.deploy({ mode: 'assets-only' }));
      const before = yield* Effect.promise(() => f.read('public/_headers'));
      yield* Effect.promise(() =>
        expect(
          f.deploy({ mode: 'assets-only' }, stage =>
            write(stage, 'public/_headers', '/*\n  X-Test: replaced\n'),
          ),
        ).rejects.toThrow(/_headers/u),
      );
      yield* Effect.promise(() =>
        expect(
          f.deploy({
            mode: 'assets-only',
            wrangler: { assets: { not_found_handling: '404-page' } },
          }),
        ).rejects.toThrow(/404\.html/u),
      );
      yield* Effect.promise(() =>
        expect(
          f.deploy({ mode: 'assets-only' }, stage =>
            write(stage, 'wrangler.json', { main: 'server/index.mjs' }),
          ),
        ).rejects.toThrow(/wrangler\.json changed/u),
      );
      expect(yield* Effect.promise(() => f.read('public/_headers'))).toBe(
        before,
      );
      yield* Effect.promise(() =>
        verifyCloudflareReleaseEnvelopeStaging(
          f.outputDirectory,
          'assets-only',
        ),
      );
    }),
  ));

it('honors an explicit 404-page only with a real, sealed 404.html', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const f = site('assets-only');
      f.put('public/404.html', '<h1>Not found</h1>');
      yield* Effect.promise(() => f.emit());
      yield* Effect.promise(() =>
        f.deploy({
          mode: 'assets-only',
          wrangler: { assets: { not_found_handling: '404-page' } },
        }),
      );
      expect(yield* Effect.promise(() => f.read('public/404.html'))).toBe(
        '<h1>Not found</h1>',
      );
      write(f.outputDirectory, 'public/404.html', 'changed');
      yield* Effect.promise(() =>
        expect(
          verifyCloudflareReleaseEnvelopeStaging(
            f.outputDirectory,
            'assets-only',
          ),
        ).rejects.toThrow(/404\.html|digest/u),
      );
    }),
  ));

it('seals a named environment’s declared 404 page and rejects files that shadow a document', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const f = site('assets-only');
      write(
        path.dirname(f.distDirectory),
        'site-not-found.html',
        '<h1>Not found</h1>',
      );
      yield* Effect.promise(() => f.emit());
      const worker = {
        mode: 'assets-only' as const,
        publicAssets: [{ from: 'site-not-found.html', to: '404.html' }],
        wrangler: {
          env: { custom404: { assets: { not_found_handling: '404-page' } } },
        },
      };
      yield* Effect.promise(() => f.deploy(worker));
      expect(
        fs.readJSONSync(path.join(f.outputDirectory, 'wrangler.json')).env
          .custom404.assets.not_found_handling,
      ).toBe('404-page');
      expect(yield* Effect.promise(() => f.read('public/404.html'))).toBe(
        '<h1>Not found</h1>',
      );
      yield* Effect.promise(() =>
        expect(
          f.deploy({
            ...worker,
            publicAssets: [
              ...worker.publicAssets,
              { from: 'site-not-found.html', to: 'en/blog/hello.html' },
            ],
          }),
        ).rejects.toThrow('shadowed by public/en/blog/hello.html'),
      );
      yield* Effect.promise(() =>
        verifyCloudflareReleaseEnvelopeStaging(
          f.outputDirectory,
          'assets-only',
        ),
      );
    }),
  ));

it('keeps SSR-off Worker dispatch and refuses to repurpose the same build as assets-only', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const f = site('worker');
      const info = rstest.spyOn(logger, 'info');
      yield* Effect.promise(() => f.emit());
      yield* Effect.promise(() => f.deploy({ ssr: false }));
      expect(info).toHaveBeenCalledWith(
        "Cloudflare: Worker (request SSR off). For a fully prerendered site, set deploy.worker.mode to 'assets-only'.",
      );
      expect(
        fs.readJSONSync(path.join(f.outputDirectory, 'wrangler.json')),
      ).toMatchObject({
        main: 'server/index.mjs',
        assets: { binding: 'ASSETS', run_worker_first: true },
      });
      expect(
        yield* Effect.promise(() => f.read(`public/${story.entryPath}`)),
      ).toContain('<h1>/en/blog/hello</h1>');
      const before = yield* Effect.promise(() => f.read('server/index.mjs'));
      yield* Effect.promise(() =>
        expect(f.deploy({ mode: 'assets-only' })).rejects.toThrow(
          /mode|assets-only/iu,
        ),
      );
      expect(yield* Effect.promise(() => f.read('server/index.mjs'))).toBe(
        before,
      );
      yield* Effect.promise(() =>
        verifyCloudflareReleaseEnvelopeStaging(f.outputDirectory, 'worker'),
      );
    }),
  ));
