import { isRecord } from './utils';

export const FEDERATION_ROUTE_CSS_FILE = 'mf-route-css.json';

/** A composing shell needs the producer's global styles, not its route graph. */
export function createFederationRouteCss(routeManifest: unknown) {
  const css = new Set<string>();
  const routes = isRecord(routeManifest) && routeManifest['routeAssets'];
  if (isRecord(routes)) {
    for (const route of Object.values(routes)) {
      if (!isRecord(route)) continue;
      for (const assets of [route['referenceCssAssets'], route['assets']]) {
        if (!Array.isArray(assets)) continue;
        for (const asset of assets) {
          if (typeof asset === 'string' && asset.endsWith('.css')) {
            css.add(asset);
          }
        }
      }
    }
  }
  return { css: [...css] };
}
