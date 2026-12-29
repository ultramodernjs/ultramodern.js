import { isDeepStrictEqual } from 'node:util';
import { fs, upath as path } from '@modern-js/utils';
import {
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
import { createCloudflareOutputPlan } from '../cloudflare-output-plan';
import type { CloudflareOutputVerifierIssue } from '../cloudflare-output-verifier/issues';
import { verifyWranglerOutput } from '../cloudflare-output-verifier/wrangler';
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
  if (!Boolean(condition))
    throw new Error(`[ultramodern-release-envelope] ${message}`);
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

function assertRouteCss(
  root: string,
  paths: Set<string>,
  mode: StaticReleaseMode,
  producer: boolean,
) {
  const node = mode === 'node';
  const output = node
    ? FEDERATION_ROUTE_CSS_FILE
    : `public/${FEDERATION_ROUTE_CSS_FILE}`;
  const project = () => {
    if (node) return nodeFederationRouteCss(root);
    if (!producer || !paths.has(`server/${ROUTE_MANIFEST_FILE}`))
      return undefined;
    return readJson(path.join(root, 'server', ROUTE_MANIFEST_FILE)).then(
      manifest => {
        const styles = createFederationRouteCss(manifest);
        return styles.css.length === 0 ? undefined : JSON.stringify(styles);
      },
    );
  };
  return Promise.all([
    project(),
    paths.has(output)
      ? fs.promises.readFile(path.join(root, output), 'utf8')
      : undefined,
  ]).then(([expected, actual]) => {
    check(
      expected === actual,
      `${output} does not match the federation CSS projection of the private route manifest.`,
    );
  });
}

function assertWorkerManifest(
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
  const templates = new Set<string>();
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
      Boolean(route['worker']) &&
      typeof template === 'string' &&
      paths.has(`server/${template}`)
    )
      templates.add(template);
  }
  // The Worker embeds rendering data in addition to the staged private files.
  // A stale copy would otherwise survive all of the file-to-file checks.
  const resources = manifest['resources'];
  const input = (file: string) =>
    paths.has(file) ? readJson(path.join(root, file)) : undefined;
  return Promise.all([
    Array.fromAsync(templates, template =>
      fs.promises
        .readFile(path.join(root, 'server', template), 'utf8')
        .then(text => [template, text] as const),
    ),
    input(
      paths.has(`public/${MODULE_FEDERATION_MANIFEST_FILE}`)
        ? `public/${MODULE_FEDERATION_MANIFEST_FILE}`
        : `server/${MODULE_FEDERATION_MANIFEST_FILE}`,
    ),
    input(`server/${ROUTE_MANIFEST_FILE}`),
    input(`server/${LOADABLE_STATS_FILE}`),
    input(`server/${RENDERER_BUILD_FILE}`),
  ]).then(
    ([templatesByPath, federation, routeManifest, loadableStats, renderer]) => {
      const html = Object.fromEntries(templatesByPath);
      check(
        isRecord(resources) &&
          isDeepStrictEqual(resources['html'], html) &&
          resources['routeManifest'] === JSON.stringify(routeManifest) &&
          resources['loadableStats'] === JSON.stringify(loadableStats) &&
          resources['federationRemotes'] ===
            JSON.stringify(
              isRecord(federation) ? federation['remotes'] : undefined,
            ),
        'Cloudflare Worker resources do not match the staged renderer inputs.',
      );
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
    },
  );
}

export function assertDeploymentLayout({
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
  return Array.fromAsync(required, file => {
    const message = `final ${mode === 'node' ? 'Node' : 'Cloudflare'} staging is missing ${file} or it is empty.`;
    check(paths.has(file), message);
    return fs.promises
      .lstat(path.join(root, file))
      .then(stat => check(stat.size > 0, message));
  })
    .then(() => assertRouteCss(root, paths, mode, producer))
    .then(() => {
      if (mode === 'node') return;
      const issues: CloudflareOutputVerifierIssue[] = [];
      return verifyWranglerOutput(
        issues,
        createCloudflareOutputPlan(root, mode),
      ).then(() => {
        check(
          issues.length === 0,
          issues.map(issue => issue.message).join(' '),
        );
        if (mode === 'assets-only') {
          check(
            !paths.has('package.json') &&
              !paths.has(WORKER_ENTRY) &&
              !paths.has(WORKER_MANIFEST) &&
              ![...paths].some(file => file.startsWith('worker/')),
            'Cloudflare assets-only staging must not contain a Worker entry, manifest, package or bundle.',
          );
          return undefined;
        }
        return readJson(path.join(root, WORKER_MANIFEST)).then(manifest =>
          assertWorkerManifest(
            root,
            paths,
            manifest,
            routes,
            identity,
            staticOnly,
          ),
        );
      });
    });
}

/** Before writing even the staged carrier metadata, establish a one-to-one
 * projection of the protected build inputs. Provider-generated entry points
 * and authored public data are not copies of compiled application bytes. */
export function assertStagedBindings({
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
  if (publication !== undefined) {
    check(
      publication.mode === profile.mode &&
        publication.files.length === published.size,
      'Cloudflare publication mode or file mapping differs from the release.',
    );
    for (const [file, input] of published) {
      check(
        staged.runtimes.has(file),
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
    if (publication !== undefined && !file.startsWith('worker/')) {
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
  const compiled = new Set(build.clientExecution);
  const projected = [...build.bindings]
    .filter(([, original]) => compiled.has(original))
    .map(([file]) => file);
  check(
    isDeepStrictEqual(new Set(projected), new Set(staged.clientExecution)),
    'Staged browser execution does not match the build.',
  );
  // A file can be both a publication and a build binding. Compare the same
  // staged bytes with both sources, without hashing the entire site twice.
  const files = new Set([...published.keys(), ...expected.keys()]);
  return Array.fromAsync(files, file =>
    fileDigest(root, file).then(({ sha256 }) => {
      const input = published.get(file);
      if (input !== undefined)
        check(
          sha256 === input.sha256,
          `Cloudflare publication mismatch: ${file}.`,
        );
      const original = expected.get(file);
      if (original === undefined) return;
      const artifact = artifacts.get(original);
      check(
        artifact?.kind === 'file' && sha256 === artifact.sha256,
        `Staged artifact "${file}" digest does not match build input "${original}".`,
      );
    }),
  ).then(() => undefined);
}
