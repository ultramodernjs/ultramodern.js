import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ASSETS_BINDING,
  LOADABLE_STATS_FILE,
  MODULE_FEDERATION_MANIFEST_FILE,
  RENDERER_BUILD_FILE,
  ROUTE_MANIFEST_FILE,
  ROUTE_SPEC_FILE,
  ROUTE_SPEC_OUTPUT,
  WORKER_ENTRY,
  WORKER_MANIFEST,
  WRANGLER_CONFIG_FILE,
} from '../cloudflare/constants';
import {
  createFederationRouteCss,
  FEDERATION_ROUTE_CSS_FILE,
} from '../cloudflare/federation';
import type { CloudflarePublication } from '../cloudflare/publication';
import { isRecord } from '../cloudflare/utils';
import { nodeFederationRouteCss } from '../deploy-output/node-federation';
import type {
  FrameworkClassification,
  FrameworkProfile,
} from './framework-classification';
import { fileDigest, readJson } from './framework-files';
import type {
  MicroVerticalReleaseIdentity,
  ReleaseEnvelope,
  StaticReleaseMode,
} from './types';

const privateFiles = new Set([
  ROUTE_SPEC_FILE,
  ROUTE_MANIFEST_FILE,
  RENDERER_BUILD_FILE,
  LOADABLE_STATS_FILE,
  'modern.config.json',
  'nestedroutes.json',
  'mf-stats.json',
  '@mf-types.zip',
]);

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`[ultramodern-release-envelope] ${message}`);
}

export function assertPrivacy(
  paths: Set<string>,
  mode: StaticReleaseMode,
  producer: boolean,
) {
  for (const file of paths) {
    if (!file.toLowerCase().startsWith('public/')) continue;
    const name = file
      .slice('public/'.length)
      .toLowerCase()
      .replace(/\.(?:br|gz|zst)$/u, '');
    check(
      !privateFiles.has(name) &&
        !/^(?:release|server|worker|bundles|@mf-types)(?:\/|$)/u.test(name) &&
        !/(?:^|\/)\.env(?:\.|$)/u.test(name) &&
        !(
          (mode === 'node' || !producer) &&
          [
            MODULE_FEDERATION_MANIFEST_FILE,
            'remoteentry.js',
            FEDERATION_ROUTE_CSS_FILE,
          ].includes(name)
        ),
      `Private release input cannot be served from ${file}.`,
    );
  }
}

async function assertRouteCss(
  root: string,
  paths: Set<string>,
  mode: StaticReleaseMode,
  producer: boolean,
) {
  const node = mode === 'node';
  const output = node
    ? FEDERATION_ROUTE_CSS_FILE
    : `public/${FEDERATION_ROUTE_CSS_FILE}`;
  let expected: string | undefined;
  if (node) expected = await nodeFederationRouteCss(root);
  else if (producer && paths.has(`server/${ROUTE_MANIFEST_FILE}`)) {
    const styles = createFederationRouteCss(
      await readJson(path.join(root, 'server', ROUTE_MANIFEST_FILE)),
    );
    if (styles.css.length) expected = JSON.stringify(styles);
  }
  const actual = paths.has(output)
    ? await fs.readFile(path.join(root, output), 'utf8')
    : undefined;
  check(
    expected === actual,
    `${output} does not match the federation CSS projection of the private route manifest.`,
  );
}

function assertWrangler(
  config: unknown,
  mode: 'worker' | 'assets-only',
  paths: Set<string>,
) {
  check(isRecord(config), 'Invalid wrangler.json.');
  const env = config['env'];
  check(env === undefined || isRecord(env), 'Invalid wrangler.json env.');
  for (const configuration of [config, ...Object.values(env ?? {})]) {
    check(isRecord(configuration), 'Invalid wrangler.json environment.');
    const main = Object.hasOwn(configuration, 'main')
      ? configuration['main']
      : config['main'];
    const assets = Object.hasOwn(configuration, 'assets')
      ? configuration['assets']
      : config['assets'];
    check(
      isRecord(assets) && assets['directory'] === './public',
      'wrangler.json assets.directory must be ./public.',
    );
    if (mode === 'worker') {
      check(
        main === WORKER_ENTRY &&
          assets['binding'] === ASSETS_BINDING &&
          assets['run_worker_first'] === true,
        `Worker wrangler.json requires main ${WORKER_ENTRY}, ASSETS binding and run_worker_first: true.`,
      );
    } else {
      check(
        main === undefined &&
          !Object.hasOwn(assets, 'binding') &&
          !Object.hasOwn(assets, 'run_worker_first') &&
          assets['html_handling'] === 'auto-trailing-slash' &&
          (assets['not_found_handling'] === 'none' ||
            (assets['not_found_handling'] === '404-page' &&
              paths.has('public/404.html'))),
        'Invalid assets-only wrangler.json: no Worker main or binding, auto-trailing-slash HTML and a verified 404 policy are required.',
      );
    }
  }
}

async function assertWorkerManifest(
  root: string,
  paths: Set<string>,
  manifest: unknown,
  routes: Record<string, unknown>[],
  identity: MicroVerticalReleaseIdentity,
  staticOnly: boolean,
) {
  check(isRecord(manifest), 'Invalid Cloudflare Worker manifest.');
  const unit = manifest['deliveryUnit'];
  check(
    isRecord(unit) &&
      unit['unitId'] === identity.unitId &&
      unit['buildMarker'] === identity.buildMarker &&
      unit['sourceRevision'] === identity.sourceRevision,
    'Cloudflare Worker manifest deliveryUnit must match the release identity.',
  );
  const spec = manifest['routeSpec'];
  check(
    isRecord(spec) &&
      spec['file'] === ROUTE_SPEC_OUTPUT &&
      Array.isArray(spec['routes']) &&
      spec['routes'].length === routes.length,
    'Cloudflare Worker manifest routeSpec must match the private route.json.',
  );
  const html: Record<string, string> = {};
  for (const [index, route] of routes.entries()) {
    const actual: unknown = spec['routes'][index];
    check(
      isRecord(actual) &&
        ['urlPath', 'entryName', 'entryPath', 'worker'].every(
          key => route[key] === actual[key],
        ) &&
        ['isSSG', 'isSSR', 'isSPA'].every(
          key => (route[key] === true) === (actual[key] === true),
        ) &&
        actual['workerExists'] === Boolean(route['worker']) &&
        (actual['routeDataWorker'] === undefined ||
          (!staticOnly &&
            route['isSSR'] === true &&
            typeof actual['routeDataWorker'] === 'string' &&
            actual['routeDataWorker'].startsWith('worker/') &&
            paths.has(actual['routeDataWorker']))),
      `Cloudflare Worker manifest route ${index} does not match the private route.json.`,
    );
    const template = route['entryPath'];
    if (
      route['worker'] &&
      typeof template === 'string' &&
      paths.has(`server/${template}`)
    )
      html[template] = await fs.readFile(
        path.join(root, 'server', template),
        'utf8',
      );
  }
  // The Worker embeds rendering data in addition to the staged private files.
  // A stale copy would otherwise survive all of the file-to-file checks.
  const resources = manifest['resources'];
  const input = (file: string) =>
    paths.has(file) ? readJson(path.join(root, file)) : undefined;
  const federation = await input(
    paths.has(`public/${MODULE_FEDERATION_MANIFEST_FILE}`)
      ? `public/${MODULE_FEDERATION_MANIFEST_FILE}`
      : `server/${MODULE_FEDERATION_MANIFEST_FILE}`,
  );
  check(
    isRecord(resources) &&
      isDeepStrictEqual(resources['html'], html) &&
      resources['routeManifest'] ===
        JSON.stringify(await input(`server/${ROUTE_MANIFEST_FILE}`)) &&
      resources['loadableStats'] ===
        JSON.stringify(await input(`server/${LOADABLE_STATS_FILE}`)) &&
      resources['federationRemotes'] ===
        JSON.stringify(
          isRecord(federation) ? federation['remotes'] : undefined,
        ),
    'Cloudflare Worker resources do not match the staged renderer inputs.',
  );
  const renderer = await input(`server/${RENDERER_BUILD_FILE}`);
  check(
    isDeepStrictEqual(
      manifest['rendererIdentities'],
      isRecord(renderer) ? renderer['entries'] : undefined,
    ),
    'Cloudflare Worker renderer identities do not match renderer-build.json.',
  );
  check(
    !staticOnly || manifest['bff'] === undefined,
    'Static Worker manifest must not declare API/BFF dispatch.',
  );
}

export async function assertDeploymentLayout({
  root,
  paths,
  mode,
  identity,
  staticOnly,
  producer,
  routes,
}: {
  root: string;
  paths: Set<string>;
  mode: StaticReleaseMode;
  identity: MicroVerticalReleaseIdentity;
  staticOnly: boolean;
  producer: boolean;
  routes: Record<string, unknown>[];
}) {
  const required =
    mode === 'node' ? ['index.js', 'package.json'] : [WRANGLER_CONFIG_FILE];
  if (mode === 'worker') {
    required.push(WORKER_ENTRY, WORKER_MANIFEST, 'package.json');
    if (!staticOnly && routes.some(route => route['worker']))
      required.push('worker/package.json');
  }
  for (const file of required)
    check(
      paths.has(file) && (await fs.lstat(path.join(root, file))).size > 0,
      `final ${mode === 'node' ? 'Node' : 'Cloudflare'} staging is missing ${file} or it is empty.`,
    );
  await assertRouteCss(root, paths, mode, producer);
  if (mode === 'node') return;
  assertWrangler(
    await readJson(path.join(root, WRANGLER_CONFIG_FILE)),
    mode,
    paths,
  );
  if (mode === 'assets-only')
    check(
      !paths.has(WORKER_ENTRY) &&
        !paths.has(WORKER_MANIFEST) &&
        ![...paths].some(file => file.startsWith('worker/')),
      'Cloudflare assets-only staging must not contain a Worker entry, manifest, package or bundle.',
    );
  else
    await assertWorkerManifest(
      root,
      paths,
      await readJson(path.join(root, WORKER_MANIFEST)),
      routes,
      identity,
      staticOnly,
    );
}

/** Before writing even the staged carrier metadata, establish a one-to-one
 * projection of the protected build inputs. Provider-generated entry points
 * and authored public data are not copies of compiled application bytes. */
export async function assertStagedBindings({
  root,
  source,
  profile,
  build,
  staged,
  publication,
}: {
  root: string;
  source: ReleaseEnvelope;
  profile: FrameworkProfile;
  build: FrameworkClassification;
  staged: FrameworkClassification;
  publication?: CloudflarePublication;
}) {
  const artifacts = new Map(
    source.artifacts.map(file => [file.logicalPath, file]),
  );
  const expected = new Map(build.bindings);
  const published = new Map(
    publication?.files.map(file => [file.logicalPath, file]),
  );
  if (publication) {
    check(
      publication.mode === profile.mode &&
        publication.files.length === published.size,
      'Cloudflare publication mode or file mapping differs from the release.',
    );
    for (const [file, input] of published) {
      check(
        staged.runtimes.has(file) &&
          (await fileDigest(root, file)).sha256 === input.sha256,
        `Cloudflare publication mismatch: ${file}.`,
      );
      if (
        input.kind !== 'declared' &&
        input.kind !== 'federation-css' &&
        artifacts.has(input.sourcePath)
      ) {
        check(
          !expected.has(file) || expected.get(file) === input.sourcePath,
          `Cloudflare publication substituted ${input.sourcePath} for ${file}.`,
        );
        expected.set(file, input.sourcePath);
      }
    }
    for (const file of staged.runtimes.keys())
      if (
        file.startsWith('public/') &&
        !(profile.mode === 'assets-only' && file === 'public/_headers')
      )
        check(
          published.has(file),
          `Unexpected Cloudflare public asset ${file}.`,
        );
  }
  for (const [file, original] of build.bindings) {
    check(
      staged.bindings.has(file),
      `Missing staged release input ${file} for ${original}.`,
    );
    if (publication && !file.startsWith('worker/')) {
      const input = published.get(file);
      check(
        input?.sourcePath === original &&
          input.kind !== 'declared' &&
          input.kind !== 'federation-css',
        `Cloudflare publication must map ${original} to ${file}.`,
      );
    }
  }
  for (const file of staged.bindings.keys())
    check(build.bindings.has(file), `Unexpected staged release input ${file}.`);
  for (const [file, original] of expected) {
    const artifact = artifacts.get(original);
    check(
      artifact?.kind === 'file' &&
        (await fileDigest(root, file)).sha256 === artifact.sha256,
      `Staged artifact "${file}" digest does not match build input "${original}".`,
    );
  }
  const compiled = new Set(build.clientExecution);
  const projected = [...build.bindings]
    .filter(([, original]) => compiled.has(original))
    .map(([file]) => file);
  check(
    isDeepStrictEqual(new Set(projected), new Set(staged.clientExecution)),
    'Staged browser execution does not match the build.',
  );
}
