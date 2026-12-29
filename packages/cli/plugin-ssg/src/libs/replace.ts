import type { ServerRoute as ModernRoute } from '@modern-js/types';
import normalize from 'normalize-path';
import type { SsgRoute } from '../types';

export function exist(route: ModernRoute, pageRoutes: ModernRoute[]): number {
  const url = normalize(route.urlPath);
  return pageRoutes.findIndex(
    pageRoute =>
      pageRoute.isApi !== true &&
      pageRoute.isSPA !== false &&
      pageRoute.entryName === route.entryName &&
      normalize(pageRoute.urlPath) === url,
  );
}

export function replaceRoute(
  ssgRoutes: (ModernRoute & Partial<Pick<SsgRoute, 'output' | 'headers'>>)[],
  pageRoutes: ModernRoute[],
) {
  const freshRoutes: ModernRoute[] = [];
  for (const rendered of ssgRoutes) {
    const index = exist(rendered, pageRoutes);
    const {
      output,
      headers: _headers,
      bundle: _bundle,
      worker: _worker,
      isStream: _isStream,
      isRSC: _isRSC,
      ...route
    } = { ...pageRoutes[index], ...rendered };
    const document = {
      ...route,
      urlPath: normalize(route.urlPath) || '/',
      entryPath: normalize(output || route.entryPath),
      isSSG: true,
      isSSR: false,
    };
    if (index === -1) freshRoutes.push(document);
    else pageRoutes[index] = document;
  }

  pageRoutes.push(...freshRoutes);
  return pageRoutes;
}
