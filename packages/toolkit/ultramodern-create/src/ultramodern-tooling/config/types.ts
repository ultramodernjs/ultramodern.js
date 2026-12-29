import type {
  ResolvedPackageSource,
  WorkspaceApp,
} from '../../ultramodern-workspace/types';

export type UltramodernToolingConfigApp = {
  id: string;
  kind: WorkspaceApp['kind'];
  path: string;
  package?: string;
  packageSuffix?: string;
  displayName?: string;
  domain?: WorkspaceApp['domain'];
  surfaceProfile?: WorkspaceApp['surfaceProfile'];
  deliveryUnitKind?: WorkspaceApp['deliveryUnitKind'];
  deliveryUnit?: WorkspaceApp['deliveryUnit'];
  renderer?: WorkspaceApp['renderer'];
  rendererIdentity?: WorkspaceApp['rendererIdentity'];
  rendererIdentities?: WorkspaceApp['rendererIdentities'];
  rendererProfile?: WorkspaceApp['rendererProfile'];
  routerBindings?: WorkspaceApp['routerBindings'];
  rendererCapabilities?: WorkspaceApp['rendererCapabilities'];
  port?: number;
  portEnv?: string;
  moduleFederation?: {
    role?: 'host' | 'remote';
    name?: string;
    exposes?: string[];
    exposePaths?: WorkspaceApp['exposes'];
    verticalRefs?: WorkspaceApp['verticalRefs'];
    hostOnly?: boolean;
    noExposes?: boolean;
  };
  api?: WorkspaceApp['api'];
};

export type UltramodernToolingConfig = {
  workspace: {
    packageScope: string;
  };
  packageSource?: ResolvedPackageSource;
  features: {
    tailwind: boolean;
  };
  inheritedWorkspaceDependencies: Record<string, string>;
  topology: {
    apps: UltramodernToolingConfigApp[];
  };
};
