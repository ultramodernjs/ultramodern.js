import type { ServerUserConfig } from '@modern-js/app-tools';
import type {
  ServerRoute as ModernRoute,
  SSGFinalization,
} from '@modern-js/types';
import {
  fs,
  getSSGBaseUrl,
  getSSGEntryOptions,
  isEmpty,
  ROUTE_SPEC_FILE,
  SERVER_BUNDLE_DIRECTORY,
} from '@modern-js/utils';
import normalize from 'normalize-path';
import path from 'path';
import type {
  AgreedRoute,
  EntryPoint,
  SSGConfig,
  SSGMultiEntryOptions,
  SSGSingleEntryOptions,
  SsgRoute,
} from '../types';

export function formatOutput(filename: string) {
  const file = path.posix.normalize(normalize(filename));
  return path.posix.extname(file) !== ''
    ? file
    : path.posix.join(file, 'index.html');
}

export function formatPath(str: string) {
  let addr = str;
  if (addr === '' || typeof addr !== 'string') {
    return addr;
  }
  if (addr.startsWith('.')) {
    addr = addr.slice(1);
  }
  if (!addr.startsWith('/')) {
    addr = `/${addr}`;
  }
  if (addr.endsWith('/') && addr !== '/') {
    addr = addr.slice(0, addr.length - 1);
  }

  return addr;
}

export function isDynamicUrl(url: string): boolean {
  return url.includes(':') || normalize(url).endsWith('*');
}

// Only a concrete path for this pattern counts, not an unrelated allowlist.
export function hasExplicitExpansion(pattern: string, urls: Set<string>) {
  if (urls.size === 0) return false;
  const segments = pattern
    .split('/')
    .slice(1)
    .map(segment => {
      if (segment === '*') return '(?:/.*)?';
      const name = segment.replace(/\?$/u, '');
      const part = /^:[\w-]+$/u.test(name) ? '[^/]+' : RegExp.escape(name);
      return segment.endsWith('?') ? `(?:/${part})?` : `/${part}`;
    });
  const matches = new RegExp(`^${segments.join('')}$`, 'u');
  return [...urls].some(url => matches.test(url === '/' ? '' : url));
}

export function getUrlPrefix(route: SsgRoute, baseUrl: string | string[]) {
  let base = '';
  if (Array.isArray(baseUrl)) {
    const filters = baseUrl.filter(url => route.urlPath.includes(url));
    if (filters.length > 1) {
      const matched = filters.sort((a, b) => a.length - b.length)[0];

      // this should never happened
      if (matched === undefined || matched === '') {
        throw new Error('');
      }
      base = matched;
    }
  } else {
    base = baseUrl;
  }

  base = base === '/' ? '' : base;
  const entryName = route.entryName === 'main' ? '' : route.entryName;
  const prefix = `${base}/${entryName as string}`;
  return prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
}

// if no output, return default path for aggred-route(relative),
// or throw error for control-route
export function getOutput(route: SsgRoute, base: string, agreed?: boolean) {
  const { output } = route;
  if (Boolean(output)) {
    return output;
  }

  if (agreed === true) {
    const urlWithoutBase = route.urlPath.replace(base, '');
    return urlWithoutBase.startsWith('/')
      ? urlWithoutBase.slice(1)
      : urlWithoutBase;
  }

  throw new Error(
    `routing must provide output when calling createPage(), check ${route.urlPath}`,
  );
}

type RouteSpec = { routes: ModernRoute[]; ssg?: SSGFinalization };

export const readJSONSpec = (dir: string): RouteSpec => {
  const routeJSONPath = path.join(dir, ROUTE_SPEC_FILE);
  if (!fs.lstatSync(routeJSONPath).isFile()) {
    throw new Error(`Expected a regular route specification: ${routeJSONPath}`);
  }
  return fs.readJSONSync(routeJSONPath);
};

export const writeJSONSpec = (dir: string, spec: RouteSpec) =>
  fs.writeJSONSync(path.join(dir, ROUTE_SPEC_FILE), spec, { spaces: 2 });

export const replaceWithAlias = (
  base: string,
  filePath: string,
  alias: string,
) => path.posix.join(alias, path.posix.relative(base, filePath));

export const standardOptions = (
  ssgOptions: SSGConfig,
  entrypoints: EntryPoint[],
  routes: ModernRoute[],
  server: ServerUserConfig,
  ssgByEntries?: SSGMultiEntryOptions,
) => {
  if (
    ssgOptions === false &&
    (ssgByEntries === undefined || isEmpty(ssgByEntries))
  ) {
    return false;
  }

  const result: Record<string, SSGSingleEntryOptions> = {};
  for (const [name, configured] of Object.entries(ssgByEntries ?? {})) {
    if (typeof configured !== 'function') {
      result[name] = configured;
    }
  }

  for (const { entryName } of entrypoints) {
    const configured = getSSGEntryOptions(entryName, ssgOptions, ssgByEntries);
    if (typeof configured !== 'function') {
      if (configured !== undefined) {
        result[entryName] = configured;
      }
      continue;
    }

    const baseUrl = server?.baseUrl;
    if (Array.isArray(baseUrl)) {
      const byMount = new Map<string, SSGSingleEntryOptions>();
      for (const route of routes) {
        if (route.entryName !== entryName) continue;
        const prefix = getSSGBaseUrl(route.urlPath, baseUrl);
        if (prefix === undefined) continue;
        const value =
          byMount.get(prefix) ?? configured(entryName, { baseUrl: prefix });
        byMount.set(prefix, value);
        result[route.urlPath] = value;
      }
    } else {
      result[entryName] = configured(
        entryName,
        baseUrl === undefined ? {} : { baseUrl },
      );
    }
  }
  return result;
};

export const openRouteSSR = (routes: ModernRoute[], entries: string[] = []) =>
  routes.map(ssgRoute => ({
    ...ssgRoute,
    isSSR: entries.includes(ssgRoute.entryName!),
    bundle: `${SERVER_BUNDLE_DIRECTORY}/${ssgRoute.entryName as string}.js`,
  }));

// TODO: 过滤带有 server loader 的路由
export const flattenRoutes = (routes: AgreedRoute[]): AgreedRoute[] => {
  const parents: AgreedRoute[] = [];
  const newRoutes: AgreedRoute[] = [];

  const traverseRoute = (route: AgreedRoute) => {
    const parent = parents[parents.length - 1];
    let path =
      parent !== undefined
        ? `${parent.path}/${route.path ?? ''}`.replace(/\/+/g, '/')
        : (route.path ?? ''); // If the route is an index route, the route has no path property
    path = path.replace(/\/$/, '');

    // If the route path is / and is not the root route, it should not be used as an ssg route
    if (Boolean(route._component) && (path !== '/' || parent === undefined)) {
      newRoutes.push({
        ...route,
        path,
      });
    }
    if (route.children !== undefined) {
      parents.push({
        ...route,
        path,
      });
      route.children.forEach(traverseRoute);
      parents.pop();
    }
  };
  routes.forEach(traverseRoute);
  return newRoutes;
};

export function selectRoutesForSSG(routes: AgreedRoute[]): AgreedRoute[] {
  const routesByPath = new Map<string, AgreedRoute>();
  const isPage = (route: AgreedRoute) =>
    route.routeType === 'page' || route.index === true;

  for (const route of routes) {
    const pathname = route.path || '/';
    const selected = routesByPath.get(pathname);
    // An index page takes precedence over its layout. Preserve the first page
    // so a later pathless sibling cannot replace the page matched by the router.
    if (selected === undefined || (!isPage(selected) && isPage(route))) {
      routesByPath.set(pathname, route);
    }
  }

  return [...routesByPath.values()];
}

export function chunkArray<T>(arr: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
}
