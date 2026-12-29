import type { ServerCompilerProvider } from '@modern-js/app-tools-extensions/server-compiler/types';
import type { BuilderConfig } from '@modern-js/builder';
import type { UnwrapBuilderConfig } from '../utils';

type BuilderToolsConfig = UnwrapBuilderConfig<BuilderConfig, 'tools'>;

export interface ToolsUserConfig extends BuilderToolsConfig {
  /** Compiler provider for BFF and custom-server config, checks and DTS. */
  serverCompiler?: ServerCompilerProvider;
}
