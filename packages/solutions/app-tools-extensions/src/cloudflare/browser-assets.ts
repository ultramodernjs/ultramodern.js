import { fs, upath as path } from '@modern-js/utils';
import type { CloudflareModernConfig } from './types';
import { isRecord } from './utils';

const SCRIPT = /\.[cm]?js$/iu;
const MEDIA =
  /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp|eot|otf|ttf|woff2?|mp[34]|ogg|wav|webm|webmanifest|wasm)$/iu;
const SOURCE_MAP_REFERENCE =
  /(?:\/\/|\/\*)[#@]\s*sourceMappingURL=([^\s*?#]+)/gu;
const COMPRESSION = /\.(?:br|gz|zst)$/iu;
export const uncompressedPath = (file: string) => file.replace(COMPRESSION, '');

/** Resolve only a file the compiler emitted. Absolute CDN URLs can include
 * an asset prefix; path-relative references resolve against their carrier. */
function emittedReference(
  files: Set<string>,
  reference: string,
  from = '',
  prefix?: string,
) {
  const url = reference.split(/[?#]/u, 1)[0];
  if (url === undefined || url === '' || /[\\\0]/u.test(url)) return;
  if (/^(?:https?:\/)?\//u.test(url)) {
    const base = 'https://assets.invalid';
    if (!URL.canParse(url, base)) return;
    const absolute = new URL(url, base);
    if (prefix !== undefined && prefix !== '' && prefix !== 'auto') {
      const cdn = new URL(prefix.endsWith('/') ? prefix : `${prefix}/`, base);
      if (absolute.href.startsWith(cdn.href)) {
        const candidate = absolute.pathname.slice(cdn.pathname.length);
        if (files.has(candidate)) return candidate;
      }
    }
    const file = absolute.pathname.slice(1);
    if (absolute.origin === base && files.has(file)) return file;
    // A public sourceMappingURL can use its own CDN, independent of the
    // configured asset prefix. Do not suffix-match arbitrary HTML links.
    if (file.endsWith('.map')) {
      const parts = file.split('/');
      for (let i = 0; i < parts.length; i++) {
        const candidate = parts.slice(i).join('/');
        if (files.has(candidate)) return candidate;
      }
    }
  } else {
    const candidate = path.posix.join(path.posix.dirname(from), url);
    if (files.has(candidate)) return candidate;
  }
  return undefined;
}

/** Browser entry files are declared in the route, native and federation
 * manifests. Lazy chunks and media are emitted under the client dist paths;
 * these need not occur in any entry's direct dependency list. */
export function collectBrowserAssets({
  files,
  distDirectory,
  config,
  documents,
  routeManifest,
  nativeRenderer,
  federation,
  scripts,
}: {
  files: Set<string>;
  distDirectory: string;
  config: CloudflareModernConfig;
  documents: string[];
  routeManifest: unknown;
  nativeRenderer: unknown;
  federation: unknown;
  scripts: boolean;
}) {
  const assets = new Set<string>();
  const dist = config.output?.distPath;
  const under = (file: string, directory: string | undefined) =>
    Boolean(
      directory &&
        file.startsWith(
          `${directory.replace(/^\.\//u, '').replace(/\/+$/u, '')}/`,
        ),
    );
  for (const file of files) {
    if (
      (scripts &&
        SCRIPT.test(file) &&
        (under(file, dist?.js ?? 'static/js') || under(file, dist?.jsAsync))) ||
      (file.endsWith('.css') &&
        (under(file, dist?.css) ||
          under(file, dist?.cssAsync) ||
          under(file, 'static'))) ||
      (MEDIA.test(file) &&
        [
          'static',
          dist?.font,
          dist?.image,
          dist?.svg,
          dist?.media,
          dist?.assets,
          dist?.wasm,
        ].some(dir => under(file, dir))) ||
      /^locales\/[^/]+\/.+\.json$/u.test(file)
    )
      assets.add(file);
  }

  const add = (value: unknown, from?: string) => {
    if (typeof value !== 'string') return;
    const file = emittedReference(
      files,
      value,
      from,
      config.output?.assetPrefix,
    );
    if (
      file !== undefined &&
      ((scripts && SCRIPT.test(file)) ||
        MEDIA.test(file) ||
        file.endsWith('.css') ||
        /^static\/.+\.json$/u.test(file))
    ) {
      assets.add(file);
    }
  };
  const addAll = (values: unknown) => {
    if (Array.isArray(values)) for (const value of values) add(value);
  };
  if (isRecord(routeManifest) && isRecord(routeManifest['routeAssets'])) {
    for (const route of Object.values(routeManifest['routeAssets'])) {
      if (!isRecord(route)) continue;
      addAll(route['assets']);
      addAll(route['referenceCssAssets']);
    }
  }
  if (isRecord(nativeRenderer) && isRecord(nativeRenderer['entries'])) {
    for (const entry of Object.values(nativeRenderer['entries'])) {
      if (!isRecord(entry) || !Array.isArray(entry['assets'])) continue;
      for (const asset of entry['assets'])
        if (isRecord(asset)) add(asset['href']);
    }
  }
  if (isRecord(federation)) {
    for (const key of ['shared', 'remotes', 'exposes']) {
      const items = federation[key];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!isRecord(item) || !isRecord(item['assets'])) continue;
        for (const kind of ['js', 'css']) {
          const group = item['assets'][kind];
          if (!isRecord(group)) continue;
          addAll(group['sync']);
          addAll(group['async']);
        }
      }
    }
  }
  const read = (file: string) =>
    fs.promises.readFile(path.join(distDirectory, file), 'utf8');
  const scanDocument = (file: string) =>
    read(file).then(html => {
      for (const [, reference] of html.matchAll(
        /<(?:link|script|img|video|audio|source)\s[^>]*?\b(?:src|href|poster)\s*=\s*["']([^"']+)["']/giu,
      ))
        add(reference, file);
    });
  // CSS can name fonts and images outside the default asset directories.
  const scanStylesheet = (file: string) => {
    if (!file.endsWith('.css')) return;
    return read(file).then(css => {
      for (const [, reference] of css.matchAll(/url\(\s*["']?([^"')\s]+)/giu))
        add(reference, file);
    });
  };
  return Array.fromAsync(documents, scanDocument)
    .then(() => Array.fromAsync(assets, scanStylesheet))
    .then(() => assets);
}

/** Maps inherit visibility only from a published carrier with a real
 * sourceMappingURL. Never scan SSR bundles or unrelated build files. */
export function collectBrowserVariants(
  distDirectory: string,
  files: Set<string>,
  carriers: Set<string>,
) {
  const variants = new Set<string>();
  const inspect = (file: string) => {
    if (!/\.(?:[cm]?js|css|html?)$/iu.test(file)) return;
    return fs.promises
      .readFile(path.join(distDirectory, file), 'utf8')
      .then(text => {
        for (const [, reference] of text.matchAll(SOURCE_MAP_REFERENCE)) {
          if (reference?.endsWith('.map') !== true) continue;
          const map = emittedReference(files, reference, file);
          if (map !== undefined) variants.add(map);
        }
      });
  };
  const maps = [...files].some(file => file.endsWith('.map'))
    ? Array.fromAsync(carriers, inspect)
    : Promise.resolve();
  return maps.then(() => {
    for (const file of files) {
      const source = uncompressedPath(file);
      if (source !== file && (carriers.has(source) || variants.has(source)))
        variants.add(file);
    }
    return variants;
  });
}
