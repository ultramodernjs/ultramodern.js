import type { AppTools, CliPlugin } from '@modern-js/app-tools';
import type {
  NestedRouteForCli,
  PageRoute,
  ServerRoute,
  SSGRouteKey,
  SSGRouteOptions,
} from '@modern-js/types';
import { filterRoutesForServer, logger } from '@modern-js/utils';
import normalize from 'normalize-path';
import { makeRoute } from './libs/make';
import { planDocuments, writeHtmlFile } from './libs/output';
import { createParamsResolver } from './libs/params';
import { exist, replaceRoute } from './libs/replace';
import {
  flattenRoutes,
  hasExplicitExpansion,
  isDynamicUrl,
  readJSONSpec,
  selectRoutesForSSG,
  standardOptions,
  writeJSONSpec,
} from './libs/util';
import { createServer } from './server';
import type { AgreedRoute, AgreedRouteMap, SSGConfig, SsgRoute } from './types';

export type { SSGParams } from '@modern-js/types';

const isPage = (
  route: ServerRoute,
): route is ServerRoute & { entryName: string } =>
  route.isSPA === true && route.isApi !== true && Boolean(route.entryName);

export const ssgPlugin = (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-ssg',

  pre: ['@modern-js/plugin-bff'],

  setup: api => {
    const agreedRouteMap: AgreedRouteMap = {};

    api.modifyFileSystemRoutes(({ entrypoint, routes }) => {
      const { entryName } = entrypoint;
      const flattedRoutes = flattenRoutes(
        filterRoutesForServer(routes as (NestedRouteForCli | PageRoute)[]),
      );
      agreedRouteMap[entryName] = flattedRoutes;
      return { entrypoint, routes };
    });

    const build = () => {
      const resolvedConfig = api.getNormalizedConfig();
      const appContext = api.getAppContext();

      const { distDirectory: buildDir, entrypoints, serverRoutes } = appContext;
      const { output, server } = resolvedConfig;
      const { ssg, ssgByEntries } = output;

      const ssgOptions: SSGConfig =
        (Array.isArray(ssg) ? ssg.at(-1) : ssg) ?? true;

      const spec = readJSONSpec(buildDir);
      // Watch builds generate the original route spec only on first compile.
      // Never use a previous render's documents as new entry mounts.
      if (spec.ssg !== undefined || spec.routes.some(route => route.isSSG)) {
        delete spec.ssg;
        spec.routes = [...serverRoutes];
        writeJSONSpec(buildDir, spec);
      }
      const pageRoutes = spec.routes.filter(isPage);
      const apiRoutes = spec.routes.filter(route => !isPage(route));

      // if no web page route, skip ssg render
      if (pageRoutes.length === 0) {
        return;
      }

      const intermediateOptions = standardOptions(
        ssgOptions,
        entrypoints,
        pageRoutes,
        server,
        ssgByEntries,
      );

      if (intermediateOptions === false) {
        return;
      }

      const ssgRoutes: SsgRoute[] = [];
      const unresolved = new Map<string, SSGRouteKey>();
      const recordUnresolved = (entryName: string, url: string) => {
        const urlPath = normalize(url);
        unresolved.set(JSON.stringify([entryName, urlPath]), {
          entryName,
          urlPath,
        });
      };
      const resolveParams = createParamsResolver(buildDir);
      // Resolve generators in route order so literal and generated paths have
      // stable precedence even when different pages take different times.
      const expandEntry = (pageRoute: (typeof pageRoutes)[number]) => {
        const { entryName, entryPath } = pageRoute;
        const agreedRoutes = agreedRouteMap[entryName];
        const entryOptions =
          intermediateOptions[entryName] ??
          intermediateOptions[pageRoute.urlPath];
        if (entryOptions === undefined || entryOptions === false) {
          return;
        }

        if (isDynamicUrl(pageRoute.urlPath)) {
          recordUnresolved(entryName, pageRoute.urlPath);
          return;
        }
        const {
          routes: explicitRoutes = [],
          headers = {},
          hydrate = true,
        } = entryOptions === true ? {} : entryOptions;
        const selected = agreedRoutes && selectRoutesForSSG(agreedRoutes);
        const explicit = new Set<string>();
        const patterns = new Map<
          AgreedRoute,
          Exclude<SSGRouteOptions, string>
        >();
        for (const route of explicitRoutes) {
          const target = makeRoute(pageRoute, route, headers, hydrate);
          if (isDynamicUrl(target.urlPath)) {
            // A pattern is finite only when its own page supplies ssgParams.
            const generator = selected?.find(
              page =>
                page.ssgParams &&
                makeRoute(pageRoute, page.path || '/').urlPath ===
                  target.urlPath,
            );
            if (generator === undefined)
              recordUnresolved(entryName, target.urlPath);
            else if (typeof route === 'object') patterns.set(generator, route);
            continue;
          }
          explicit.add(target.urlPath);
          ssgRoutes.push(target);
        }

        if (selected === undefined) {
          if (explicitRoutes.length === 0) {
            ssgRoutes.push({
              ...pageRoute,
              output: entryPath,
              headers,
              hydrate,
            });
          }
          return;
        }

        const seen = new Set(explicit);
        // A literal page takes precedence over a parameter or splat at the
        // same URL. It cannot prove the dynamic page was enumerated.
        if (explicit.size > 0) {
          for (const route of selected) {
            if (!isDynamicUrl(route.path || '/')) {
              explicit.delete(makeRoute(pageRoute, route.path || '/').urlPath);
            }
          }
        }
        return Array.fromAsync(selected, route => {
          const hasParams = Boolean(route.ssgParams);
          const routePath = route.path || '/';
          if (!hasParams && isDynamicUrl(routePath)) {
            const { urlPath } = makeRoute(pageRoute, routePath);
            if (!hasExplicitExpansion(urlPath, explicit)) {
              recordUnresolved(entryName, urlPath);
            }
            return;
          }
          if (!hasParams && explicitRoutes.length > 0) return;

          const pattern = patterns.get(route);
          const addDocument = (url: string) => {
            const target = makeRoute(
              pageRoute,
              pattern !== undefined ? { ...pattern, url } : url,
              headers,
              hydrate,
            );
            if (seen.has(target.urlPath)) return;
            seen.add(target.urlPath);
            if (hasParams && (pattern?.output ?? '') === '') {
              // A slug such as "release.v1" is a directory, not a filename.
              target.output = `${target.output}/index.html`;
            }
            ssgRoutes.push(target);
          };
          if (!hasParams) return addDocument(routePath);
          return resolveParams(entryName, route).then(paths =>
            paths.forEach(addDocument),
          );
        });
      };

      const render = () => {
        const expected = planDocuments(ssgRoutes, spec.routes);

        for (const ssgRoute of ssgRoutes) {
          if (pageRoutes[exist(ssgRoute, pageRoutes)]?.isSSR === true) {
            throw new Error(
              `SSG and SSR cannot share ${ssgRoute.urlPath} in entry ${ssgRoute.entryName}`,
            );
          }
          if (ssgRoute.isSSR === true) {
            logger.warn(
              `SSG document ${ssgRoute.urlPath} overrides SSR inherited from ${ssgRoute.entryName}`,
            );
          }
          ssgRoute.isSSR = false;
        }

        const documents =
          ssgRoutes.length === 0
            ? Promise.resolve([])
            : createServer(
                appContext,
                ssgRoutes,
                pageRoutes,
                apiRoutes,
                resolvedConfig,
              );
        return documents.then(htmlAry => {
          const skipped = writeHtmlFile(htmlAry, expected, buildDir);
          replaceRoute(
            ssgRoutes.filter((_, index) => htmlAry[index] !== undefined),
            spec.routes,
          );

          writeJSONSpec(buildDir, {
            ...spec,
            ssg: {
              version: 1,
              expected,
              skipped,
              unresolved: [...unresolved.values()],
            },
          });

          logger.info('ssg Compiled successfully');
        });
      };
      return Array.fromAsync(pageRoutes, expandEntry).then(render);
    };

    api.onAfterBuild(() => Promise.try(build));
  },
});

export default ssgPlugin;
