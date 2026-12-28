import type { ServerRoute as ModernRoute } from '@modern-js/types';
import normalize from 'normalize-path';
import type { SsgRoute } from '../types';

export function exist(route: ModernRoute, pageRoutes: ModernRoute[]): number {
  const url = normalize(route.urlPath);
  return pageRoutes.findIndex(
    pageRoute =>
      pageRoute.entryName === route.entryName &&
      normalize(pageRoute.urlPath) === url,
  );
}

export function replaceRoute(
  ssgRoutes: (ModernRoute & Partial<Pick<SsgRoute, 'output' | 'headers'>>)[],
  pageRoutes: ModernRoute[],
) {
  const freshRoutes: ModernRoute[] = [];
  for (const { output, headers: _headers, ...route } of ssgRoutes) {
    const entryPath = output || route.entryPath;
    const existing = pageRoutes[exist(route, pageRoutes)];
    if (existing === undefined) {
      freshRoutes.push({ ...route, entryPath, isSSG: true });
    } else {
      existing.entryPath = entryPath;
      existing.isSSG = true;
    }
  }

  pageRoutes.push(...freshRoutes);
  return pageRoutes;
}
