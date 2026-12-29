import type { RendererProfile } from '@modern-js/backend-federation-contracts';
import { resolveCloudflareMode } from '../cloudflare/mode';
import type {
  CloudflareWorkerDeployConfig,
  NodePublicAssetConfig,
} from '../config';
import {
  NODE_PUBLIC_ASSET_SCOPE,
  normalizeDeclaredPublicAssets,
  resolveAddedDeclaredPublicAssetPaths,
} from '../deploy-output/public-assets';
import {
  type DeployOutputContext,
  getDeployingTarget,
  getDeployStagingDirectory,
  type ResolvedDeployTarget,
} from '../deploy-output/target';
import { assertDeploymentSource } from './deployment-source';
import {
  emitFrameworkMicroVerticalReleaseEnvelope,
  emitNodeStagedReleaseEnvelope,
  verifyBuildOutputReleaseEnvelope,
  verifyNodeReleaseEnvelopeStaging,
} from './framework-output';

export interface ReleaseEnvelopeConfig {
  deploy?: {
    releaseEnvelopeRole?: 'microvertical' | 'shell';
    node?: { publicAssets?: NodePublicAssetConfig[] };
    worker?: Pick<CloudflareWorkerDeployConfig, 'mode' | 'ssr'>;
  };
}

export interface ReleaseEnvelopeAppContext extends DeployOutputContext {
  apiOnly: boolean;
  appDirectory: string;
  distDirectory: string;
  metaName: string;
  deployTarget?: ResolvedDeployTarget;
}

export interface ReleaseEnvelopePluginApi<
  Config extends ReleaseEnvelopeConfig = ReleaseEnvelopeConfig,
> {
  getAppContext(): ReleaseEnvelopeAppContext;
  getNormalizedConfig(): Config;
  onAfterBuild(handler: () => Promise<void>): void;
  onBeforeDeploy(handler: () => Promise<void>): void;
  onAfterDeploy(handler: () => Promise<void>): void;
}

export interface ReleaseEnvelopePlugin<
  Config extends ReleaseEnvelopeConfig = ReleaseEnvelopeConfig,
> {
  name: string;
  pre: string[];
  post?: string[];
  usePlugins?: ReleaseEnvelopePlugin<Config>[];
  setup(api: ReleaseEnvelopePluginApi<Config>): void;
}

const RELEASE_ENVELOPE_PLUGIN = '@modern-js/ultramodern-release-envelope';

/** Hash the finished build. Deployment checks must precede app-tools' deploy
 * plugin, but application plugins that follow app-tools still write output:
 * Module Federation adds the server entry to the browser manifests and MCP Apps
 * packages its plugin. Nothing may depend on this last build step. */
const createBuildSealPlugin = <Config extends ReleaseEnvelopeConfig>(
  resolveRendererProfile?: (config: Config) => RendererProfile,
): ReleaseEnvelopePlugin<Config> => ({
  name: `${RELEASE_ENVELOPE_PLUGIN}-build`,
  pre: [
    RELEASE_ENVELOPE_PLUGIN,
    '@modern-js/mcp-apps',
    '@modern-js/plugin-module-federation-ssr',
  ],
  setup(api) {
    api.onAfterBuild(async () => {
      const { apiOnly, appDirectory, distDirectory, deployTarget } =
        api.getAppContext();
      const target = deployTarget?.target;
      if (target !== 'node' && target !== 'cloudflare') return;
      const config = api.getNormalizedConfig();
      const role = config.deploy?.releaseEnvelopeRole;
      await emitFrameworkMicroVerticalReleaseEnvelope({
        apiOnly,
        appDirectory,
        distDirectory,
        ...(role !== undefined ? { role } : {}),
        // A local compile may have a workspace identity but cannot be promoted.
        requirePromotable: false,
        target,
        mode:
          target === 'node'
            ? 'node'
            : resolveCloudflareMode(config.deploy?.worker),
        ...(!apiOnly && resolveRendererProfile !== undefined
          ? {
              expectedRendererProfile: resolveRendererProfile(config),
            }
          : {}),
      });
    });
  },
});

export const createUltramodernReleaseEnvelopePlugin = <
  Config extends ReleaseEnvelopeConfig,
>({
  resolveRendererProfile,
}: {
  resolveRendererProfile?: (config: Config) => RendererProfile;
} = {}): ReleaseEnvelopePlugin<Config> => ({
  name: RELEASE_ENVELOPE_PLUGIN,
  pre: [
    '@modern-js/backend-federation-build',
    '@modern-js/plugin-bff',
    '@modern-js/plugin-ssg',
    '@modern-js/deploy-output-aliases',
    '@modern-js/deploy-output-public-assets',
  ],
  post: ['@modern-js/plugin-deploy'],
  usePlugins: [createBuildSealPlugin(resolveRendererProfile)],
  setup(api) {
    api.onBeforeDeploy(async () => {
      const context = api.getAppContext();
      if (getDeployingTarget(context) !== 'node') return;
      const config = api.getNormalizedConfig();
      await assertDeploymentSource(
        await verifyBuildOutputReleaseEnvelope(
          context.distDirectory,
          'node',
          'node',
        ),
        context,
        config.deploy?.releaseEnvelopeRole,
        context.apiOnly ? undefined : resolveRendererProfile?.(config),
      );
    });

    api.onAfterDeploy(async () => {
      const appContext = api.getAppContext();
      if (getDeployingTarget(appContext) !== 'node') {
        return;
      }
      const { appDirectory, distDirectory } = appContext;
      const outputDirectory = getDeployStagingDirectory(appContext, 'node');
      const releaseEnvelope = await emitNodeStagedReleaseEnvelope({
        // The Node deploy output is a copy of dist, so a declared file
        // added output exactly when dist has no file at its path.
        declaredPublicAssets: await resolveAddedDeclaredPublicAssetPaths({
          appDirectory,
          assets: normalizeDeclaredPublicAssets(
            api.getNormalizedConfig().deploy?.node?.publicAssets,
            NODE_PUBLIC_ASSET_SCOPE,
          ),
          generatedRoot: distDirectory,
          scope: NODE_PUBLIC_ASSET_SCOPE,
        }),
        distDirectory,
        outputDirectory,
      });
      if (releaseEnvelope !== undefined) {
        await verifyNodeReleaseEnvelopeStaging({
          outputDirectory,
        });
      }
    });
  },
});
