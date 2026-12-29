import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  ULTRAMODERN_BUILD_ARTIFACT_FILE,
} from '@modern-js/backend-federation-contracts';
import {
  CLOUDFLARE_PUBLIC_ASSET_SCOPE,
  listDeclaredPublicAssetFiles,
} from '../deploy-output/public-assets';
import {
  readStaticDocuments,
  staticDocumentPath,
} from '../deploy-output/static-documents';
import { resolveBrowserFederationDemand } from '../module-federation-config/demand';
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
const digest = (data: Uint8Array | string) =>
  createHash('sha256').update(data).digest('hex');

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

async function listFiles(root: string) {
  if (!(await fs.lstat(root)).isDirectory())
    throw new Error(`Expected a real directory at ${root}`);
  const files = new Set<string>();
  for (const entry of await fs.readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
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
}

// Never write through an existing directory link. Validate parents in order,
// before mkdir can create a child outside the staging directory.
function publicationDirectories(root: string, create: boolean) {
  const checked = new Set<string>();
  return async (relative: string) => {
    let directory = root;
    for (const part of ['', ...relative.split('/')]) {
      directory = path.join(directory, part);
      if (checked.has(directory)) continue;
      if (create) await fs.mkdir(directory, { recursive: true });
      if (!(await fs.lstat(directory)).isDirectory())
        throw new Error(`Unsafe Cloudflare publication directory ${directory}`);
      checked.add(directory);
    }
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

async function createInventory({
  appContext: { appDirectory, distDirectory },
  modernConfig,
}: PublicationOptions) {
  const files = await listFiles(distDirectory);
  const sources = new Map<string, Source>();
  const exclude = (modernConfig.deploy?.worker?.publicAssetExcludes ?? []).map(
    value => normalizeRelativePath(value, 'deploy.worker.publicAssetExcludes'),
  );
  for (const directory of DEFAULT_SERVER_ONLY_PUBLIC_ASSET_EXCLUDES) {
    const stat = await fs.stat(path.join(appDirectory, directory), {
      throwIfNoEntry: false,
    });
    if (stat?.isDirectory() === true) exclude.push(directory);
  }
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
  const read = async (file: string): Promise<unknown> =>
    files.has(file)
      ? JSON.parse(await fs.readFile(path.join(distDirectory, file), 'utf8'))
      : undefined;
  return {
    files,
    sources,
    add,
    addPrivate,
    read,
    exclude: (file: string) => exclude.push(file),
    excluded: (file: string) => exclude.some(prefix => within(file, prefix)),
  };
}
type Inventory = Awaited<ReturnType<typeof createInventory>>;

async function selectFederation(
  { add, addPrivate, read, files, exclude, excluded }: Inventory,
  appDirectory: string,
  routeManifest: unknown,
) {
  const federation = await read(MODULE_FEDERATION_MANIFEST_FILE);
  const manifest = isRecord(federation) ? federation : undefined;
  const app = (await resolveTopologyApp(appDirectory))?.app;
  const demand = resolveBrowserFederationDemand({
    ...(app !== undefined ? { app } : {}),
    config: { exposes: manifest?.['exposes'], remotes: manifest?.['remotes'] },
  });
  const meta = manifest?.['metaData'];
  const entry = isRecord(meta) && meta['remoteEntry'];
  const explicit =
    isRecord(entry) && typeof entry['name'] === 'string' && entry['name'];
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

async function selectBrowserFiles(
  inventory: Inventory,
  {
    appContext: { appDirectory, distDirectory },
    modernConfig,
    mode,
  }: PublicationOptions,
) {
  const { files, sources, add, addPrivate, read, excluded } = inventory;
  const evidence = await readStaticDocuments(distDirectory);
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
  const spec = await read(ROUTE_SPEC_FILE);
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
      throw new Error(`Cloudflare route uses a private template path: ${file}`);
    if (Boolean(route['worker'])) addPrivate(file);
    else if (!excluded(file)) add('document', file);
    documents.add(file);
  }
  const routeManifest = await read(ROUTE_MANIFEST_FILE);
  const federation = await selectFederation(
    inventory,
    appDirectory,
    routeManifest,
  );
  const assets = await collectBrowserAssets({
    files,
    distDirectory,
    config: modernConfig,
    documents: [...documents],
    routeManifest,
    nativeRenderer: await read(NATIVE_RENDERER_WORKER_RESOURCES_FILE),
    federation,
    scripts:
      Boolean(federation) ||
      evidence?.complete !== true ||
      evidence.documents.some(doc => doc.hydrate),
  });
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
}

async function selectAuthoredFiles(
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
  for (const { sourcePath, logicalPath } of await listDeclaredPublicAssetFiles(
    appDirectory,
    getCloudflarePublicAssets(modernConfig),
    CLOUDFLARE_PUBLIC_ASSET_SCOPE,
  )) {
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
}

/** Plan the complete projection before writing. There is no second copy of
 * dist/public that could re-introduce a private input or replace a document. */
export async function stageCloudflarePublication(
  options: PublicationOptions & { outputDirectory: string },
): Promise<CloudflarePublication> {
  const {
    appContext: { appDirectory, distDirectory, apiOnly },
    modernConfig,
    outputDirectory,
    mode,
  } = options;
  const inventory = await createInventory(options);
  const { files, sources, add, addPrivate, excluded } = inventory;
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
  if (!apiOnly) await selectBrowserFiles(inventory, options);
  else if (mode === 'assets-only')
    throw new Error('Cloudflare assets-only cannot publish an API-only build.');
  const declaredPublicAssets = await selectAuthoredFiles(inventory, options);
  const carriers = new Set(
    [...sources.values()]
      .filter(
        file =>
          ['browser', 'federation', 'document'].includes(file.kind) &&
          file.logicalPath === publicPath(file.sourcePath),
      )
      .map(file => file.sourcePath),
  );
  for (const file of await collectBrowserVariants(
    distDirectory,
    files,
    carriers,
  )) {
    if (
      !isPrivate(file) &&
      !file.startsWith('public/') &&
      !excluded(file) &&
      !sources.has(pathKey(publicPath(file)))
    )
      add('browser', file);
  }
  const staged: CloudflarePublicationFile[] = [];
  const ensureDirectory = publicationDirectories(outputDirectory, true);
  await ensureDirectory(PUBLIC_ASSETS_DIRECTORY);
  for (const { projection, ...file } of [...sources.values()].sort((a, b) =>
    a.logicalPath.localeCompare(b.logicalPath),
  )) {
    const root = file.kind === 'declared' ? appDirectory : distDirectory;
    const data =
      projection ?? (await fs.readFile(path.join(root, file.sourcePath)));
    const destination = path.join(outputDirectory, file.logicalPath);
    await ensureDirectory(path.posix.dirname(file.logicalPath));
    await fs.writeFile(destination, data, { flag: 'wx' });
    staged.push({ ...file, sha256: digest(data) });
  }
  return { mode, files: staged, declaredPublicAssets };
}

/** Verify the exact public tree, plus the private inputs used for rendering
 * and release verification. Additional private Worker output is not an asset. */
export async function verifyCloudflarePublication({
  outputDirectory,
  publication,
  headers,
}: {
  outputDirectory: string;
  publication: CloudflarePublication;
  headers?: string;
}) {
  const files = await listFiles(
    path.join(outputDirectory, PUBLIC_ASSETS_DIRECTORY),
  );
  const expected = new Map(
    publication.files.map(file => [file.logicalPath, file.sha256]),
  );
  if (headers !== undefined)
    expected.set(publicPath('_headers'), digest(headers));
  for (const file of files)
    if (!expected.has(publicPath(file)))
      throw new Error(`Unexpected Cloudflare public asset ${file}`);
  const checkDirectory = publicationDirectories(outputDirectory, false);
  for (const [file, hash] of expected) {
    await checkDirectory(path.posix.dirname(file));
    const target = path.join(outputDirectory, file);
    if (
      !(await fs.lstat(target)).isFile() ||
      digest(await fs.readFile(target)) !== hash
    )
      throw new Error(`Cloudflare publication mismatch: ${file}`);
  }
  await readStaticDocuments(outputDirectory, publication.mode);
}
