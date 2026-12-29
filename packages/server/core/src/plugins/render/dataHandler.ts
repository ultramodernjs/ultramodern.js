import type { ServerRoute } from '@modern-js/types';
import { MAIN_ENTRY_NAME } from '@modern-js/utils/universal/constants';
import { run } from '../../context';
import type { SSRRenderOptions } from './ssrRender';

export const dataHandler = async (
  request: Request,
  {
    routeInfo,
    serverRoutes,
    monitors,
    onError,
    onTiming,
    serverManifest,
    loaderContext,
    serverContext,
    reporter,
  }: SSRRenderOptions & {
    serverRoutes: ServerRoute[];
  },
): Promise<Response | void> => {
  const serverLoaderModule =
    serverManifest?.loaderBundles?.[routeInfo.entryName || MAIN_ENTRY_NAME];

  if (serverLoaderModule == null) {
    return;
  }

  const { routes, handleRequest } = serverLoaderModule;
  const response = (await (serverContext != null
    ? run(serverContext, execute)
    : execute())) as Response | void;

  return response;

  function execute() {
    return handleRequest({
      request,
      serverRoutes,
      context: {
        monitors,
        loaderContext,
        reporter,
      },
      onTiming,
      onError,
      routes,
    });
  }
};
