import type { Context, ServerPlugin } from '../types';

export const faviconPlugin = (): ServerPlugin => ({
  name: '@modern-js/plugin-favicon',

  setup(api) {
    api.onPrepare(() => {
      const { middlewares } = api.getServerContext();

      middlewares.push({
        name: 'favicon-fallback',
        path: '/favicon.ico',
        handler(c: Context) {
          try {
            return Promise.resolve(c.body(null, 204));
          } catch (error) {
            return Promise.reject(error);
          }
        },
      });
    });
  },
});
