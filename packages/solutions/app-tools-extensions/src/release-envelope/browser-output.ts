import { fs, upath as path } from '@modern-js/utils';
import {
  MODULE_FEDERATION_MANIFEST_FILE,
  PUBLIC_ASSETS_DIRECTORY,
  ROUTE_MANIFEST_FILE,
  SERVER_OUTPUT_DIRECTORY,
} from '../cloudflare/constants';
import { NATIVE_RENDERER_WORKER_RESOURCES_FILE } from '../cloudflare/native-renderer';
import { isRecord } from '../cloudflare/utils';
import {
  type StaticDocument,
  type StaticDocumentLayout,
  staticDocumentPath,
} from '../deploy-output/static-documents';
import { resolveBrowserFederationDemand } from '../module-federation-config/demand';
import { documentReferences, stylesheetReferences } from './browser-documents';
import {
  check,
  createBrowserResolver,
  isBrowserContainerType,
  isScript,
  publicBase,
} from './browser-references';

function strings(value: unknown, field: string): string[] {
  check(
    Array.isArray(value) &&
      value.every(item => typeof item === 'string' && item),
    `invalid ${field}`,
  );
  return value;
}

function modules(value: unknown, field: string): Record<string, unknown>[] {
  check(
    Array.isArray(value) && value.every(isRecord),
    `invalid federation ${field}`,
  );
  return value;
}

function federation(
  manifest: unknown,
  resolve: (reference: string, base: string) => string,
) {
  check(
    isRecord(manifest) &&
      isRecord(manifest['metaData']) &&
      isRecord(manifest['metaData']['remoteEntry']),
    'invalid mf-manifest.json',
  );
  const exposes = modules(manifest['exposes'], 'exposes');
  const remotes = modules(manifest['remotes'], 'remotes');
  const shared = modules(
    manifest['shared'] === undefined ? [] : manifest['shared'],
    'shared',
  );
  const { producer, consumer } = resolveBrowserFederationDemand({
    config: { exposes, remotes },
  });
  const { name, path, type } = manifest['metaData']['remoteEntry'];
  const base = publicBase(manifest['metaData']['publicPath']);
  const assets = new Set<string>();
  // Only the typed asset groups point at chunks. Names and expose paths are
  // module identifiers. ssrRemoteEntry and types belong to other runtimes.
  const addAssets = (value: unknown) => {
    check(isRecord(value), 'missing federation assets');
    const js = new Set<string>();
    for (const kind of ['js', 'css']) {
      const group = value[kind];
      if (group === undefined) continue;
      check(isRecord(group), `invalid federation ${kind} assets`);
      for (const key of ['sync', 'async']) {
        if (group[key] === undefined) continue;
        for (const reference of strings(group[key], `${kind}.${key}`)) {
          const file = resolve(reference, base);
          check(
            kind === 'js' ? isScript(file) : file.endsWith('.css'),
            `invalid federation ${kind} reference ${reference}`,
          );
          if (kind === 'js') js.add(file);
          assets.add(file);
        }
      }
    }
    return js;
  };
  for (const remote of remotes) {
    check(
      ['federationContainerName', 'moduleName', 'alias', 'entry'].every(
        key => typeof remote[key] === 'string' && remote[key].trim(),
      ),
      'invalid browser remote',
    );
    if (remote['assets'] !== undefined) addAssets(remote['assets']);
  }
  for (const item of shared) addAssets(item['assets']);
  if (producer) {
    check(
      typeof name === 'string' &&
        isScript(name) &&
        typeof path === 'string' &&
        !name.startsWith('/') &&
        !name.includes(':') &&
        !path.startsWith('/') &&
        !path.includes(':') &&
        (type === undefined || isBrowserContainerType(type)),
      'invalid browser remoteEntry',
    );
    const entry = resolve(
      path !== '' ? `${path.replace(/\/$/u, '')}/${name}` : name,
      base,
    );
    assets.add(entry);
    const exposed = new Set<string>();
    for (const expose of exposes) {
      const key = expose['path'];
      check(
        typeof key === 'string' &&
          !exposed.has(key) &&
          (key === '.' ||
            (key.startsWith('./') &&
              key
                .slice(2)
                .split('/')
                .every(part => part && part !== '.' && part !== '..'))),
        'invalid browser expose',
      );
      exposed.add(key);
      const js = addAssets(expose['assets']);
      js.delete(entry);
      check(js.size, `missing JS for ${key}`);
    }
  } else {
    check(
      name === '' && path === '' && isBrowserContainerType(type),
      'invalid empty remoteEntry',
    );
  }
  return { base, producer, consumer, assets };
}

/** Emitted by the Solid and Octane client compilers, which have no React route
 * manifest. Workers receive the same assets in their native resources. */
const NATIVE_CLIENT_ASSETS_FILE = 'renderer-assets.json';

/** Project native document assets onto the route graph React compilers emit. */
function nativeRouteGraph(manifest: unknown) {
  check(
    isRecord(manifest) &&
      (manifest['schema'] === 'ultramodern-renderer-assets' ||
        manifest['schema'] === 'ultramodern-native-worker-resources') &&
      manifest['version'] === 1 &&
      isRecord(manifest['entries']),
    'invalid native client assets',
  );
  const routeAssets: Record<string, { assets: unknown[] }> = {};
  const { entries } = manifest;
  for (const name in entries) {
    const entry = entries[name];
    check(isRecord(entry), `invalid native client entry ${name}`);
    const assets = modules(entry['assets'], `native assets for ${name}`);
    routeAssets[name] = {
      assets: Array.from(assets, asset => asset['href']),
    };
  }
  return { routeAssets };
}

function browserInputs(root: string, files: ReadonlySet<string>) {
  const checked = new Set<string>();
  const verify = (file: string) => {
    check(files.has(file), `ENOENT: missing browser input ${file}`);
    const parts = file.split('/');
    check(
      parts.every(
        part => part && part !== '.' && part !== '..' && !part.includes('\\'),
      ),
      `unsafe path ${file}`,
    );
    parts.pop();
    let directory = root;
    return Array.fromAsync(['', ...parts], part => {
      directory = path.join(directory, part);
      if (checked.has(directory)) return;
      return fs.promises.lstat(directory).then(stat => {
        check(stat.isDirectory(), `unsafe directory for ${file}`);
        checked.add(directory);
      });
    })
      .then(() => fs.promises.lstat(path.join(root, file)))
      .then(stat => {
        check(
          stat.isFile() && (!isScript(file) || stat.size > 0),
          `invalid browser file ${file}`,
        );
      });
  };
  const read = (file: string) =>
    verify(file).then(() =>
      fs.promises.readFile(path.join(root, file), 'utf8'),
    );
  return { verify, read };
}

/** Resolve browser evidence from the same compiler declarations at build and
 * promotion. Private manifests are inputs, never browser execution evidence. */
export function readBrowserExecution({
  root,
  files,
  layout,
  documents,
  staticOnly,
}: {
  root: string;
  files: readonly string[];
  layout: StaticDocumentLayout;
  documents: readonly StaticDocument[];
  staticOnly: boolean;
}): Promise<{
  clientExecutionPaths: string[];
  clientAssetPaths: string[];
  producer: boolean;
  consumer: boolean;
}> {
  const cloudflare = layout === 'worker' || layout === 'assets-only';
  const published = cloudflare ? `${PUBLIC_ASSETS_DIRECTORY}/` : '';
  const internal = cloudflare ? `${SERVER_OUTPUT_DIRECTORY}/` : '';
  const inventory = new Set(files);
  const { read, verify } = browserInputs(root, inventory);
  const resolve = createBrowserResolver(inventory, published, path.posix);
  const routesPath = `${internal}${ROUTE_MANIFEST_FILE}`;
  const nativePath = cloudflare
    ? `${internal}${NATIVE_RENDERER_WORKER_RESOURCES_FILE}`
    : NATIVE_CLIENT_ASSETS_FILE;
  const privateMF = `${internal}${MODULE_FEDERATION_MANIFEST_FILE}`;
  const publicMF = `${published}${MODULE_FEDERATION_MANIFEST_FILE}`;
  const mfPath = inventory.has(publicMF) ? publicMF : privateMF;
  const ui = new Set<string>();
  const execution = new Set<string>();
  const routeModules = new Map<string, Set<string>>();
  const add = (file: string, executable: boolean) => {
    ui.add(file);
    if (executable && isScript(file)) execution.add(file);
  };
  const readFederation = () =>
    inventory.has(mfPath)
      ? read(mfPath).then(value => federation(JSON.parse(value), resolve))
      : undefined;
  return Promise.try(readFederation).then(mf => {
    const { producer = false, consumer = false, base = '/' } = mf ?? {};
    if (cloudflare) {
      check(
        !inventory.has(ROUTE_MANIFEST_FILE) &&
          !inventory.has(MODULE_FEDERATION_MANIFEST_FILE) &&
          !inventory.has(`${published}${ROUTE_MANIFEST_FILE}`) &&
          !inventory.has(producer ? privateMF : publicMF),
        'incorrect Cloudflare browser manifest mapping',
      );
    }
    const scripts =
      !staticOnly || producer || consumer || documents.some(doc => doc.hydrate);
    for (const file of mf?.assets ?? []) {
      if (scripts || !isScript(file)) add(file, true);
    }
    const registerRoutes = (routes: unknown) => {
      check(
        isRecord(routes) && isRecord(routes['routeAssets']),
        'invalid routes-manifest.json',
      );
      for (const [entry, route] of Object.entries(routes['routeAssets'])) {
        const modules = new Set<string>();
        check(isRecord(route), 'invalid routeAssets member');
        for (const reference of strings(route['assets'], 'route assets')) {
          const file = resolve(reference, base);
          if (isScript(file)) {
            if (!scripts) continue;
            modules.add(file);
          }
          add(file, true);
        }
        if (modules.size > 0) routeModules.set(entry, modules);
        if (route['referenceCssAssets'] !== undefined) {
          for (const reference of strings(
            route['referenceCssAssets'],
            'route CSS',
          )) {
            check(
              reference.endsWith('.css'),
              `invalid CSS reference ${reference}`,
            );
            add(resolve(reference, base), false);
          }
        }
      }
      check(
        (staticOnly && !consumer) || routeModules.size > 0,
        'missing route execution',
      );
    };
    const registerDocument = (document: StaticDocument) => {
      const logicalPath = staticDocumentPath(document, layout);
      const from =
        layout === 'assets-only'
          ? `/${logicalPath.slice(published.length)}`
          : document.urlPath;
      return read(logicalPath).then(html => {
        let hydrated = false;
        for (const { reference, executable } of documentReferences(html)) {
          const file = resolve(reference, base, from);
          if (file === undefined) continue;
          add(file, executable);
          if (
            executable &&
            isScript(file) &&
            (routeModules.size === 0 ||
              routeModules.get(document.entryName)?.has(file) === true ||
              routeModules.get(`async-${document.entryName}`)?.has(file) ===
                true)
          )
            hydrated = true;
        }
        check(
          !document.hydrate || hydrated,
          `missing hydration script for ${document.urlPath}`,
        );
      });
    };
    const verifyAsset = (file: string) => {
      if (!file.endsWith('.css')) return verify(file);
      return read(file).then(css => {
        for (const reference of stylesheetReferences(css)) {
          const dependency = resolve(
            reference,
            base,
            `/${file.slice(published.length)}`,
          );
          if (dependency !== undefined) add(dependency, false);
        }
      });
    };
    const readRoutes = () => {
      const native = !inventory.has(routesPath) && inventory.has(nativePath);
      if (!native && !inventory.has(routesPath)) {
        check(
          staticOnly && !consumer,
          `ENOENT: missing browser input ${routesPath}`,
        );
        return Promise.resolve();
      }
      return read(native ? nativePath : routesPath).then(text => {
        const manifest: unknown = JSON.parse(text);
        registerRoutes(native ? nativeRouteGraph(manifest) : manifest);
      });
    };
    const routes = readRoutes();
    // The live Set iterator also visits transitive CSS dependencies once.
    return routes
      .then(() => Array.fromAsync(documents, registerDocument))
      .then(() => Array.fromAsync(ui, verifyAsset))
      .then(() => ({
        clientExecutionPaths: [...execution].sort((a, b) => a.localeCompare(b)),
        clientAssetPaths: [...ui].sort((a, b) => a.localeCompare(b)),
        producer,
        consumer,
      }));
  });
}
