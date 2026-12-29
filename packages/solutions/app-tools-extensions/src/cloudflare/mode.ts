import type { CloudflareWorkerDeployConfig } from '../config';

export type CloudflarePublicationMode = 'worker' | 'assets-only';

/** Request SSR and Worker dispatch are independent. Never infer static
 * delivery from a missing Worker entry or an empty list of bundles. */
export function resolveCloudflareMode(
  worker?: Pick<CloudflareWorkerDeployConfig, 'mode' | 'ssr'>,
): CloudflarePublicationMode {
  const mode = worker?.mode;
  if (mode === undefined || mode === 'worker') return 'worker';
  if (mode !== 'assets-only') {
    throw new Error("deploy.worker.mode must be 'worker' or 'assets-only'.");
  }
  if (worker?.ssr === true) {
    throw new Error(
      "deploy.worker.ssr: true requires deploy.worker.mode: 'worker', not 'assets-only'.",
    );
  }
  return mode;
}
