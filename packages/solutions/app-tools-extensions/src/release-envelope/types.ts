import type {
  RendererIdentity,
  RendererProfile,
  RendererRouterBindings,
} from '@modern-js/backend-federation-contracts';
import type { SSGFinalization } from '@modern-js/types';

import {
  MICROVERTICAL_RELEASE_ENVELOPE_KIND,
  MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION,
  SHELL_RELEASE_ENVELOPE_KIND,
} from './contract.mjs';

export {
  MICROVERTICAL_RELEASE_ENVELOPE_KIND,
  MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION,
  SHELL_RELEASE_ENVELOPE_KIND,
};

export type ReleaseEnvelopeKind =
  | typeof MICROVERTICAL_RELEASE_ENVELOPE_KIND
  | typeof SHELL_RELEASE_ENVELOPE_KIND;

export const MICROVERTICAL_RELEASE_TARGETS = ['node', 'cloudflare'] as const;

export type MicroVerticalReleaseTarget =
  (typeof MICROVERTICAL_RELEASE_TARGETS)[number];

export type MicroVerticalReleaseIdentity = {
  unitId: string;
  buildMarker: string;
  sourceRevision: string;
  releaseVersion: string;
};

export type MicroVerticalReleaseArtifactInput = {
  logicalPath: string;
  runtime: string;
};

export type MicroVerticalReleaseFileArtifact =
  MicroVerticalReleaseArtifactInput & {
    kind: 'file';
    byteLength: number;
    sha256: string;
  };

export type MicroVerticalReleaseSymbolicLinkArtifact =
  MicroVerticalReleaseArtifactInput & {
    kind: 'symbolic-link';
    linkTarget: string;
    targetKind: 'directory' | 'file';
    targetLogicalPath: string;
  };

export type MicroVerticalReleaseArtifact =
  MicroVerticalReleaseFileArtifact | MicroVerticalReleaseSymbolicLinkArtifact;

export type MicroVerticalReleaseArtifactInputs = {
  artifacts: MicroVerticalReleaseArtifactInput[];
  surfaces: MicroVerticalReleaseSurfaces;
};

export type StaticDocument = SSGFinalization['expected'][number] & {
  hydrate: boolean;
};

export type StaticReleaseMode = 'node' | 'worker' | 'assets-only';

export type StaticReleaseDocuments = {
  mode: StaticReleaseMode;
  phase: 'build' | 'staged';
  documents: StaticDocument[];
  clientExecution: string[];
  producer: boolean;
  consumer: boolean;
};

export type MicroVerticalReleaseSurfaces = {
  uiClient: string[];
  ssr: string[];
  apiBackend: string[];
  staticDocuments?: StaticReleaseDocuments;
  backendFederation?: {
    manifest: string;
    container: string;
  };
};

export type MicroVerticalReleaseUi = {
  rendererIdentity: RendererIdentity;
  rendererProfile: RendererProfile;
  routerBindings: RendererRouterBindings;
};

/** A Shell consumes remotes; it never publishes a backend federation pair. */
export type ShellReleaseSurfaces = {
  uiClient: string[];
  ssr: string[];
  apiBackend: string[];
};

export type ReleaseSurfaces =
  MicroVerticalReleaseSurfaces | ShellReleaseSurfaces;

export type MicroVerticalReleaseEnvelopePayload = {
  schemaVersion: typeof MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION;
  kind: typeof MICROVERTICAL_RELEASE_ENVELOPE_KIND;
  target: MicroVerticalReleaseTarget;
  identity: MicroVerticalReleaseIdentity;
  ui?: MicroVerticalReleaseUi;
  artifacts: MicroVerticalReleaseArtifact[];
  surfaces: MicroVerticalReleaseSurfaces;
};

export type MicroVerticalReleaseEnvelope =
  MicroVerticalReleaseEnvelopePayload & {
    envelopeDigest: string;
  };

export type ShellReleaseEnvelopePayload = {
  schemaVersion: typeof MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION;
  kind: typeof SHELL_RELEASE_ENVELOPE_KIND;
  target: MicroVerticalReleaseTarget;
  identity: MicroVerticalReleaseIdentity;
  ui?: MicroVerticalReleaseUi;
  artifacts: MicroVerticalReleaseArtifact[];
  surfaces: ShellReleaseSurfaces;
};

export type ShellReleaseEnvelope = ShellReleaseEnvelopePayload & {
  envelopeDigest: string;
};

export type ReleaseEnvelopePayload =
  MicroVerticalReleaseEnvelopePayload | ShellReleaseEnvelopePayload;

export type ReleaseEnvelope =
  MicroVerticalReleaseEnvelope | ShellReleaseEnvelope;

export type CreateMicroVerticalReleaseEnvelopeInput = {
  artifactRoot: string;
  target: MicroVerticalReleaseTarget;
  identity: MicroVerticalReleaseIdentity;
  ui?: MicroVerticalReleaseUi;
  artifacts: MicroVerticalReleaseArtifactInput[];
} & (
  | {
      kind?: typeof MICROVERTICAL_RELEASE_ENVELOPE_KIND;
      surfaces: MicroVerticalReleaseSurfaces;
    }
  | {
      kind: typeof SHELL_RELEASE_ENVELOPE_KIND;
      surfaces: ShellReleaseSurfaces;
    }
);

export type VerifyMicroVerticalReleaseEnvelopeOptions = {
  artifactRoot: string;
  logicalPathForArtifact?: (artifact: MicroVerticalReleaseArtifact) => string;
  expectedTarget?: MicroVerticalReleaseTarget;
  expectedKind?: ReleaseEnvelopeKind;
  expectedRendererIdentity?: RendererIdentity;
  expectedRendererProfile?: RendererProfile;
};
