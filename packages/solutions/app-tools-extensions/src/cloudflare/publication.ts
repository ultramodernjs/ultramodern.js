import {
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  ULTRAMODERN_BUILD_ARTIFACT_FILE,
} from '@modern-js/backend-federation-contracts';
import { fs, upath } from '@modern-js/utils';
import {
  CLOUDFLARE_PUBLIC_ASSET_SCOPE,
  listDeclaredPublicAssetFiles,
} from '../deploy-output/public-assets';
import {
  readStaticDocuments,
  staticDocumentPath,
} from '../deploy-output/static-documents';
import { resolveBrowserFederationDemand } from '../module-federation-config/demand';
import { sha256 as digest } from '../release-envelope/canonical';
import { readJson } from '../release-envelope/framework-files';
import { getCloudflarePublicAssets } from './artifacts';
import {
  collectBrowserAssets,
  collectBrowserVariants,
  uncompressedPath,
} from './browser-assets';
import {
  BFF_EFFECT_WORKER_ENTRY,
  DEFAULT_SERVER_ONLY_PUBLIC_ASSET_EXCLUDES,
  LOADABLE_STATS_FILE,
  MODULE_FEDERATION_MANIFEST_FILE,
  PUBLIC_ASSETS_DIRECTORY,
  RENDERER_BUILD_FILE,
  ROUTE_MANIFEST_FILE,
  ROUTE_SPEC_FILE,
  SERVER_BUNDLE_DIRECTORY,
  SERVER_OUTPUT_DIRECTORY,
  WORKER_BUNDLE_DIRECTORY,
} from './constants';
import { resolveTopologyApp } from './delivery-unit';
import {
  createFederationRouteCss,
  FEDERATION_ROUTE_CSS_FILE,
} from './federation';
import type { CloudflarePublicationMode } from './mode';
import { NATIVE_RENDERER_WORKER_RESOURCES_FILE } from './native-renderer';
import type { CloudflareAppContext, CloudflareModernConfig } from './types';
import { isRecord, normalizeRelativePath } from './utils';

export interface CloudflarePublicationFile {
  /** Relative to dist, except for app-root deploy.worker.publicAssets. */
  sourcePath: string;
  logicalPath: string;
  kind:
    | 'private'
    | 'document'
    | 'browser'
    | 'public'
    | 'declared'
    | 'federation'
    | 'federation-css'
    | 'delivery';
  sha256: string;
}
export interface CloudflarePublication {
  mode: CloudflarePublicationMode;
  files: CloudflarePublicationFile[];
  declaredPublicAssets: string[];
}
interface PublicationOptions {
  appContext: CloudflareAppContext;
  modernConfig: CloudflareModernConfig;
  mode: CloudflarePublicationMode;
}

type Source = Omit<CloudflarePublicationFile, 'sha256'> & {
  projection?: string;
};
export const cloudflarePrivatePath = (sourcePath: string) =>
  `${SERVER_OUTPUT_DIRECTORY}/${sourcePath}`;
const publicPath = (file: string) => `${PUBLIC_ASSETS_DIRECTORY}/${file}`;
const pathKey = (file: string) => file.normalize('NFC').toLowerCase();
const path = process.platform === 'win32' ? upath.win32 : upath.posix;

const metadata = new Set([
  '_headers',
  '_redirects',
  '_routes.json',
  'robots.txt',
  'favicon.ico',
  'icon.png',
  'sitemap.xml',
  'manifest.webmanifest',
]);
const privateInputs = [
  ROUTE_SPEC_FILE,
  ROUTE_MANIFEST_FILE,
  RENDERER_BUILD_FILE,
];
const workerInputs = [
  LOADABLE_STATS_FILE,
  NATIVE_RENDERER_WORKER_RESOURCES_FILE,
];
const backendEndpoints = [
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
];

// A public source directory can provide arbitrary file types, but cannot take
// ownership of the framework's private namespaces or generated endpoints.
const reserved = new Set(
  [
    ...privateInputs,
    ...workerInputs,
    ...backendEndpoints,
    ULTRAMODERN_BUILD_ARTIFACT_FILE,
    MODULE_FEDERATION_MANIFEST_FILE,
    FEDERATION_ROUTE_CSS_FILE,
    'remoteEntry.js',
    'mf-stats.json',
    '@mf-types.zip',
    'nestedRoutes.json',
    'modern.config.json',
  ].map(pathKey),
);
const privateDirectories = [
  SERVER_OUTPUT_DIRECTORY,
  WORKER_BUNDLE_DIRECTORY,
  SERVER_BUNDLE_DIRECTORY,
  'release',
  '@mf-types',
];
const within = (file: string, dir: string) =>
  file === dir || file.startsWith(`${dir}/`);
const isPrivate = (file: string) =>
  privateDirectories.some(dir => within(file.toLowerCase(), dir)) ||
  /(?:^|\/)\.env(?:\.|$)/iu.test(file);
const isReserved = (file: string) =>
  isPrivate(file) || reserved.has(pathKey(uncompressedPath(file)));

function listFiles(root: string) {
  return fs.promises
    .lstat(root)
    .then(stat => {
      if (!stat.isDirectory())
        throw new Error(`Expected a real directory at ${root}`);
      return fs.promises.readdir(root, {
        recursive: true,
        withFileTypes: true,
      });
    })
    .then(entries => {
      const files = new Set<string>();
      for (const entry of entries) {
        if (entry.isDirectory()) continue;
        const relative = path
          .relative(root, path.join(entry.parentPath, entry.name))
          .split(path.sep)
          .join('/');
        if (!entry.isFile() || relative.includes('\\'))
          throw new Error(
            `Expected a regular file, not a link or special file: ${relative}`,
          );
        files.add(relative);
      }
      return files;
    });
}

// Never write through an existing directory link. Validate parents in order,
// before mkdir can create a child outside the staging directory.
function publicationDirectories(root: string, create: boolean) {
  const checked = new Set<string>();
  const visit = (directory: string) => {
    if (checked.has(directory)) return;
    const ready = create
      ? fs.promises.mkdir(directory, { recursive: true })
      : Promise.resolve();
    return ready
      .then(() => fs.promises.lstat(directory))
      .then(stat => {
        if (!stat.isDirectory())
          throw new Error(
            `Unsafe Cloudflare publication directory ${directory}`,
          );
        checked.add(directory);
      });
  };
  return (relative: string) => {
    let directory = root;
    return Array.fromAsync(['', ...relative.split('/')], part => {
      directory = path.join(directory, part);
      return visit(directory);
    });
  };
}

/** Only an authored file may supersede a generated browser asset. Never
 * shadow a finalized document, an identity endpoint or a private input. */
function canReplace(previous: Source, next: Source) {
  if (previous.logicalPath !== next.logicalPath) return false;
  if (previous.sourcePath === next.sourcePath && previous.kind === next.kind)
    return true;
  if (previous.kind === 'browser')
    return next.kind === 'public' || next.kind === 'declared';
  return (
    previous.kind === 'public' &&
    (next.kind === 'declared' ||
      (next.kind === 'public' && next.sourcePath.startsWith('public/')))
  );
}

function createInventory({
  appContext: { appDirectory, distDirectory },
  modernConfig,
}: PublicationOptions) {
  const sources = new Map<string, Source>();
  const exclude = (modernConfig.deploy?.worker?.publicAssetExcludes ?? []).map(
    value => normalizeRelativePath(value, 'deploy.worker.publicAssetExcludes'),
  );
  const serverDirectories = Array.fromAsync(
    DEFAULT_SERVER_ONLY_PUBLIC_ASSET_EXCLUDES,
    directory =>
      fs.promises
        .stat(path.join(appDirectory, directory), { throwIfNoEntry: false })
        .then(stat => {
          if (stat?.isDirectory() === true) exclude.push(directory);
        }),
  );
  return Promise.all([listFiles(distDirectory), serverDirectories]).then(
    ([files]) => {
      const add = (
        kind: Source['kind'],
        sourcePath: string,
        logicalPath = publicPath(sourcePath),
        projection?: string,
      ) => {
        if (!files.has(sourcePath) && kind !== 'declared')
          throw new Error(`Missing Cloudflare ${kind} input ${sourcePath}`);
        const key = pathKey(logicalPath);
        const previous = sources.get(key);
        const next = {
          sourcePath,
          logicalPath,
          kind,
          ...(projection === undefined ? {} : { projection }),
        };
        if (previous !== undefined && !canReplace(previous, next))
          throw new Error(
            `Conflicting Cloudflare publication paths: ${previous.sourcePath} and ${sourcePath} → ${logicalPath}`,
          );
        sources.set(key, next);
      };
      const addPrivate = (file: string) => {
        if (files.has(file)) add('private', file, cloudflarePrivatePath(file));
      };
      const read = (file: string) =>
        files.has(file) ? readJson(path.join(distDirectory, file)) : undefined;
      return {
        files,
        sources,
        add,
        addPrivate,
        read,
        exclude: (file: string) => exclude.push(file),
        excluded: (file: string) =>
          exclude.some(prefix => within(file, prefix)),
      };
    },
  );
}
type Inventory = Awaited<ReturnType<typeof createInventory>>;

function selectFederation(
  { add, addPrivate, files, exclude, excluded }: Inventory,
  appResolution: Awaited<ReturnType<typeof resolveTopologyApp>>,
  routeManifest: unknown,
  federation: unknown,
) {
  const manifest = isRecord(federation) ? federation : undefined;
  const app = appResolution?.app;
  const demand = resolveBrowserFederationDemand({
    ...(app !== undefined ? { app } : {}),
    config: { exposes: manifest?.['exposes'], remotes: manifest?.['remotes'] },
  });
  const meta = manifest?.['metaData'];
  const entry = isRecord(meta) && meta['remoteEntry'];
  const explicit =
    isRecord(entry) && typeof entry['name'] === 'string' ? entry['name'] : '';
  const directory =
    isRecord(entry) && typeof entry['path'] === 'string' ? entry['path'] : '';
  const name = path.posix.normalize(
    normalizeRelativePath(
      explicit !== ''
        ? `${directory !== '' ? `${directory}/` : ''}${explicit}`
        : 'remoteEntry.js',
      'mf-manifest.json remoteEntry',
    ),
  );
  if (!demand.producer) {
    // A configured container can live under the normal JS chunk directory.
    // It isn't a browser endpoint when the application exposes nothing.
    if (explicit !== '') exclude(name);
    if (manifest !== undefined) addPrivate(MODULE_FEDERATION_MANIFEST_FILE);
    return demand.consumer ? manifest : undefined;
  }
  add('federation', MODULE_FEDERATION_MANIFEST_FILE);
  if (explicit !== '' || files.has(name)) {
    if (isPrivate(name) || excluded(name) || !/\.[cm]?js$/u.test(name))
      throw new Error(`Invalid browser remote entry ${name}`);
    add('federation', name);
  }
  const styles = createFederationRouteCss(routeManifest);
  if (styles.css.length > 0) {
    add(
      'federation-css',
      ROUTE_MANIFEST_FILE,
      publicPath(FEDERATION_ROUTE_CSS_FILE),
      JSON.stringify(styles),
    );
  }
  return manifest;
}

function selectBrowserFiles(
  inventory: Inventory,
  {
    appContext: { appDirectory, distDirectory },
    modernConfig,
    mode,
  }: PublicationOptions,
) {
  const { files, sources, add, addPrivate, read, excluded } = inventory;
  return Promise.all([
    readStaticDocuments(distDirectory),
    read(ROUTE_SPEC_FILE),
    read(ROUTE_MANIFEST_FILE),
    read(NATIVE_RENDERER_WORKER_RESOURCES_FILE),
    read(MODULE_FEDERATION_MANIFEST_FILE),
    resolveTopologyApp(appDirectory),
  ])
    .then(([evidence, spec, routeManifest, nativeRenderer, manifest, app]) => {
      if (mode === 'assets-only' && evidence?.complete !== true)
        throw new Error(
          'Cloudflare assets-only requires complete static document evidence.',
        );
      const documents = new Set<string>();
      for (const doc of evidence?.documents ?? []) {
        const output = staticDocumentPath(doc, mode);
        if (
          isPrivate(doc.entryPath) ||
          isPrivate(output.slice(PUBLIC_ASSETS_DIRECTORY.length + 1)) ||
          excluded(doc.entryPath)
        )
          throw new Error(
            `Cloudflare document uses a private or excluded path: ${doc.entryPath}`,
          );
        add('document', doc.entryPath, output);
        documents.add(doc.entryPath);
      }
      const routes =
        isRecord(spec) && Array.isArray(spec['routes'])
          ? spec['routes'].filter(isRecord)
          : [];
      for (const route of routes) {
        const file = route['entryPath'];
        if (
          route['isSSG'] === true ||
          typeof file !== 'string' ||
          !/\.html?$/iu.test(file) ||
          !files.has(file) ||
          route['entryName'] === undefined
        )
          continue;
        if (isPrivate(file))
          throw new Error(
            `Cloudflare route uses a private template path: ${file}`,
          );
        if (Boolean(route['worker'])) addPrivate(file);
        else if (!excluded(file)) add('document', file);
        documents.add(file);
      }
      const federation = selectFederation(
        inventory,
        app,
        routeManifest,
        manifest,
      );
      return collectBrowserAssets({
        files,
        distDirectory,
        config: modernConfig,
        documents: [...documents],
        routeManifest,
        nativeRenderer,
        federation,
        scripts:
          Boolean(federation) ||
          evidence?.complete !== true ||
          evidence.documents.some(doc => doc.hydrate),
      });
    })
    .then(assets => {
      for (const file of assets) {
        if (
          file.startsWith('public/') ||
          excluded(file) ||
          isReserved(file) ||
          sources.get(pathKey(publicPath(file)))?.kind === 'federation'
        )
          continue;
        add('browser', file);
      }
    });
}

function selectAuthoredFiles(
  { files, sources, add, excluded }: Inventory,
  {
    appContext: { appDirectory, distDirectory },
    modernConfig,
  }: PublicationOptions,
) {
  const configured = modernConfig.server?.publicDir;
  const publicDirs = ['upload', '.well-known'];
  for (const dir of typeof configured === 'string'
    ? [configured]
    : (configured ?? [])) {
    if (dir === '') continue;
    const absolute = path.resolve(appDirectory, dir);
    const relative = path.relative(appDirectory, absolute);
    publicDirs.push(
      normalizeRelativePath(
        relative || path.basename(absolute),
        'server.publicDir',
      ),
    );
  }
  const protectedInputs = new Set(
    [...sources.values()]
      .filter(source => source.kind === 'private' || source.kind === 'document')
      .map(source => source.sourcePath),
  );
  for (const file of files) {
    if (protectedInputs.has(file)) continue;
    const flattened = file.startsWith('public/');
    if (
      !flattened &&
      !metadata.has(file) &&
      !publicDirs.some(dir => within(file, dir))
    )
      continue;
    const destination = flattened ? file.slice('public/'.length) : file;
    if (isReserved(destination) || excluded(file) || excluded(destination))
      continue;
    if (
      flattened &&
      protectedInputs.has(destination) &&
      sources.has(pathKey(cloudflarePrivatePath(destination)))
    )
      continue;
    add('public', file, publicPath(destination));
  }
  const declaredPublicAssets: string[] = [];
  return listDeclaredPublicAssetFiles(
    appDirectory,
    getCloudflarePublicAssets(modernConfig),
    CLOUDFLARE_PUBLIC_ASSET_SCOPE,
  ).then(declared => {
    for (const { sourcePath, logicalPath } of declared) {
      const destination = logicalPath.slice(PUBLIC_ASSETS_DIRECTORY.length + 1);
      const distSource = path
        .relative(distDirectory, path.join(appDirectory, sourcePath))
        .split(path.sep)
        .join('/');
      if (
        isReserved(destination) ||
        protectedInputs.has(distSource) ||
        isReserved(distSource)
      )
        throw new Error(
          `deploy.worker.publicAssets cannot replace or publish a reserved path: ${sourcePath} → ${logicalPath}`,
        );
      if (!sources.has(pathKey(logicalPath)))
        declaredPublicAssets.push(logicalPath);
      add('declared', sourcePath, logicalPath);
    }
    return declaredPublicAssets.sort();
  });
}

function selectBuildFiles(inventory: Inventory, options: PublicationOptions) {
  const {
    appContext: { apiOnly },
    modernConfig,
    mode,
  } = options;
  const { files, add, addPrivate } = inventory;
  for (const file of privateInputs) addPrivate(file);
  if (mode === 'worker') for (const file of workerInputs) addPrivate(file);
  if (files.has(ULTRAMODERN_BUILD_ARTIFACT_FILE))
    add('delivery', ULTRAMODERN_BUILD_ARTIFACT_FILE);
  if (
    apiOnly ||
    modernConfig.bff !== undefined ||
    files.has(BFF_EFFECT_WORKER_ENTRY)
  ) {
    for (const file of backendEndpoints)
      if (files.has(file)) add('delivery', file);
  }
  if (!apiOnly) return selectBrowserFiles(inventory, options);
  if (mode === 'assets-only')
    throw new Error('Cloudflare assets-only cannot publish an API-only build.');
  return undefined;
}

function selectVariants(
  { files, sources, add, excluded }: Inventory,
  distDirectory: string,
) {
  const carriers = new Set(
    [...sources.values()]
      .filter(
        file =>
          ['browser', 'federation', 'document'].includes(file.kind) &&
          file.logicalPath === publicPath(file.sourcePath),
      )
      .map(file => file.sourcePath),
  );
  return collectBrowserVariants(distDirectory, files, carriers).then(
    variants => {
      for (const file of variants) {
        if (
          !isPrivate(file) &&
          !file.startsWith('public/') &&
          !excluded(file) &&
          !sources.has(pathKey(publicPath(file)))
        )
          add('browser', file);
      }
    },
  );
}

/** Plan the complete projection before writing. There is no second copy of
 * dist/public that could re-introduce a private input or replace a document. */
export function stageCloudflarePublication(
  options: PublicationOptions & { outputDirectory: string },
): Promise<CloudflarePublication> {
  const {
    appContext: { appDirectory, distDirectory },
    outputDirectory,
    mode,
  } = options;
  const ensureDirectory = publicationDirectories(outputDirectory, true);
  const write = ({ projection, ...file }: Source) => {
    const root = file.kind === 'declared' ? appDirectory : distDirectory;
    const destination = path.join(outputDirectory, file.logicalPath);
    return ensureDirectory(path.posix.dirname(file.logicalPath))
      .then<string | Uint8Array>(
        () =>
          projection ?? fs.promises.readFile(path.join(root, file.sourcePath)),
      )
      .then(data =>
        fs.promises
          .writeFile(destination, data, { flag: 'wx' })
          .then(() => ({ ...file, sha256: digest(data) })),
      );
  };
  return createInventory(options).then(inventory => {
    const writeFiles = (declaredPublicAssets: string[]) => {
      const entries = [...inventory.sources.values()].sort((a, b) =>
        a.logicalPath.localeCompare(b.logicalPath),
      );
      return ensureDirectory(PUBLIC_ASSETS_DIRECTORY)
        .then(() => Array.fromAsync(entries, write))
        .then(files => ({ mode, files, declaredPublicAssets }));
    };
    return Promise.try(selectBuildFiles, inventory, options)
      .then(() => selectAuthoredFiles(inventory, options))
      .then(declared =>
        selectVariants(inventory, distDirectory).then(() =>
          writeFiles(declared),
        ),
      );
  });
}

/** Verify the exact public tree, plus the private inputs used for rendering
 * and release verification. Additional private Worker output is not an asset. */
export function verifyCloudflarePublication({
  outputDirectory,
  publication,
  headers,
}: {
  outputDirectory: string;
  publication: CloudflarePublication;
  headers?: string;
}) {
  const expected = new Map(
    publication.files.map(file => [file.logicalPath, file.sha256]),
  );
  if (headers !== undefined)
    expected.set(publicPath('_headers'), digest(headers));
  const checkDirectory = publicationDirectories(outputDirectory, false);
  const verify = ([file, hash]: [string, string]) => {
    const target = path.join(outputDirectory, file);
    return checkDirectory(path.posix.dirname(file))
      .then(() => fs.promises.lstat(target))
      .then(stat => (stat.isFile() ? fs.promises.readFile(target) : undefined))
      .then(data => {
        if (data === undefined || digest(data) !== hash)
          throw new Error(`Cloudflare publication mismatch: ${file}`);
      });
  };
  return listFiles(path.join(outputDirectory, PUBLIC_ASSETS_DIRECTORY))
    .then(files => {
      for (const file of files)
        if (!expected.has(publicPath(file)))
          throw new Error(`Unexpected Cloudflare public asset ${file}`);
      return Array.fromAsync(expected, verify);
    })
    .then(() => readStaticDocuments(outputDirectory, publication.mode))
    .then(() => undefined);
}
