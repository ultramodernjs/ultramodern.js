import type { ServerRoute } from '@modern-js/types';

export const sortRoutes = (route1: ServerRoute, route2: ServerRoute) =>
  route2.urlPath.length - route1.urlPath.length;

// Because the same entryName may have different urlPath(ssg), so we need to add urlPath as key
export const uniqueKeyByRoute = (route: ServerRoute) =>
  `${route.entryName}-${route.urlPath}`;

export const getRoutePath = ({ urlPath, isSSG }: ServerRoute): string => {
  if (isSSG === true) {
    return urlPath;
  }
  return urlPath.endsWith('/') ? `${urlPath}*` : `${urlPath}/*`;
};
