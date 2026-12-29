import type { SSGFinalization, SSGRouteKey } from '@modern-js/types';
import { fs, upath as path } from '@modern-js/utils';
import {
  PUBLIC_ASSETS_DIRECTORY,
  ROUTE_SPEC_FILE,
  ROUTE_SPEC_OUTPUT,
} from '../cloudflare/constants';
import { isRecord } from '../cloudflare/utils';
import type { StaticDocument } from '../release-envelope/types';

type IntendedDocument = SSGFinalization['expected'][number];

export type { StaticDocument };
export type StaticDocumentLayout = 'dist' | 'node' | 'worker' | 'assets-only';

export interface StaticDocumentEvidence {
  documents: StaticDocument[];
  skipped: SSGRouteKey[];
  unresolved: SSGRouteKey[];
  /** Other entry mounts, including SPA fallbacks, and API routes. */
  liveRoutes: string[];
  complete: boolean;
}

function check(valid: unknown, message: string): asserts valid {
  if (!Boolean(valid)) throw new Error(`[SSG] Invalid route.json: ${message}`);
}

// Validate the serialized spelling, before either URL or filesystem
// normalization can collapse two different declarations onto the same file.
function checkSegments(value: string) {
  for (const segment of value.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch (cause) {
      throw new Error(`[SSG] Invalid route.json: malformed path ${value}`, {
        cause,
      });
    }
    check(
      decoded &&
        decoded !== '.' &&
        decoded !== '..' &&
        !/[\x00-\x1f/\\:?#*]/u.test(decoded),
      `unsafe path ${value}`,
    );
  }
}

function routeKey(value: unknown): SSGRouteKey {
  check(isRecord(value), 'missing document key');
  const { entryName, urlPath } = value;
  check(
    typeof entryName === 'string' &&
      entryName.trim() &&
      typeof urlPath === 'string' &&
      urlPath.startsWith('/') &&
      (urlPath === '/' || !urlPath.endsWith('/')),
    'expected an entry name and a normalized URL',
  );
  return { entryName, urlPath };
}

function parseFinalization(value: unknown): SSGFinalization {
  check(
    isRecord(value) &&
      value['version'] === 1 &&
      Object.keys(value).length === 4 &&
      Array.isArray(value['expected']) &&
      Array.isArray(value['skipped']) &&
      Array.isArray(value['unresolved']),
    'expected ssg version 1 with expected, skipped and unresolved arrays',
  );
  const expected = value['expected'].map((item: unknown) => {
    const key = routeKey(item);
    check(
      isRecord(item) && Object.keys(item).length === 3,
      'invalid expected document',
    );
    const entryPath = item['entryPath'];
    check(
      typeof entryPath === 'string' && /\.html?$/iu.test(entryPath),
      `invalid HTML path for ${key.urlPath}`,
    );
    checkSegments(entryPath);
    if (key.urlPath !== '/') checkSegments(key.urlPath.slice(1));
    return { ...key, entryPath };
  });
  const keys = (items: unknown[]) => {
    const seen = new Set<string>();
    return items.map(item => {
      const key = routeKey(item);
      const id = JSON.stringify(key);
      check(
        isRecord(item) && Object.keys(item).length === 2 && !seen.has(id),
        `invalid or repeated key ${id}`,
      );
      seen.add(id);
      return key;
    });
  };
  return {
    version: 1,
    expected,
    skipped: keys(value['skipped']),
    unresolved: keys(value['unresolved']),
  };
}

/** Workers look up the emitted file. Without a Worker the URL itself must
 * resolve to a directory index, even for an entry with a custom output. */
export function staticDocumentPath(
  { entryPath, urlPath }: IntendedDocument,
  layout: StaticDocumentLayout,
) {
  if (layout === 'assets-only') {
    return path.posix.join(
      PUBLIC_ASSETS_DIRECTORY,
      decodeURIComponent(urlPath.slice(1)),
      'index.html',
    );
  }
  return layout === 'worker'
    ? `${PUBLIC_ASSETS_DIRECTORY}/${entryPath}`
    : entryPath;
}

function readFile(root: string, relative: string) {
  const parts = relative.split('/');
  const name = parts.pop()!;
  // Check each parent before descending so malformed specifications cannot
  // direct validation through a symlink outside the artifact.
  const parent = parts.reduce(
    (directory, part) =>
      directory.then(dir => {
        const child = path.join(dir, part);
        return fs.promises.lstat(child).then(stat => {
          check(stat.isDirectory(), `unsafe directory for ${relative}`);
          return child;
        });
      }),
    Promise.resolve(root),
  );
  return parent.then(dir => {
    const file = path.join(dir, name);
    return fs.promises.lstat(file).then(stat => {
      check(
        stat.isFile() && stat.size > 0,
        `expected a nonempty regular file at ${relative}`,
      );
      return fs.promises.readFile(file, 'utf8');
    });
  });
}

function parseDocuments(
  spec: Record<string, unknown>,
  layout: StaticDocumentLayout,
): StaticDocumentEvidence | undefined {
  if (spec['ssg'] === undefined) return undefined;
  const { expected, skipped, unresolved } = parseFinalization(spec['ssg']);
  const remaining = new Map<string, IntendedDocument>();
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  for (const document of expected) {
    const input = document.entryPath.normalize('NFC').toLowerCase();
    const output = staticDocumentPath(document, layout)
      .normalize('NFC')
      .toLowerCase();
    check(
      !remaining.has(document.urlPath) &&
        !inputs.has(input) &&
        !outputs.has(output),
      `duplicate document ${document.urlPath} → ${output}`,
    );
    remaining.set(document.urlPath, document);
    inputs.add(input);
    outputs.add(output);
  }
  for (const { entryName, urlPath } of skipped) {
    check(
      remaining.get(urlPath)?.entryName === entryName,
      `unexpected skip ${urlPath}`,
    );
    remaining.delete(urlPath);
  }
  const documents: StaticDocument[] = [];
  const liveRoutes: string[] = [];
  check(Array.isArray(spec['routes']), 'missing routes');
  for (const route of spec['routes'] as unknown[]) {
    check(
      isRecord(route) && typeof route['urlPath'] === 'string',
      'invalid route',
    );
    const { entryName, urlPath, entryPath, hydrate } = route;
    const { isApi, isSSR, isRSC, isStream, bundle, worker, isSSG, isSPA } =
      route;
    const dispatch =
      [isApi, isSSR, isRSC, isStream].some(
        flag => flag !== undefined && flag !== false,
      ) ||
      bundle !== undefined ||
      worker !== undefined;
    if (isSSG !== true) {
      // collectStaticRoutes also sets isSPA, but public files have no entry.
      if (
        dispatch ||
        entryName !== undefined ||
        isSPA !== true ||
        typeof entryPath !== 'string' ||
        !entryPath.startsWith('public/')
      ) {
        liveRoutes.push(urlPath);
      }
      continue;
    }
    const intended = remaining.get(urlPath);
    check(
      intended &&
        intended.entryName === entryName &&
        intended.entryPath === entryPath,
      `unexpected or stale document ${urlPath}`,
    );
    check(
      !dispatch && isSSR === false && isSPA === true,
      `non-document route ${urlPath}`,
    );
    check(
      hydrate === undefined || typeof hydrate === 'boolean',
      `invalid hydration for ${urlPath}`,
    );
    remaining.delete(urlPath);
    documents.push({ ...intended, hydrate: hydrate ?? true });
  }
  check(
    remaining.size === 0,
    `missing documents: ${[...remaining.keys()].join(', ')}`,
  );
  documents.sort((a, b) =>
    a.urlPath < b.urlPath ? -1 : a.urlPath > b.urlPath ? 1 : 0,
  );
  return {
    documents,
    skipped,
    unresolved,
    liveRoutes,
    complete:
      documents.length > 0 &&
      skipped.length === 0 &&
      unresolved.length === 0 &&
      liveRoutes.length === 0,
  };
}

export type StaticRouteSpec = {
  spec: Record<string, unknown>;
  evidence: StaticDocumentEvidence | undefined;
};

/** No finalization record means no static exemption. A valid partial build
 * keeps its successful documents, but still needs a request-time deployment.
 * Malformed or stale evidence is an error, never a reason to guess a mode. */
export function readStaticRouteSpec(
  root: string,
  layout: StaticDocumentLayout = 'dist',
): Promise<StaticRouteSpec | undefined> {
  const specPath =
    layout === 'worker' || layout === 'assets-only'
      ? ROUTE_SPEC_OUTPUT
      : ROUTE_SPEC_FILE;
  return fs.promises
    .lstat(root)
    .then(stat => {
      check(stat.isDirectory(), 'invalid artifact root');
      return readFile(root, specPath).catch((error: unknown) => {
        if (isRecord(error) && error['code'] === 'ENOENT') return undefined;
        throw error;
      });
    })
    .then<StaticRouteSpec | undefined>(source => {
      if (source === undefined) return undefined;
      const spec: unknown = JSON.parse(source);
      check(isRecord(spec), 'expected a route specification');
      const evidence = parseDocuments(spec, layout);
      if (evidence === undefined) return { spec, evidence };
      return Array.fromAsync(evidence.documents, document =>
        readFile(root, staticDocumentPath(document, layout)).then(html => {
          check(/\S/u.test(html), `empty document ${document.urlPath}`);
        }),
      ).then(() => ({ spec, evidence }));
    });
}

export function readStaticDocuments(
  root: string,
  layout: StaticDocumentLayout = 'dist',
) {
  return readStaticRouteSpec(root, layout).then(input => input?.evidence);
}
