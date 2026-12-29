import { defineRuntimeConfig, type RuntimePlugin } from '@modern-js/runtime';

const initPlugin = (): RuntimePlugin => ({
  name: 'init-plugin',
  setup: api => {
    api.onBeforeRender(async context => {
      const { request } = context.requestContext!;

      if (context.isBrowser && !Boolean(context.initialData?.['name'])) {
        context.initialData = {
          ...context.initialData,
          name: 'client',
        };
      } else if (!Boolean(request.query['browser'])) {
        context.initialData = {
          ...(context.initialData || {}),
          name: 'server',
        };
      }

      return {};
    });
  },
});
export default defineRuntimeConfig({
  plugins: [initPlugin()],
});
