import type { RuntimePlugin, RuntimePluginExtends } from '../../types/runtime';

export type RuntimeRunOptions<Extends extends RuntimePluginExtends> = {
  config: Record<string, any>;
  plugins: RuntimePlugin<Extends>[];
  handleSetupResult?: (
    params: any,
    api: Record<string, any>,
  ) => Promise<void> | void;
};
