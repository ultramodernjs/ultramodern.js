import type { RendererProfile } from '@modern-js/backend-federation-contracts';
import type { NodePublicAssetConfig } from '../config';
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
  post: string[];
  setup(api: ReleaseEnvelopePluginApi<Config>): void;
}

export const createUltramodernReleaseEnvelopePlugin = <
  Config extends ReleaseEnvelopeConfig,
>({
  resolveRendererProfile,
}: {
  resolveRendererProfile?: (config: Config) => RendererProfile;
} = {}): ReleaseEnvelopePlugin<Config> => ({
  name: '@modern-js/ultramodern-release-envelope',
  pre: [
    '@modern-js/backend-federation-build',
    '@modern-js/plugin-bff',
    '@modern-js/plugin-ssg',
    '@modern-js/deploy-output-aliases',
    '@modern-js/deploy-output-public-assets',
  ],
  post: ['@modern-js/plugin-deploy'],
  setup(api) {
    const emitBuildEnvelope = async (
      target: 'node' | 'cloudflare',
      requirePromotable = true,
    ) => {
      const { apiOnly, appDirectory, distDirectory } = api.getAppContext();
      const config = api.getNormalizedConfig();
      const role = config.deploy?.releaseEnvelopeRole;
      await emitFrameworkMicroVerticalReleaseEnvelope({
        apiOnly,
        appDirectory,
        distDirectory,
        ...(role !== undefined ? { role } : {}),
        requirePromotable,
        target,
        ...(!apiOnly && resolveRendererProfile !== undefined
          ? {
              expectedRendererProfile: resolveRendererProfile(config),
            }
          : {}),
      });
    };

    api.onAfterBuild(async () => {
      const configuredTarget = api.getAppContext().deployTarget?.target;
      if (configuredTarget !== 'node' && configuredTarget !== 'cloudflare') {
        return;
      }
      // A plain `modern build` is the development path: a dirty or non-Git
      // checkout resolves to the `workspace` source revision, which is not
      // promotable but must still build. Deploy re-emits the envelope and
      // verifies it, so the release gate keeps its teeth there.
      await emitBuildEnvelope(configuredTarget, false);
    });

    api.onBeforeDeploy(async () => {
      const configuredTarget = getDeployingTarget(api.getAppContext());
      if (configuredTarget !== 'node') {
        return;
      }
      await emitBuildEnvelope(configuredTarget);
      const { distDirectory } = api.getAppContext();
      await verifyBuildOutputReleaseEnvelope(distDirectory, configuredTarget);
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
