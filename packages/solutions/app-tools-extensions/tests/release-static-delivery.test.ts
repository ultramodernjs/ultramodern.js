import os from 'node:os';
import { fs, upath } from '@modern-js/utils';
import { Effect, Schema } from 'effect';
import { readStaticDocuments } from '../src/deploy-output/static-documents';
import {
  MICROVERTICAL_RELEASE_ENVELOPE_KIND,
  type ReleaseEnvelope,
} from '../src/release-envelope';
import {
  digestMicroVerticalReleaseEnvelopePayload,
  releaseEnvelopePayload,
  sha256,
} from '../src/release-envelope/canonical';
import {
  MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
  verifyBuildOutputReleaseEnvelope,
  verifyCloudflareReleaseEnvelopeStaging,
} from '../src/release-envelope/framework-output';
import {
  buildArtifact,
  client,
  css,
  home,
  releaseFixture,
  story,
  template,
  unit,
  write,
} from './release-static-delivery-fixture';
import { reactReleaseUi } from './renderer-release-fixture';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-static-release-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const read = (directory: string, file: string) =>
  fs.promises.readFile(path.join(directory, file), 'utf8');
function microvertical(value: ReleaseEnvelope | undefined) {
  if (value?.kind !== MICROVERTICAL_RELEASE_ENVELOPE_KIND)
    throw new Error('Expected a MicroVertical release');
  return value;
}

const layouts = [
  {
    mode: 'node',
    index: home.entryPath,
    post: story.entryPath,
    deployment: ['index.js', 'package.json'],
  },
  {
    mode: 'worker',
    index: `public/${home.entryPath}`,
    post: `public/${story.entryPath}`,
    deployment: [
      'wrangler.json',
      'server/index.mjs',
      'server/modern-worker-manifest.json',
    ],
  },
  {
    mode: 'assets-only',
    index: 'public/index.html',
    post: 'public/en/blog/hello/index.html',
    deployment: ['wrangler.json'],
  },
] as const;

describe.each(layouts)(
  '$mode static delivery',
  ({ mode, index, post, deployment }) => {
    const assets = mode === 'node' ? '' : 'public/';
    const server = mode === 'node' ? '' : 'server/';
    it('binds script-free documents, private route evidence and deployment files without inventing SSR', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const f = releaseFixture(root, mode);
          const source = microvertical(yield* Effect.promise(() => f.emit()));
          const evidence = yield* Effect.promise(() =>
            readStaticDocuments(f.distDirectory),
          );
          expect(evidence?.complete).toBe(true);
          const marker = {
            mode,
            phase: 'build',
            producer: false,
            consumer: false,
            clientExecution: [],
            documents: [
              { ...home, hydrate: false },
              { ...story, hydrate: false },
            ],
          };
          expect(evidence?.documents).toEqual(marker.documents);
          expect(source).toMatchObject({
            schemaVersion: 6,
            ui: reactReleaseUi(unit.buildMarker, unit.appId),
            identity: {
              buildMarker: unit.buildMarker,
              sourceRevision: unit.sourceRevision,
            },
            surfaces: { staticDocuments: marker, ssr: [], apiBackend: [] },
          });
          expect(source.surfaces.uiClient).toEqual(
            expect.arrayContaining([home.entryPath, story.entryPath, css]),
          );
          expect(source.surfaces.uiClient).not.toContain(template);
          expect(yield* Effect.promise(() => f.verifyBuild())).toEqual(source);
          const stage = yield* Effect.promise(() => f.stage());
          const final = microvertical(
            yield* Effect.promise(() => stage.emit()),
          );
          expect(yield* Effect.promise(() => f.verifyStage())).toEqual(final);
          expect(final.identity).toEqual(source.identity);
          expect(final.ui).toEqual(source.ui);
          expect(final.surfaces).toMatchObject({
            staticDocuments: { ...marker, phase: 'staged' },
            ssr: [],
            apiBackend: [],
          });
          expect(final.surfaces.uiClient).toEqual(
            expect.arrayContaining([index, post, `${assets}${css}`]),
          );
          expect(final.surfaces.uiClient).not.toContain(template);
          const bound = final.artifacts.map(file => file.logicalPath);
          expect(bound).toEqual(
            expect.arrayContaining([
              ...deployment,
              `${server}route.json`,
              `${server}routes-manifest.json`,
              `${server}renderer-build.json`,
            ]),
          );
          expect(bound).not.toContain('worker/package.json');
          if (mode === 'assets-only') {
            expect(bound).not.toContain('server/index.mjs');
            expect(bound).not.toContain('server/modern-worker-manifest.json');
          }
          for (const file of [
            'route.json',
            'routes-manifest.json',
            'renderer-build.json',
            template,
          ]) {
            yield* Effect.promise(() =>
              expect(
                read(f.outputDirectory, `public/${file}`),
              ).rejects.toMatchObject({ code: 'ENOENT' }),
            );
          }
          for (const [file, original] of [
            [index, home.entryPath],
            [post, story.entryPath],
          ] as const) {
            expect(
              yield* Effect.promise(() => read(f.outputDirectory, file)),
            ).toBe(
              yield* Effect.promise(() => read(f.distDirectory, original)),
            );
          }
          const metadata = fs.readJSONSync(
            path.join(
              f.outputDirectory,
              MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
            ),
          );
          expect(metadata.identity).toEqual(source.identity);
          expect(metadata.carriers).toContainEqual(
            expect.objectContaining({
              logicalPath: post,
              sha256: sha256(
                yield* Effect.promise(() => read(f.outputDirectory, post)),
              ),
              surfaces: ['uiClient'],
            }),
          );
        }),
      ));

    it('keeps the exposed client modules and public route CSS for a producer with no hydrated visits', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const f = releaseFixture(root, mode, { producer: true });
          const source = microvertical(yield* Effect.promise(() => f.emit()));
          const modules = [
            'remoteEntry.js',
            'static/js/Route.js',
            'static/js/Widget.js',
          ];
          expect(source.surfaces.staticDocuments).toMatchObject({
            producer: true,
            consumer: false,
            clientExecution: modules,
          });
          const stage = yield* Effect.promise(() => f.stage());
          const final = microvertical(
            yield* Effect.promise(() => stage.emit()),
          );
          const projected = modules.map(file => assets + file);
          expect(final.surfaces.staticDocuments?.clientExecution).toEqual(
            projected,
          );
          expect(final.surfaces.uiClient).toEqual(
            expect.arrayContaining([...projected, `${assets}mf-manifest.json`]),
          );
          const routeCss = `${assets}mf-route-css.json`;
          expect(
            fs.readJSONSync(path.join(f.outputDirectory, routeCss)),
          ).toEqual({
            css: [css],
          });
          expect(yield* Effect.promise(() => f.verifyStage())).toEqual(final);
          write(f.outputDirectory, routeCss, { css: [] });
          yield* Effect.promise(() =>
            expect(f.verifyStage()).rejects.toThrow(),
          );
        }),
      ));

    it('requires the non-federated client when even one document hydrates', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const hydration = mode === 'node' ? 'all' : 'mixed';
          const f = releaseFixture(root, mode, { hydration });
          const source = microvertical(yield* Effect.promise(() => f.emit()));
          expect(source.surfaces.staticDocuments).toMatchObject({
            documents: [
              { ...home, hydrate: hydration === 'all' },
              { ...story, hydrate: true },
            ],
            clientExecution: [client],
            producer: false,
            consumer: false,
          });
          const stage = yield* Effect.promise(() => f.stage());
          const final = microvertical(
            yield* Effect.promise(() => stage.emit()),
          );
          expect(final.surfaces.staticDocuments?.clientExecution).toEqual([
            assets + client,
          ]);
          expect(yield* Effect.promise(() => f.verifyStage())).toEqual(final);
          fs.unlinkSync(path.join(f.outputDirectory, assets + client));
          yield* Effect.promise(() =>
            expect(f.verifyStage()).rejects.toThrow(),
          );
        }),
      ));

    it('rejects document substitution and a complete but swapped route map before and after stamping', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const f = releaseFixture(root, mode);
          microvertical(yield* Effect.promise(() => f.emit()));
          const stage = yield* Effect.promise(() => f.stage());
          const swap = <T extends { urlPath: string }>(route: T) => ({
            ...route,
            urlPath: route.urlPath === '/' ? story.urlPath : '/',
          });
          const swapped = {
            routes: f.spec.routes.map(swap),
            ssg: { ...f.spec.ssg, expected: f.spec.ssg.expected.map(swap) },
          };
          const substitutions = [
            [post, yield* Effect.promise(() => read(f.outputDirectory, index))],
            [`${server}route.json`, yield* encode(swapped)],
            [assets + css, 'h1 { display: none; }'],
            [
              assets + 'ultramodern-build.json',
              yield* encode(buildArtifact('b'.repeat(40))),
            ],
          ] as const;
          for (const phase of ['before', 'after'] as const) {
            if (phase === 'after')
              microvertical(yield* Effect.promise(() => stage.emit()));
            for (const [file, changed] of substitutions) {
              const original = yield* Effect.promise(() =>
                read(f.outputDirectory, file),
              );
              write(f.outputDirectory, file, changed);
              expect(
                (yield* Effect.promise(() =>
                  readStaticDocuments(f.outputDirectory, mode),
                ))?.complete,
              ).toBe(true);
              // Even a self-consistent publication must match the verified build.
              const projected = stage.publication?.files.find(
                entry => entry.logicalPath === file,
              );
              if (projected !== undefined) projected.sha256 = sha256(changed);
              yield* Effect.promise(() =>
                expect(
                  phase === 'before' ? stage.emit() : f.verifyStage(),
                ).rejects.toThrow(),
              );
              write(f.outputDirectory, file, original);
              if (projected !== undefined) projected.sha256 = sha256(original);
            }
          }
          microvertical(yield* Effect.promise(() => f.verifyStage()));
          fs.unlinkSync(path.join(f.outputDirectory, post));
          yield* Effect.promise(() =>
            expect(f.verifyStage()).rejects.toThrow(),
          );
        }),
      ));
  },
);

it.each(['worker', 'assets-only'] as const)(
  'does not verify %s as the other Cloudflare mode or target',
  mode =>
    Effect.runPromise(
      Effect.gen(function* () {
        const f = releaseFixture(root, mode);
        microvertical(yield* Effect.promise(() => f.emit()));
        const other = mode === 'worker' ? 'assets-only' : 'worker';
        yield* Effect.promise(() =>
          expect(
            verifyBuildOutputReleaseEnvelope(
              f.distDirectory,
              'cloudflare',
              other,
            ),
          ).rejects.toThrow(),
        );
        yield* Effect.promise(() =>
          expect(
            verifyBuildOutputReleaseEnvelope(f.distDirectory, 'node'),
          ).rejects.toThrow(),
        );
        const stage = yield* Effect.promise(() => f.stage());
        const config =
          mode === 'worker'
            ? 'server/modern-worker-manifest.json'
            : 'wrangler.json';
        const original = yield* Effect.promise(() =>
          read(f.outputDirectory, config),
        );
        const changed = fs.readJSONSync(path.join(f.outputDirectory, config));
        if (mode === 'worker')
          changed.routeSpec.routes[0].entryPath = home.entryPath;
        else changed.assets.html_handling = 'none';
        write(f.outputDirectory, config, changed);
        yield* Effect.promise(() => expect(stage.emit()).rejects.toThrow());
        write(f.outputDirectory, config, original);
        microvertical(yield* Effect.promise(() => stage.emit()));
        yield* Effect.promise(() =>
          expect(
            verifyCloudflareReleaseEnvelopeStaging(f.outputDirectory, other),
          ).rejects.toThrow(),
        );
        write(f.outputDirectory, 'wrangler.json', {
          assets: { directory: './server' },
        });
        yield* Effect.promise(() => expect(f.verifyStage()).rejects.toThrow());
      }),
    ),
);

it.each([
  { missing: client, producer: false },
  { missing: 'mf-manifest.json', producer: true },
  { missing: 'remoteEntry.js', producer: true },
  { missing: 'static/js/Widget.js', producer: true },
])(
  'does not accept unrelated browser JS in place of $missing',
  ({ missing, producer }) => {
    const f = releaseFixture(root, 'node', {
      hydration: producer ? 'none' : 'mixed',
      producer,
    });
    f.put('static/js/unrelated.js', 'unrelated();');
    return f.emit().then(envelope => {
      microvertical(envelope);
      fs.unlinkSync(path.join(f.distDirectory, missing));
      return expect(f.emit()).rejects.toThrow(
        /client|browser|mf-manifest|federation|expose|remoteEntry|Widget|main\.js/iu,
      );
    });
  },
);

it('cannot substitute a different emitted route script for the one in hydrated HTML', () => {
  const f = releaseFixture(root, 'worker', { hydration: 'mixed' });
  f.put('static/js/other.js', 'other();');
  f.put('routes-manifest.json', {
    routeAssets: { main: { assets: [css, 'static/js/other.js'] } },
  });
  return expect(f.emit()).rejects.toThrow(/hydrat|client|script/iu);
});

it('names unresolved request routes when a static producer lacks live SSR', () => {
  const f = releaseFixture(root, 'node', { producer: true });
  const urlPath = '/:lang/_mf/fragment/widget';
  f.put('route.json', {
    ...f.spec,
    ssg: { ...f.spec.ssg, unresolved: [{ entryName: 'main', urlPath }] },
  });
  return expect(f.emit()).rejects.toThrow(`unresolved SSG routes: ${urlPath}`);
});

it('requires complete route evidence, not just all surviving routes marked SSG', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const f = releaseFixture(root, 'node', { hydration: 'all' });
      const routes = f.spec.routes.filter(row => row.urlPath !== story.urlPath);
      f.put('route.json', { ...f.spec, routes });
      yield* Effect.promise(() =>
        expect(f.emit()).rejects.toThrow(/missing documents/iu),
      );
      f.put('route.json', {
        routes,
        ssg: {
          ...f.spec.ssg,
          skipped: [{ entryName: story.entryName, urlPath: story.urlPath }],
        },
      });
      expect(
        (yield* Effect.promise(() => readStaticDocuments(f.distDirectory)))
          ?.complete,
      ).toBe(false);
      yield* Effect.promise(() =>
        expect(f.emit()).rejects.toThrow(/SSR|incomplete|skipped/iu),
      );
    }),
  ));

it('rejects a re-digested static selection whose bound route evidence dispatches live SSR', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const f = releaseFixture(root, 'node', { hydration: 'mixed' });
      const source = microvertical(yield* Effect.promise(() => f.emit()));
      expect(source.artifacts.map(file => file.logicalPath)).toContain(
        'route.json',
      );
      const routes = [
        ...f.spec.routes,
        {
          entryName: 'main',
          urlPath: '/live',
          isSSR: true,
          bundle: 'bundles/prerender.js',
        },
      ];
      const spec = yield* encode({ ...f.spec, routes });
      f.put('route.json', spec);
      yield* Effect.promise(() => expect(f.verifyBuild()).rejects.toThrow());
      const payload = releaseEnvelopePayload(source);
      payload.artifacts = payload.artifacts.map(file =>
        file.logicalPath === 'route.json'
          ? {
              ...file,
              byteLength: Buffer.byteLength(spec),
              sha256: sha256(spec),
            }
          : file,
      );
      expect(
        yield* Effect.promise(() => readStaticDocuments(f.distDirectory)),
      ).toMatchObject({
        complete: false,
        liveRoutes: ['/live'],
      });
      f.put(MICROVERTICAL_RELEASE_ENVELOPE_PATH, {
        ...payload,
        envelopeDigest: digestMicroVerticalReleaseEnvelopePayload(payload),
      });
      yield* Effect.promise(() =>
        expect(f.verifyBuild()).rejects.toThrow(
          /static|SSG|SSR|live|incomplete/iu,
        ),
      );
    }),
  ));

it.each(['node', 'worker'] as const)(
  'keeps mixed SSR and BFF delivery on %s and requires its referenced module',
  mode =>
    Effect.runPromise(
      Effect.gen(function* () {
        const api =
          mode === 'node' ? 'api/index.js' : 'worker/__modern_bff_effect.js';
        const f = releaseFixture(root, mode, {
          hydration: 'mixed',
          live: true,
          bff: true,
        });
        const source = microvertical(yield* Effect.promise(() => f.emit()));
        const stage = yield* Effect.promise(() => f.stage());
        const final = microvertical(yield* Effect.promise(() => stage.emit()));
        for (const { surfaces } of [source, final]) {
          expect(surfaces.staticDocuments).toBeUndefined();
          expect(surfaces.ssr).toContain(f.liveModule);
          expect(surfaces.ssr).not.toContain('bundles/prerender.js');
          expect(surfaces.apiBackend).toContain(api);
        }
        expect(yield* Effect.promise(() => f.verifyStage())).toEqual(final);
        fs.unlinkSync(path.join(f.distDirectory, f.liveModule));
        yield* Effect.promise(() =>
          expect(f.emit()).rejects.toThrow(/SSR|live\.js/iu),
        );
      }),
    ),
);

it('diagnoses an API/BFF deployment without live SSR instead of treating it as UI-only', () => {
  const f = releaseFixture(root, 'worker', { bff: true });
  return expect(f.emit()).rejects.toThrow(
    /(?=.*(?:SSG|static|prerender))(?=.*(?:API|BFF))(?=.*SSR)/iu,
  );
});

it('does not promote a workspace-only static build', () => {
  const f = releaseFixture(root, 'assets-only', {
    sourceRevision: 'workspace',
  });
  return expect(f.emit()).rejects.toThrow(/workspace.*promotable/iu);
});
