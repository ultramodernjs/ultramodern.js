import { defineRuntimeConfig, type RuntimePlugin } from '@modern-js/runtime';

const initPlugin = (): RuntimePlugin => ({
  name: 'init-plugin',
  setup: api => {
    api.onBeforeRender(context => {
      context.initialData = {
        data: 'init data',
      };
    });
  },
});
export default defineRuntimeConfig({
  plugins: [initPlugin()],
});
