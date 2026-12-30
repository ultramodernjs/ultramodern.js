/**
 * Every version pin and skill-repo commit hash baked into generated
 * UltraModern workspaces lives here. Values must stay in lockstep with the
 * checked-in templates under templates/ and template-workspace/.
 */
export const TANSTACK_ROUTER_VERSION = '1.170.46';
export const TANSTACK_ROUTER_CORE_VERSION = '1.171.39';
export const TANSTACK_HISTORY_VERSION = '1.162.5';
export const MODULE_FEDERATION_VERSION = '2.9.3';
// Fork release identities advance independently of the upstream MF protocol.
export const MODULE_FEDERATION_BRIDGE_REACT_FORK_VERSION = '2.9.5';
export const MODULE_FEDERATION_RUNTIME_FORK_VERSION = '2.9.5';
// All three aliases share the corrected upstream 2.9.3 sidecar graph. Fork
// versions advance independently because earlier published bytes are immutable.
export const MODULE_FEDERATION_MODERN_JS_V3_FORK_VERSION = '2.9.6';
// Not older than 2.3.6: earlier releases lose Module Federation providers when
// a build restarts from the persistent cache.
export const RSPACK_VERSION = '2.4.0';
export const RSBUILD_VERSION = '2.4.0';
export const ZEPHYR_RSPACK_PLUGIN_VERSION = '1.11.1';
export const ZEPHYR_AGENT_VERSION = '1.11.1';
export const WRANGLER_VERSION = '4.177.0';
export const CLOUDFLARE_COMPATIBILITY_DATE = '2026-06-02';
export const TAILWIND_VERSION = '4.3.5';
export const RSBUILD_PLUGIN_TAILWINDCSS_VERSION = '2.0.5';
// FORK: upstream Modern.js has no Effect lane at all. `EFFECT_VERSION` is the
// single source of truth for the fork's lockstep Effect cohort — moving it
// requires moving the exact `effect` and `@effect/opentelemetry` peer and
// development pins of the canonical BFF packages in the same commit. Upstream
// Effect 4 builds router params by assignment without string code generation.
// The cohort consumes upstream Effect without a patch or sidecar.
// See FORK-DIVERGENCE.md, packages/toolkit/ultramodern-create.
export const EFFECT_VERSION = '4.2.2';
// These exact registry releases supersede corrections retained in the signed
// support v4 descriptor. Historical archives are not current install requests.
export const NATIVE_REGISTRY_RELEASES = Object.freeze({
  '@effect/opentelemetry': EFFECT_VERSION,
  '@rstest/core': '1.0.0',
  'ioredis-mock': '9.0.0',
  '@types/ioredis-mock': '8.2.9',
});
export function nativeRegistryVersion(name: string): string | undefined {
  return Object.hasOwn(NATIVE_REGISTRY_RELEASES, name)
    ? NATIVE_REGISTRY_RELEASES[name as keyof typeof NATIVE_REGISTRY_RELEASES]
    : undefined;
}
export const EFFECT_TSGO_VERSION = '0.80.0';
export const TSRS_VERSION = '7.1.0';
export const COMPILER_TRUST_EXCEPTIONS = Object.freeze([]);
// Metadata tooling uses the stable TypeScript package, independently of tsrs.
export const TYPESCRIPT_VERSION = '7.1.2';
export const OXLINT_VERSION = '1.99.0';
export const OXFMT_VERSION = '0.84.0';
export const ULTRACITE_VERSION = '8.4.2';
export const LEFTHOOK_VERSION = '2.3.3';
export const I18NEXT_VERSION = '27.2.17';
export const MODULE_FEDERATION_NODE_VERSION = '2.7.53';
// Match Wrangler’s exact Miniflare dependency.
export const MINIFLARE_VERSION = '5.20261217.1';
// Metadata for Miniflare's exact nested dependency, not a generated direct
// dependency or a binary override. Miniflare resolves its own workerd package.
export const WORKERD_VERSION = '1.20261217.1';
// Match the current Workers API types without replacing Wrangler’s runtime.
export const CLOUDFLARE_WORKERS_TYPES_VERSION = '5.20261223.1';
// Platform Baseline producer pins are exact (CONTEXT.md: "pinned platform-wide";
// baseline reclassification MV-G16-R). Composition-time singletons like React
// never float; the cohort advances centrally as an exact bump.
export const REACT_VERSION = '19.3.1';
export const REACT_DOM_VERSION = '19.3.1';
export const TYPES_NODE_VERSION = '26.6.12';
export const TYPES_REACT_VERSION = '19.3.4';
export const TYPES_REACT_DOM_VERSION = '19.3.0';
export const NODE_VERSION = '26.15.1';
export const PNPM_VERSION = '12.31.0';
// Braces has no upstream depth-guard release; this reviewed sidecar
// carries the reviewed parser and AST walker fix. Sharp uses its native fix.
export const BRACES_FORK_VERSION = '3.0.4';
// The generated resolver policy is also a runtime consumer of exact sidecars.
export const ULTRAMODERN_SIDECAR_OVERRIDES = {
  'braces@>=3.0.0 <3.0.4': `npm:@bleedingdev/braces@${BRACES_FORK_VERSION}`,
} as const;
export const SHARP_VERSION = '0.35.6';
// Required exact peer of @modern-js/app-tools-extensions' native server
// compiler; support metadata selects the corrected archive for this version.
export const RSBUILD_PLUGIN_DTS_VERSION = '1.0.7';
export const RSLIB_CORE_VERSION = '1.0.7';

export const ULTRAMODERN_PACKAGE_PINS = {
  appDependencies: {
    // Generated apps never install react-router — TanStack Router is the
    // frontend router — yet `@module-federation/bridge-react` must stay a
    // direct dependency: the MF plugin only honours `enableBridgeRouter: false`
    // by aliasing bridge-react to its router-free `base` entry when it finds
    // the package in the app's own `package.json`. Drop it and the default,
    // `react-router-dom`-importing entry is bundled again.
    '@module-federation/bridge-react': `npm:@bleedingdev/mf-bridge-react@${MODULE_FEDERATION_BRIDGE_REACT_FORK_VERSION}`,
    '@module-federation/modern-js-v3': `npm:@bleedingdev/mf-modern-js-v3@${MODULE_FEDERATION_MODERN_JS_V3_FORK_VERSION}`,
    '@module-federation/runtime': `npm:@bleedingdev/mf-runtime@${MODULE_FEDERATION_RUNTIME_FORK_VERSION}`,
    '@tanstack/react-router': TANSTACK_ROUTER_VERSION,
    i18next: I18NEXT_VERSION,
    react: REACT_VERSION,
    'react-dom': REACT_DOM_VERSION,
  },
  // Optional Effect peers are supplied by each Effect app using one exact package identity.
  bffEffectDependencies: {
    '@effect/opentelemetry': EFFECT_VERSION,
    effect: EFFECT_VERSION,
  },
  appDevDependencies: {
    '@effect/tsgo': EFFECT_TSGO_VERSION,
    '@rsbuild/plugin-tailwindcss': `^${RSBUILD_PLUGIN_TAILWINDCSS_VERSION}`,
    '@types/node': TYPES_NODE_VERSION,
    '@types/react': TYPES_REACT_VERSION,
    '@types/react-dom': TYPES_REACT_DOM_VERSION,
    tailwindcss: `^${TAILWIND_VERSION}`,
    tsrs: TSRS_VERSION,
    typescript: TYPESCRIPT_VERSION,
    wrangler: WRANGLER_VERSION,
    'zephyr-rspack-plugin': ZEPHYR_RSPACK_PLUGIN_VERSION,
  },
  // Declared by API apps, whose server code the native compiler emits, and
  // directly by the workspace root that hosts the framework peer.
  serverCompilerDevDependencies: {
    'rsbuild-plugin-dts': RSBUILD_PLUGIN_DTS_VERSION,
  },
  rootDevDependencies: {
    '@effect/tsgo': EFFECT_TSGO_VERSION,
    '@types/node': TYPES_NODE_VERSION,
    lefthook: LEFTHOOK_VERSION,
    miniflare: MINIFLARE_VERSION,
    oxlint: OXLINT_VERSION,
    oxfmt: OXFMT_VERSION,
    tsrs: TSRS_VERSION,
    ultracite: ULTRACITE_VERSION,
    wrangler: WRANGLER_VERSION,
    'zephyr-agent': ZEPHYR_AGENT_VERSION,
  },
  transitiveDependencies: {
    '@cloudflare/workers-types': CLOUDFLARE_WORKERS_TYPES_VERSION,
    '@module-federation/node': MODULE_FEDERATION_NODE_VERSION,
    '@tanstack/history': TANSTACK_HISTORY_VERSION,
    '@tanstack/router-core': TANSTACK_ROUTER_CORE_VERSION,
    miniflare: MINIFLARE_VERSION,
    workerd: WORKERD_VERSION,
  },
} as const;
