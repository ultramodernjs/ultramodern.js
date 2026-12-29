import type { TopologyApp } from '../workspace-topology';

const hasEntries = (value: unknown) =>
  Array.isArray(value)
    ? value.length > 0
    : value !== null && typeof value === 'object'
      ? Object.keys(value).length > 0
      : Boolean(value);

/**
 * Decide whether to install the generated browser plugin, before that plugin
 * injects its own shares, runtime plugins and asynchronous entry. A named
 * container is not a producer. Never discard unknown or dynamic options.
 */
export function resolveBrowserFederationDemand({
  app,
  config,
}: {
  // Descriptors have expose paths; topology records their published names.
  app?: Pick<TopologyApp, 'moduleFederation' | 'verticalRefs'> & {
    exposes?: unknown;
  };
  config?: unknown;
}) {
  const options =
    config !== null && typeof config === 'object'
      ? (config as { exposes?: unknown; remotes?: unknown })
      : undefined;
  const producer =
    hasEntries(app?.exposes) ||
    hasEntries(app?.moduleFederation?.exposes) ||
    hasEntries(options?.exposes);
  const consumer =
    hasEntries(app?.verticalRefs) ||
    hasEntries(app?.moduleFederation?.verticalRefs) ||
    hasEntries(app?.moduleFederation?.remotes) ||
    hasEntries(options?.remotes);
  const enabled =
    producer ||
    consumer ||
    (options === undefined
      ? Boolean(config)
      : Object.entries(options).some(([key, value]) => {
          switch (key) {
            case 'name':
            case 'filename':
              return false;
            case 'bridge':
              return value !== null && typeof value === 'object'
                ? Object.entries(value).some(
                    ([key, flag]) =>
                      key !== 'enableBridgeRouter' || flag !== false,
                  )
                : value !== undefined;
            case 'shared':
            case 'runtimePlugins':
            case 'exposes':
            case 'remotes':
              return hasEntries(value);
            default:
              return value !== undefined && value !== false;
          }
        }));
  return { producer, consumer, enabled };
}
