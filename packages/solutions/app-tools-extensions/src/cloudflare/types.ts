import type { BffUserConfig } from '@modern-js/server-core';
import type { ServerPlugin } from '@modern-js/types';
import type { DistPathConfig } from '@rsbuild/core';
import type { CloudflareDeployConfig } from '../config';
import type { DeployOutputContext } from '../deploy-output/target';

export interface CloudflareAppContext extends DeployOutputContext {
  apiOnly: boolean;
  appDirectory: string;
  distDirectory: string;
  serverPlugins: ServerPlugin[];
}

export interface CloudflareModernConfig {
  bff?: BffUserConfig;
  deploy?: CloudflareDeployConfig;
  server?: { publicDir?: string | string[] };
  output?: {
    assetPrefix?: string;
    distPath?: DistPathConfig;
  };
}

export interface CloudflarePresetApi {
  isPluginExists(name: string): boolean;
}

export type CloudflareDeployPreset = {
  prepare?: () => Promise<void>;
  writeOutput?: () => Promise<void>;
  genEntry?: () => Promise<void>;
  end?: () => Promise<void>;
};

export type CreateCloudflarePreset = (params: {
  appContext: CloudflareAppContext;
  modernConfig: CloudflareModernConfig;
  api: CloudflarePresetApi;
  needModernServer?: boolean;
}) => CloudflareDeployPreset;
