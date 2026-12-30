import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolveWorkerDeliveryUnitStamp } from '@modern-js/app-tools-extensions/cloudflare/delivery-unit';
import { stageCloudflarePublication } from '@modern-js/app-tools-extensions/cloudflare/publication';
import {
  bundleWorkerRuntime,
  renderWorkerEntry,
} from '@modern-js/app-tools-extensions/cloudflare/worker-entry';
import { createWorkerManifest } from '@modern-js/app-tools-extensions/cloudflare/worker-manifest';
import { createWranglerConfig } from '@modern-js/app-tools-extensions/cloudflare/wrangler-config';
import {
  emitCloudflareStagedReleaseEnvelope,
  emitFrameworkMicroVerticalReleaseEnvelope,
} from '@modern-js/app-tools-extensions/release-envelope/framework-output';
import {
  createUltramodernBuildArtifact,
  DELIVERY_UNIT_DEPLOY_PROFILE,
  DELIVERY_UNIT_KIND,
  DELIVERY_UNIT_SCHEMA_VERSION,
  type DeliveryUnitRecord,
} from '@modern-js/backend-federation-contracts';
import { fs, upath } from '@modern-js/utils';
import { uiBuildArtifactOptions } from '../../../solutions/app-tools-extensions/tests/renderer-release-fixture';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

export const deliveryUnit = (appId: string): DeliveryUnitRecord => ({
  appId,
  buildMarker: createHash('sha256').update(appId).digest('hex'),
  deployProfile: DELIVERY_UNIT_DEPLOY_PROFILE,
  kind: DELIVERY_UNIT_KIND,
  packageName: `@test/${appId}`,
  schemaVersion: DELIVERY_UNIT_SCHEMA_VERSION,
  sourceRevision: 'a'.repeat(40),
  unitId: `test/${appId}`,
  version: '1.0.0',
});

/** Change the shell's declared unit without rebuilding its output. */
export function shellDeclaration(root: string) {
  const file = path.join(root, 'topology/reference-topology.json');
  return (changes: Partial<DeliveryUnitRecord>) => {
    const topology = fs.readJSONSync(file);
    Object.assign(topology.shell.deliveryUnit, changes);
    fs.writeJSONSync(file, topology);
  };
}

const staticPages = [
  { entryName: 'main', urlPath: '/', entryPath: 'html/main/index.html' },
  { entryName: 'main', urlPath: '/en/story', entryPath: 'edition/post.html' },
];

export type StaticMode = 'assets-only' | 'worker';

type ProofApp = {
  id: string;
  path: string;
  surfaceProfile: string;
  deliveryUnit: DeliveryUnitRecord;
  verticalRefs?: string[];
  moduleFederation?: { exposes: string[] };
};

// Treat tiny route inputs as compiler output. Let the actual framework emit
// both release envelopes and the private/public projection under test.
export function stageProofApp(
  root: string,
  app: ProofApp,
  options: {
    artifactRoot?: string;
    staticMode?: StaticMode;
    worker?: string;
    wrangler?: Record<string, unknown>;
  } = {},
) {
  const { id, deliveryUnit: unit } = app;
  const appDirectory = path.join(root, app.path);
  const distDirectory = path.join(appDirectory, 'compiled');
  const outputDirectory = path.join(
    options.artifactRoot ?? root,
    app.path,
    '.output/cloudflare',
  );
  const mode = options.staticMode ?? 'worker';
  const isStatic = options.staticMode !== undefined;
  const apiOnly = app.surfaceProfile === 'api-only';
  const hasApi = app.surfaceProfile !== 'ui-only';
  const ssr = !apiOnly && !isStatic;
  const appContext = {
    appDirectory,
    distDirectory,
    apiOnly,
    serverPlugins: [],
  };
  const modernConfig = {
    deploy: { worker: { mode, ssr, name: `app-${id}` } },
    ...(hasApi
      ? { bff: { runtimeFramework: 'effect' as const, prefix: `/${id}-api` } }
      : {}),
  };
  const write = (directory: string, file: string, value: unknown) => {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  };
  const put = (file: string, value: unknown) =>
    write(distDirectory, file, value);
  const stage = (file: string, value: unknown) =>
    write(outputDirectory, file, value);
  write(appDirectory, 'package.json', {
    name: unit.packageName,
    version: unit.version,
    dependencies: { '@modern-js/ultramodern-app-tools': '3.8.3' },
  });
  fs.mkdirSync(path.join(appDirectory, 'node_modules/@modern-js'), {
    recursive: true,
  });
  fs.symlinkSync(
    path.resolve(__dirname, '../../../solutions/ultramodern-app-tools'),
    path.join(appDirectory, 'node_modules/@modern-js/ultramodern-app-tools'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const build = createUltramodernBuildArtifact(
    unit,
    apiOnly ? {} : uiBuildArtifactOptions(unit.buildMarker, id),
  );
  write(appDirectory, 'shared/ultramodern-build.json', build);
  put('ultramodern-build.json', build);
  const client = 'static/js/main.js';
  const exposes = app.moduleFederation?.exposes ?? [];
  const remotes = app.verticalRefs ?? [];
  if (!apiOnly) {
    const ui = build.surfaces.ui;
    assert.ok(ui);
    put('renderer-build.json', {
      schema: 'ultramodern-renderer-build',
      version: 2,
      buildId: unit.buildMarker,
      renderer: 'react',
      profile: ui.rendererProfile,
      entries: { main: ui.rendererIdentity },
      worker: { nativeDocuments: false, rsc: false },
    });
    const scripts = ssr || exposes.length > 0 ? [client] : [];
    put('routes-manifest.json', {
      routeAssets: { main: { assets: scripts } },
    });
    if (scripts.length > 0) put(client, `globalThis.app = '${id}';`);
    if (remotes.length > 0 || exposes.length > 0) {
      put('mf-manifest.json', {
        name: id,
        metaData: {
          publicPath: '/',
          remoteEntry: {
            name: exposes.length > 0 ? 'remoteEntry.js' : '',
            path: '',
            type: 'global',
          },
        },
        exposes: exposes.map(name => ({
          path: name,
          assets: { js: { async: [client] } },
        })),
        remotes: remotes.map(alias => ({
          alias,
          federationContainerName: alias,
          moduleName: './Route',
          entry: `https://${alias}.invalid/mf-manifest.json`,
        })),
      });
      if (exposes.length > 0)
        put('remoteEntry.js', 'globalThis.producer = true;');
    }
  }
  if (isStatic) {
    put('route.json', {
      routes: staticPages.map(page => ({
        ...page,
        isSSG: true,
        isSSR: false,
        isSPA: true,
        hydrate: false,
      })),
      ssg: { version: 1, expected: staticPages, skipped: [], unresolved: [] },
    });
    for (const page of staticPages) {
      put(page.entryPath, `<html><body>${id} — ${page.urlPath}</body></html>`);
    }
  } else {
    put('route.json', {
      routes: ssr
        ? [
            {
              urlPath: '/',
              entryName: 'main',
              entryPath: 'html/main/index.html',
              isSSR: true,
              worker: 'worker/main.mjs',
            },
          ]
        : [],
    });
    if (ssr) {
      put('html/main/index.html', '<div id="root"></div>');
      put('worker/main.mjs', options.worker ?? 'export default {};');
    }
  }
  if (hasApi) {
    put('backend-mf-manifest.json', {
      backendFederation: {
        deliveryUnit: unit,
        versionBoundary: { deliveryUnit: unit },
      },
    });
    put('backendRemoteEntry.cjs', 'module.exports = {};');
    put(
      'worker/__modern_bff_effect.js',
      'export function __modern_create_effect_bff_dispatcher() {}',
    );
  }
  const stageWorker = () => {
    if (!isStatic) {
      fs.cpSync(
        path.join(distDirectory, 'worker'),
        path.join(outputDirectory, 'worker'),
        { recursive: true },
      );
      stage('worker/package.json', { type: 'commonjs' });
    }
    return resolveWorkerDeliveryUnitStamp(appDirectory, distDirectory)
      .then(stamp =>
        createWorkerManifest(outputDirectory, modernConfig, appContext, stamp),
      )
      .then(manifest => {
        stage('server/modern-worker-manifest.json', manifest);
        stage('package.json', { type: 'module' });
        if (isStatic && options.worker === undefined) {
          return bundleWorkerRuntime().then(runtime =>
            renderWorkerEntry(runtime, manifest),
          );
        }
        return ssr
          ? "export { default } from '../worker/main.mjs';"
          : (options.worker ?? 'export default {};');
      })
      .then(entry => stage('server/index.mjs', entry));
  };
  return emitFrameworkMicroVerticalReleaseEnvelope({
    appDirectory,
    distDirectory,
    apiOnly,
    target: 'cloudflare',
    mode,
  })
    .then(() =>
      stageCloudflarePublication({
        appContext,
        modernConfig,
        outputDirectory,
        mode,
      }),
    )
    .then(publication => {
      const seal = () => {
        stage('wrangler.json', {
          ...createWranglerConfig(appDirectory, modernConfig),
          ...options.wrangler,
        });
        return emitCloudflareStagedReleaseEnvelope({
          distDirectory,
          outputDirectory,
          mode,
          publication,
        });
      };
      return mode === 'worker' ? stageWorker().then(seal) : seal();
    })
    .then(envelope => {
      assert.ok(envelope);
      return envelope;
    });
}
