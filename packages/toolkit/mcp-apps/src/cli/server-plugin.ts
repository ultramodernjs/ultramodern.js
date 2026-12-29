import path from 'node:path';
import type { Context, Next, ServerPlugin } from '@modern-js/server-runtime';
import {
  createUiViewHandler,
  type RegisterUiOptions,
} from '../server/resources';

export interface McpAppsServerOptions {
  developmentManifest?: string;
}

export default (options: McpAppsServerOptions = {}): ServerPlugin => ({
  name: '@modern-js/mcp-apps/server-plugin',
  setup(api) {
    api.onPrepare(() => {
      const { middlewares, distDirectory } = api.getServerContext();
      const { developmentManifest } = options;
      let uiOptions: RegisterUiOptions;
      if (developmentManifest !== undefined && developmentManifest !== '') {
        uiOptions = { manifest: developmentManifest, mode: 'development' };
      } else {
        if (distDirectory === undefined)
          throw new Error('MCP Apps requires a production output directory');
        uiOptions = {
          manifest: path.join(distDirectory, 'mcp-apps/ui-manifest.json'),
          mode: 'production',
        };
      }
      const handleView = createUiViewHandler(uiOptions);
      middlewares.push({
        name: 'mcp-apps-context',
        before: ['bind-bff', 'hono-bff-api'],
        handler: async (context: Context, next: Next) => {
          const response = await handleView(context.req.raw);
          if (response !== undefined) return response;
          context.set('locals', {
            ...context.get('locals'),
            modernMcpApps: uiOptions,
          });
          await next();
          return undefined;
        },
      });
    });
  },
});
