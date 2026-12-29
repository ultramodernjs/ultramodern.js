import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readStaticDocuments } from '../src/deploy-output/static-documents';
import {
  MICROVERTICAL_RELEASE_ENVELOPE_KIND,
  type ReleaseEnvelope,
} from '../src/release-envelope';
import {
  digestMicroVerticalReleaseEnvelopePayload,
  releaseEnvelopePayload,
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

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-static-release-'));
});
afterEach(async () => fs.rm(root, { recursive: true, force: true }));

const read = (directory: string, file: string) =>
  fs.readFile(path.join(directory, file), 'utf8');
const sha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');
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
    it('binds script-free documents, private route evidence and deployment files without inventing SSR', async () => {
      const f = await releaseFixture(root, mode);
      const source = microvertical(await f.emit());
      const evidence = await readStaticDocuments(f.distDirectory);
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
      expect(await f.verifyBuild()).toEqual(source);
      const stage = await f.stage();
      const final = microvertical(await stage.emit());
      expect(await f.verifyStage()).toEqual(final);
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
        await expect(
          read(f.outputDirectory, `public/${file}`),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      }
      for (const [file, original] of [
        [index, home.entryPath],
        [post, story.entryPath],
      ] as const) {
        expect(await read(f.outputDirectory, file)).toBe(
          await read(f.distDirectory, original),
        );
      }
      const metadata = JSON.parse(
        await read(
          f.outputDirectory,
          MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
        ),
      );
      expect(metadata.identity).toEqual(source.identity);
      expect(metadata.carriers).toContainEqual(
        expect.objectContaining({
          logicalPath: post,
          sha256: sha256(await read(f.outputDirectory, post)),
          surfaces: ['uiClient'],
        }),
      );
    });

    it('keeps the exposed client modules and public route CSS for a producer with no hydrated visits', async () => {
      const f = await releaseFixture(root, mode, { producer: true });
      const source = microvertical(await f.emit());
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
      const stage = await f.stage();
      const final = microvertical(await stage.emit());
      const projected = modules.map(file => assets + file);
      expect(final.surfaces.staticDocuments?.clientExecution).toEqual(
        projected,
      );
      expect(final.surfaces.uiClient).toEqual(
        expect.arrayContaining([...projected, `${assets}mf-manifest.json`]),
      );
      const routeCss = `${assets}mf-route-css.json`;
      expect(JSON.parse(await read(f.outputDirectory, routeCss))).toEqual({
        css: [css],
      });
      expect(await f.verifyStage()).toEqual(final);
      await write(f.outputDirectory, routeCss, { css: [] });
      await expect(f.verifyStage()).rejects.toThrow();
    });

    it('requires the non-federated client when even one document hydrates', async () => {
      const hydration = mode === 'node' ? 'all' : 'mixed';
      const f = await releaseFixture(root, mode, { hydration });
      const source = microvertical(await f.emit());
      expect(source.surfaces.staticDocuments).toMatchObject({
        documents: [
          { ...home, hydrate: hydration === 'all' },
          { ...story, hydrate: true },
        ],
        clientExecution: [client],
        producer: false,
        consumer: false,
      });
      const stage = await f.stage();
      const final = microvertical(await stage.emit());
      expect(final.surfaces.staticDocuments?.clientExecution).toEqual([
        assets + client,
      ]);
      expect(await f.verifyStage()).toEqual(final);
      await fs.unlink(path.join(f.outputDirectory, assets + client));
      await expect(f.verifyStage()).rejects.toThrow();
    });

    it('rejects document substitution and a complete but swapped route map before and after stamping', async () => {
      const f = await releaseFixture(root, mode);
      microvertical(await f.emit());
      const stage = await f.stage();
      const swap = <T extends { urlPath: string }>(route: T) => ({
        ...route,
        urlPath: route.urlPath === '/' ? story.urlPath : '/',
      });
      const swapped = {
        routes: f.spec.routes.map(swap),
        ssg: { ...f.spec.ssg, expected: f.spec.ssg.expected.map(swap) },
      };
      const substitutions = [
        [post, await read(f.outputDirectory, index)],
        [`${server}route.json`, JSON.stringify(swapped)],
        [assets + css, 'h1 { display: none; }'],
        [
          assets + 'ultramodern-build.json',
          JSON.stringify(buildArtifact('b'.repeat(40))),
        ],
      ] as const;
      for (const phase of ['before', 'after'] as const) {
        if (phase === 'after') microvertical(await stage.emit());
        for (const [file, changed] of substitutions) {
          const original = await read(f.outputDirectory, file);
          await write(f.outputDirectory, file, changed);
          expect(
            (await readStaticDocuments(f.outputDirectory, mode))?.complete,
          ).toBe(true);
          // Even a self-consistent publication must match the verified build.
          const projected = stage.publication?.files.find(
            entry => entry.logicalPath === file,
          );
          if (projected !== undefined) projected.sha256 = sha256(changed);
          await expect(
            phase === 'before' ? stage.emit() : f.verifyStage(),
          ).rejects.toThrow();
          await write(f.outputDirectory, file, original);
          if (projected !== undefined) projected.sha256 = sha256(original);
        }
      }
      microvertical(await f.verifyStage());
      await fs.unlink(path.join(f.outputDirectory, post));
      await expect(f.verifyStage()).rejects.toThrow();
    });
  },
);

it.each(['worker', 'assets-only'] as const)(
  'does not verify %s as the other Cloudflare mode or target',
  async mode => {
    const f = await releaseFixture(root, mode);
    microvertical(await f.emit());
    const other = mode === 'worker' ? 'assets-only' : 'worker';
    await expect(
      verifyBuildOutputReleaseEnvelope(f.distDirectory, 'cloudflare', other),
    ).rejects.toThrow();
    await expect(
      verifyBuildOutputReleaseEnvelope(f.distDirectory, 'node'),
    ).rejects.toThrow();
    const stage = await f.stage();
    const config =
      mode === 'worker'
        ? 'server/modern-worker-manifest.json'
        : 'wrangler.json';
    const original = await read(f.outputDirectory, config);
    const changed = JSON.parse(original);
    if (mode === 'worker')
      changed.routeSpec.routes[0].entryPath = home.entryPath;
    else changed.assets.html_handling = 'none';
    await write(f.outputDirectory, config, changed);
    await expect(stage.emit()).rejects.toThrow();
    await write(f.outputDirectory, config, original);
    microvertical(await stage.emit());
    await expect(
      verifyCloudflareReleaseEnvelopeStaging(f.outputDirectory, other),
    ).rejects.toThrow();
    await write(f.outputDirectory, 'wrangler.json', {
      assets: { directory: './server' },
    });
    await expect(f.verifyStage()).rejects.toThrow();
  },
);

it.each([
  { missing: client, producer: false },
  { missing: 'mf-manifest.json', producer: true },
  { missing: 'remoteEntry.js', producer: true },
  { missing: 'static/js/Widget.js', producer: true },
])(
  'does not accept unrelated browser JS in place of $missing',
  async ({ missing, producer }) => {
    const f = await releaseFixture(root, 'node', {
      hydration: producer ? 'none' : 'mixed',
      producer,
    });
    await f.put('static/js/unrelated.js', 'unrelated();');
    microvertical(await f.emit());
    await fs.unlink(path.join(f.distDirectory, missing));
    await expect(f.emit()).rejects.toThrow(
      /client|browser|mf-manifest|federation|expose|remoteEntry|Widget|main\.js/iu,
    );
  },
);

it('cannot substitute a different emitted route script for the one in hydrated HTML', async () => {
  const f = await releaseFixture(root, 'worker', { hydration: 'mixed' });
  await f.put('static/js/other.js', 'other();');
  await f.put('routes-manifest.json', {
    routeAssets: { main: { assets: [css, 'static/js/other.js'] } },
  });
  await expect(f.emit()).rejects.toThrow(/hydrat|client|script/iu);
});

it('names unresolved request routes when a static producer lacks live SSR', async () => {
  const f = await releaseFixture(root, 'node', { producer: true });
  const urlPath = '/:lang/_mf/fragment/widget';
  await f.put('route.json', {
    ...f.spec,
    ssg: { ...f.spec.ssg, unresolved: [{ entryName: 'main', urlPath }] },
  });
  await expect(f.emit()).rejects.toThrow(`unresolved SSG routes: ${urlPath}`);
});

it('requires complete route evidence, not just all surviving routes marked SSG', async () => {
  const f = await releaseFixture(root, 'node', { hydration: 'all' });
  const routes = f.spec.routes.filter(row => row.urlPath !== story.urlPath);
  await f.put('route.json', { ...f.spec, routes });
  await expect(f.emit()).rejects.toThrow(/missing documents/iu);
  await f.put('route.json', {
    routes,
    ssg: {
      ...f.spec.ssg,
      skipped: [{ entryName: story.entryName, urlPath: story.urlPath }],
    },
  });
  expect((await readStaticDocuments(f.distDirectory))?.complete).toBe(false);
  await expect(f.emit()).rejects.toThrow(/SSR|incomplete|skipped/iu);
});

it('rejects a re-digested static selection whose bound route evidence dispatches live SSR', async () => {
  const f = await releaseFixture(root, 'node', { hydration: 'mixed' });
  const source = microvertical(await f.emit());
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
  const spec = JSON.stringify({ ...f.spec, routes });
  await f.put('route.json', spec);
  await expect(f.verifyBuild()).rejects.toThrow();
  const payload = releaseEnvelopePayload(source);
  payload.artifacts = payload.artifacts.map(file =>
    file.logicalPath === 'route.json'
      ? { ...file, byteLength: Buffer.byteLength(spec), sha256: sha256(spec) }
      : file,
  );
  expect(await readStaticDocuments(f.distDirectory)).toMatchObject({
    complete: false,
    liveRoutes: ['/live'],
  });
  await f.put(MICROVERTICAL_RELEASE_ENVELOPE_PATH, {
    ...payload,
    envelopeDigest: digestMicroVerticalReleaseEnvelopePayload(payload),
  });
  await expect(f.verifyBuild()).rejects.toThrow(
    /static|SSG|SSR|live|incomplete/iu,
  );
});

it.each(['node', 'worker'] as const)(
  'keeps mixed SSR and BFF delivery on %s and requires its referenced module',
  async mode => {
    const api =
      mode === 'node' ? 'api/index.js' : 'worker/__modern_bff_effect.js';
    const f = await releaseFixture(root, mode, {
      hydration: 'mixed',
      live: true,
      bff: true,
    });
    const source = microvertical(await f.emit());
    const stage = await f.stage();
    const final = microvertical(await stage.emit());
    for (const { surfaces } of [source, final]) {
      expect(surfaces.staticDocuments).toBeUndefined();
      expect(surfaces.ssr).toContain(f.liveModule);
      expect(surfaces.ssr).not.toContain('bundles/prerender.js');
      expect(surfaces.apiBackend).toContain(api);
    }
    expect(await f.verifyStage()).toEqual(final);
    await fs.unlink(path.join(f.distDirectory, f.liveModule));
    await expect(f.emit()).rejects.toThrow(/SSR|live\.js/iu);
  },
);

it('diagnoses an API/BFF deployment without live SSR instead of treating it as UI-only', async () => {
  const f = await releaseFixture(root, 'worker', { bff: true });
  await expect(f.emit()).rejects.toThrow(
    /(?=.*(?:SSG|static|prerender))(?=.*(?:API|BFF))(?=.*SSR)/iu,
  );
});

it('does not promote a workspace-only static build', async () => {
  const f = await releaseFixture(root, 'assets-only', {
    sourceRevision: 'workspace',
  });
  await expect(f.emit()).rejects.toThrow(/workspace.*promotable/iu);
});
