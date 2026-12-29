import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createUltramodernBuildArtifact,
  DELIVERY_UNIT_DEPLOY_PROFILE,
  DELIVERY_UNIT_KIND,
  DELIVERY_UNIT_SCHEMA_VERSION,
  type DeliveryUnitRecord,
} from '@modern-js/backend-federation-contracts';
import { resolveWorkerDeliveryUnitStamp } from '../src/cloudflare/delivery-unit';
import {
  stageCloudflarePublication,
  verifyCloudflarePublication,
} from '../src/cloudflare/publication';
import { createWorkerManifest } from '../src/cloudflare/worker-manifest';
import { createWranglerConfig } from '../src/cloudflare/wrangler-config';
import { stageNodeFederationRouteCss } from '../src/deploy-output/node-federation';
import type { StaticReleaseMode } from '../src/release-envelope';
import {
  emitCloudflareStagedReleaseEnvelope,
  emitFrameworkMicroVerticalReleaseEnvelope,
  emitNodeStagedReleaseEnvelope,
  stageCloudflareReleaseEnvelope,
  verifyBuildOutputReleaseEnvelope,
  verifyCloudflareReleaseEnvelopeStaging,
  verifyNodeReleaseEnvelopeStaging,
} from '../src/release-envelope/framework-output';
import {
  reactReleaseUi,
  uiBuildArtifactOptions,
} from './renderer-release-fixture';

export const home = {
  entryName: 'main',
  urlPath: '/',
  entryPath: 'html/main/index.html',
};
export const story = {
  entryName: 'main',
  urlPath: '/en/blog/hello',
  entryPath: 'edition/posts/hello.html',
};
export const css = 'static/css/site.css';
export const client = 'static/js/main.js';
export const template = 'server/ssg-templates/html/main/index.html';
export const unit: DeliveryUnitRecord = {
  appId: 'website',
  buildMarker: 'f'.repeat(64),
  deployProfile: DELIVERY_UNIT_DEPLOY_PROFILE,
  kind: DELIVERY_UNIT_KIND,
  packageName: '@test/website',
  schemaVersion: DELIVERY_UNIT_SCHEMA_VERSION,
  sourceRevision: 'a'.repeat(40),
  unitId: 'test/website',
  version: '1.0.0',
};

export const buildArtifact = (sourceRevision: string) =>
  createUltramodernBuildArtifact(
    { ...unit, sourceRevision },
    uiBuildArtifactOptions(unit.buildMarker, unit.appId),
  );

export async function write(root: string, file: string, value: unknown) {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(
    target,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}

export async function releaseFixture(
  root: string,
  mode: StaticReleaseMode,
  {
    hydration = 'none',
    producer = false,
    live = false,
    bff = false,
    sourceRevision = unit.sourceRevision,
  }: {
    hydration?: 'none' | 'mixed' | 'all';
    producer?: boolean;
    live?: boolean;
    bff?: boolean;
    sourceRevision?: string;
  } = {},
) {
  const appDirectory = path.join(root, 'apps/website');
  const distDirectory = path.join(appDirectory, 'dist');
  const outputDirectory = path.join(appDirectory, '.output');
  const target = mode === 'node' ? 'node' : 'cloudflare';
  const appContext = {
    appDirectory,
    distDirectory,
    apiOnly: false,
    serverPlugins: [],
  };
  const deliveryUnit = { ...unit, sourceRevision };
  const ui = reactReleaseUi(unit.buildMarker, unit.appId);
  const artifact = buildArtifact(sourceRevision);
  const exposes = producer ? ['./Route', './Widget'] : [];
  await write(root, 'topology/reference-topology.json', {
    shell: { id: 'shell', kind: 'shell', path: 'apps/shell' },
    verticals: [
      {
        id: unit.appId,
        kind: 'vertical',
        path: 'apps/website',
        surfaceProfile: bff ? 'full-stack' : 'ui-only',
        deliveryUnit,
        renderer: 'react',
        ...ui,
        moduleFederation: { name: unit.appId, exposes },
      },
    ],
  });
  await write(appDirectory, 'shared/ultramodern-build.json', artifact);
  const put = (file: string, value: unknown) =>
    write(distDirectory, file, value);
  await put('ultramodern-build.json', artifact);
  await put('public/ultramodern-build.json', artifact);
  await put('renderer-build.json', {
    schema: 'ultramodern-renderer-build',
    version: 2,
    buildId: unit.buildMarker,
    renderer: 'react',
    profile: ui.rendererProfile,
    entries: { main: ui.rendererIdentity },
    worker: { nativeDocuments: false, rsc: false },
  });
  // Deliberately not URL order. The finalized documents share a renderer, not a file.
  const expected = [story, home];
  const routes = expected.map(doc => ({
    ...doc,
    isSSG: true,
    isSSR: false,
    isSPA: true,
    hydrate: hydration === 'all' || (hydration === 'mixed' && doc === story),
  }));
  for (const route of routes) {
    await put(
      route.entryPath,
      `<link rel="stylesheet" href="/${css}"><h1>${route.urlPath}</h1>${route.hydrate ? `<script src="/${client}"></script>` : ''}`,
    );
  }
  await put(template, '<div id="root"></div>');
  await put('bundles/prerender.js', 'export const render = true;');
  await put(css, 'h1 { color: navy; }');
  const scripts = hydration === 'none' ? [] : [client];
  for (const file of scripts) await put(file, 'hydrate();');
  await put('routes-manifest.json', {
    routeAssets: { main: { assets: [css, ...scripts] } },
  });
  if (producer) {
    await put('mf-manifest.json', {
      name: unit.appId,
      remotes: [],
      metaData: {
        publicPath: '/',
        remoteEntry: { name: 'remoteEntry.js', path: '', type: 'global' },
      },
      exposes: exposes.map(name => ({
        path: name,
        assets: { js: { async: [`static/js/${name.slice(2)}.js`] } },
      })),
    });
    await put('remoteEntry.js', 'register();');
    for (const name of exposes)
      await put(`static/js/${name.slice(2)}.js`, `expose('${name}');`);
  }
  const liveModule = mode === 'node' ? 'bundles/live.js' : 'worker/live.js';
  if (live) {
    await put(liveModule, 'export const requestHandler = () => {};');
    await put('html/main/live.html', '<div id="root"></div>');
  }
  if (bff) {
    await put('backend-mf-manifest.json', {
      backendFederation: { deliveryUnit, versionBoundary: { deliveryUnit } },
    });
    await put('backendRemoteEntry.cjs', 'module.exports = {};');
    await put(
      mode === 'node' ? 'api/index.js' : 'worker/__modern_bff_effect.js',
      'export const api = true;',
    );
  }
  const spec = {
    routes: [
      ...routes,
      ...(live
        ? [
            {
              urlPath: '/live',
              entryName: 'main',
              entryPath: 'html/main/live.html',
              isSSR: true,
              ...(mode === 'node'
                ? { bundle: liveModule }
                : { worker: liveModule }),
            },
          ]
        : []),
      ...(bff
        ? [{ urlPath: '/api', entryPath: '', isApi: true, isSSR: false }]
        : []),
    ],
    ssg: { version: 1, expected, skipped: [], unresolved: [] },
  };
  await put('route.json', spec);

  const emit = () =>
    emitFrameworkMicroVerticalReleaseEnvelope({
      apiOnly: false,
      appDirectory,
      distDirectory,
      target,
      mode,
    });
  const verifyBuild = () =>
    verifyBuildOutputReleaseEnvelope(distDirectory, target, mode);
  const verifyStage = () =>
    mode === 'node'
      ? verifyNodeReleaseEnvelopeStaging({ outputDirectory })
      : verifyCloudflareReleaseEnvelopeStaging(outputDirectory, mode);
  async function stage() {
    await fs.mkdir(outputDirectory);
    const paths = { distDirectory, outputDirectory };
    const output = (file: string, value: unknown) =>
      write(outputDirectory, file, value);
    if (mode === 'node') {
      await fs.cp(distDirectory, outputDirectory, {
        recursive: true,
        filter: file => path.basename(file) !== 'release',
      });
      await output('index.js', 'startServer();');
      await output('package.json', { type: 'module' });
      await stageNodeFederationRouteCss(outputDirectory);
      return { emit: () => emitNodeStagedReleaseEnvelope(paths) };
    }
    await stageCloudflareReleaseEnvelope({ ...paths, mode });
    const modernConfig = {
      deploy: { worker: { ssr: live } },
      ...(bff
        ? { bff: { runtimeFramework: 'effect' as const, prefix: '/api' } }
        : {}),
    };
    const publication = await stageCloudflarePublication({
      appContext,
      modernConfig,
      outputDirectory,
      mode,
    });
    await verifyCloudflarePublication({ outputDirectory, publication });
    if (mode === 'worker') {
      if (live || bff) {
        await fs.cp(
          path.join(distDirectory, 'worker'),
          path.join(outputDirectory, 'worker'),
          { recursive: true },
        );
        await output('worker/package.json', { type: 'commonjs' });
      }
      await output(
        'wrangler.json',
        createWranglerConfig(appDirectory, modernConfig),
      );
      await output(
        'server/modern-worker-manifest.json',
        await createWorkerManifest(
          outputDirectory,
          modernConfig,
          appContext,
          await resolveWorkerDeliveryUnitStamp(appDirectory, distDirectory),
        ),
      );
      await output('package.json', { type: 'module' });
      await output('server/index.mjs', 'export default { fetch() {} };');
    } else {
      await output('wrangler.json', {
        name: unit.appId,
        assets: {
          directory: './public',
          html_handling: 'auto-trailing-slash',
          not_found_handling: 'none',
        },
      });
    }
    return {
      publication,
      emit: () =>
        emitCloudflareStagedReleaseEnvelope({ ...paths, mode, publication }),
    };
  }
  return {
    distDirectory,
    outputDirectory,
    spec,
    put,
    liveModule,
    emit,
    verifyBuild,
    stage,
    verifyStage,
  };
}
