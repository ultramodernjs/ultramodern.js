import type { CLIPlugin, CLIPluginExtends } from '../../types/cli';
export interface CLIOptions<
  Extends extends CLIPluginExtends = CLIPluginExtends,
> {
  cwd?: string | undefined;
  version?: string | undefined;
  metaName?: string;
  /**
   * The initial log message when CLI started
   */
  initialLog?: string | undefined;
  /**
   * other config, overrides config file content
   */
  config?: Extends['config'];
  configFile: string | false;
  internalPlugins?: CLIPlugin<Extends>[];
  handleSetupResult?: (
    params: any,
    api: Record<string, any>,
  ) => Promise<void> | void;
}

export type LoadedConfig<T> = {
  packageName: string;
  configFile: string | false;
  config: T;
  pkgConfig?: T | undefined;
  jsConfig?: T | undefined;
};

export interface CLIRunOptions<
  Extends extends CLIPluginExtends = CLIPluginExtends,
> extends CLIOptions<Extends> {
  command: string;
}
