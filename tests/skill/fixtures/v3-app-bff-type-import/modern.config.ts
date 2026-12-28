import { appTools, defineConfig } from '@modern-js/app-tools';
import type { default as BffPlugin } from '@modern-js/plugin-bff';

export type Plugin = ReturnType<typeof BffPlugin>;

export default defineConfig({
  plugins: [appTools()],
});
