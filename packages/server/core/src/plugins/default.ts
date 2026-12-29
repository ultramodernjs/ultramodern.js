import type { Logger } from '@modern-js/types';
import type { ServerPlugin } from '../types';
import { compatPlugin } from './compat';
import { logPlugin } from './log';
import {
  initMonitorsPlugin,
  injectloggerPlugin,
  injectServerTiming,
} from './monitors';
import { processedByPlugin } from './processedBy';
import {
  type InjectRenderHandlerOptions,
  injectRenderHandlerPlugin,
} from './render';
import { injectRoutePlugin } from './route';

export type CreateDefaultPluginsOptions = InjectRenderHandlerOptions & {
  logger?: Logger | false;
};

function createSilenceLogger() {
  return new Proxy(
    {},
    {
      get: () => () => {
        // do nothing
      },
    },
  ) as Logger;
}

export function createDefaultPlugins(
  options: CreateDefaultPluginsOptions = {},
) {
  const plugins: ServerPlugin[] = [
    compatPlugin(),
    logPlugin(),
    initMonitorsPlugin(),
    injectRenderHandlerPlugin(options),
    injectloggerPlugin(options.logger || createSilenceLogger()),
    injectServerTiming(),
    processedByPlugin(),
    injectRoutePlugin(),
  ];

  return plugins;
}
