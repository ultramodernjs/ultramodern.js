import os from 'node:os';
import { fs, upath } from '@modern-js/utils';
import { Effect } from 'effect';
import { createCloudflareOutputPlan } from '../../src/cloudflare-output-plan';
import {
  assertCloudflareOutput,
  verifyCloudflareOutput,
} from '../../src/cloudflare-output-verifier';
import { MICROVERTICAL_RELEASE_ENVELOPE_PATH } from '../../src/release-envelope/framework-output';
import {
  releaseFixture,
  story,
  unit,
  write,
} from '../release-static-delivery-fixture';
import { reactReleaseUi } from '../renderer-release-fixture';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

let root: string;
const mode = 'assets-only';
const assets = {
  directory: './public',
  html_handling: 'auto-trailing-slash',
  not_found_handling: 'none',
};
const config = { name: 'site', compatibility_date: '2026-06-02', assets };
const document = 'public/en/blog/hello/index.html';
const route = {
  ...story,
  isSSG: true,
  isSSR: false,
  isSPA: true,
  hydrate: false,
};
const proof = { version: 1, expected: [story], skipped: [], unresolved: [] };
const spec = { routes: [route], ssg: proof };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-static-verifier-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function standalone() {
  write(root, 'wrangler.json', config);
  write(root, 'server/route.json', spec);
  write(root, document, '<h1>Story</h1>');
  return { outputDirectory: root, mode } as const;
}

it('plans a Worker by default and omits Worker paths and packages for assets-only', () => {
  const worker = createCloudflareOutputPlan(root);
  expect(worker).toMatchObject({
    mode: 'worker',
    paths: { workerEntry: path.join(root, 'server/index.mjs') },
    packages: { output: { type: 'module' } },
  });
  const site = createCloudflareOutputPlan(root, mode);
  expect(site.mode).toBe(mode);
  expect(site).not.toHaveProperty('packages');
  expect(site.paths).toEqual({
    publicAssets: path.join(root, 'public'),
    wranglerConfig: path.join(root, 'wrangler.json'),
  });
  expect(site.requiredFiles).toEqual(['wrangler.json', 'server/route.json']);
});

it('requires an explicit assets-only choice and a real private route.json.ssg record', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const options = standalone();
      yield* Effect.promise(() =>
        expect(assertCloudflareOutput(options)).resolves.toBeUndefined(),
      );
      yield* Effect.promise(() =>
        expect(
          assertCloudflareOutput({ outputDirectory: root }),
        ).rejects.toThrow('server/index.mjs'),
      );
      fs.unlinkSync(path.join(root, 'server/route.json'));
      yield* Effect.promise(() =>
        expect(assertCloudflareOutput(options)).rejects.toThrow(
          'server/route.json',
        ),
      );
      write(root, 'server/route.json', { routes: spec.routes });
      yield* Effect.promise(() =>
        expect(assertCloudflareOutput(options)).rejects.toThrow(
          'route.json.ssg',
        ),
      );
    }),
  ));

it('rejects a sibling HTML file that Wrangler serves instead of the slashless document', () => {
  const options = standalone();
  write(root, 'public/en/blog/hello.html', '<h1>Shadow</h1>');
  return expect(assertCloudflareOutput(options)).rejects.toThrow(
    'shadowed by public/en/blog/hello.html',
  );
});

it('checks served directory indexes, never the original compiler path or an empty document', () => {
  const options = standalone();
  write(
    root,
    `public/${story.entryPath}`,
    '<h1>Not served at the declared URL</h1>',
  );
  fs.unlinkSync(path.join(root, document));
  return expect(assertCloudflareOutput(options))
    .rejects.toThrow(path.join(root, document))
    .then(() => {
      write(root, document, '  \n');
      return expect(assertCloudflareOutput(options)).rejects.toThrow(
        'empty document',
      );
    });
});

it.each([
  {
    name: 'skipped',
    routes: [],
    ssg: {
      ...proof,
      skipped: [{ entryName: story.entryName, urlPath: story.urlPath }],
    },
  },
  {
    name: 'unresolved',
    routes: [route],
    ssg: { ...proof, unresolved: [{ entryName: 'main', urlPath: '/news' }] },
  },
  {
    name: 'live',
    routes: [route, { urlPath: '/api', isApi: true }],
    ssg: proof,
  },
])(
  'rejects $name routes even when a document is present',
  ({ routes, ssg }) => {
    const options = standalone();
    write(root, 'server/route.json', { routes, ssg });
    return expect(assertCloudflareOutput(options)).rejects.toThrow(
      'complete private route.json.ssg',
    );
  },
);

it.each([
  'server/index.mjs',
  'server/modern-worker-manifest.json',
  'package.json',
  'worker/package.json',
  'worker/main.js',
  'bundles/main.js',
])('rejects Worker leftovers at %s without importing them', file => {
  const options = standalone();
  write(root, file, 'throw new Error("must not execute");');
  return verifyCloudflareOutput(options).then(result => {
    expect(result.issues).toEqual([
      expect.objectContaining({ code: 'invalid-static-output' }),
    ]);
  });
});

it.each([
  'route.json',
  'routes-manifest.json.br',
  'renderer-build.json',
  'release/microvertical-release-envelope.json',
  'wrangler.json',
  'backendRemoteEntry.cjs',
  'mf-stats.json',
  '_worker.js',
  '_redirects',
  '.assetsignore',
])(
  'does not expose private metadata or dispatch overrides at public/%s',
  file => {
    const options = standalone();
    write(root, `public/${file}`, '{}');
    return verifyCloudflareOutput(options).then(result => {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'public-output-leak' }),
      );
    });
  },
);

it.each([
  { field: 'main', value: { main: 'server/index.mjs' } },
  {
    field: 'assets.binding',
    value: { assets: { ...assets, binding: 'ASSETS' } },
  },
  {
    field: 'assets.html_handling',
    value: { assets: { ...assets, html_handling: 'none' } },
  },
  {
    field: 'assets.not_found_handling',
    value: {
      assets: { ...assets, not_found_handling: 'single-page-application' },
    },
  },
  { field: 'compatibility_date', value: { compatibility_date: '2027-02-29' } },
  { field: 'name', value: { name: '  ' } },
])(
  'checks $field in both final base and named Wrangler settings',
  ({ field, value }) => {
    const options = standalone();
    write(root, 'wrangler.json', { ...config, ...value });
    return expect(assertCloudflareOutput(options))
      .rejects.toThrow(field)
      .then(() => {
        write(root, 'wrangler.json', { ...config, env: { preview: value } });
        return expect(assertCloudflareOutput(options)).rejects.toThrow(
          `env.preview.${field}`,
        );
      });
  },
);

it.each(['root', 'preview'])(
  'requires a real 404.html only for an explicit %s 404-page policy',
  level =>
    Effect.runPromise(
      Effect.gen(function* () {
        const options = standalone();
        const override = {
          assets: { ...assets, not_found_handling: '404-page' },
        };
        write(root, 'wrangler.json', {
          ...config,
          ...(level === 'root' ? override : { env: { preview: override } }),
        });
        yield* Effect.promise(() =>
          expect(assertCloudflareOutput(options)).rejects.toThrow(
            'public/404.html',
          ),
        );
        write(root, 'public/404.html', '');
        yield* Effect.promise(() =>
          expect(assertCloudflareOutput(options)).rejects.toThrow(
            'public/404.html',
          ),
        );
        write(root, 'public/404.html', '<h1>Not found</h1>');
        yield* Effect.promise(() =>
          expect(assertCloudflareOutput(options)).resolves.toBeUndefined(),
        );
      }),
    ),
);

it('does not accept an unsealed declared deployment or ignore a damaged standalone release', () => {
  const options = standalone();
  return expect(assertCloudflareOutput({ ...options, deliveryUnit: unit }))
    .rejects.toThrow('missing-delivery-unit')
    .then(() => {
      write(root, MICROVERTICAL_RELEASE_ENVELOPE_PATH, {});
      return expect(assertCloudflareOutput(options)).rejects.toThrow(
        'invalid-release',
      );
    });
});

it('binds a UI-only browser producer to its staged identity and actual document bytes', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fixture = releaseFixture(root, mode, { producer: true });
      const { outputDirectory } = fixture;
      yield* Effect.promise(() => fixture.emit());
      const stage = yield* Effect.promise(() => fixture.stage());
      yield* Effect.promise(() => stage.emit());
      const ui = {
        ...unit,
        surface: 'ui' as const,
        ...reactReleaseUi(unit.buildMarker, unit.appId),
      };
      const deliveryUnit = { ...unit, surfaces: { ui } };
      yield* Effect.promise(() =>
        expect(
          assertCloudflareOutput({ outputDirectory, mode, deliveryUnit }),
        ).resolves.toBeUndefined(),
      );
      yield* Effect.promise(() =>
        expect(
          assertCloudflareOutput({
            outputDirectory,
            mode,
            deliveryUnit: { ...deliveryUnit, buildMarker: 'stale' },
          }),
        ).rejects.toThrow('delivery-unit-drift'),
      );
      yield* Effect.promise(() =>
        expect(
          assertCloudflareOutput({
            outputDirectory,
            mode,
            deliveryUnit: {
              ...unit,
              surfaces: { ui, api: { ...unit, surface: 'api' } },
            },
          }),
        ).rejects.toThrow('UI-only'),
      );
      write(outputDirectory, document, '<h1>Other release</h1>');
      yield* Effect.promise(() =>
        expect(
          assertCloudflareOutput({ outputDirectory, mode }),
        ).rejects.toThrow('invalid-release'),
      );
    }),
  ));
