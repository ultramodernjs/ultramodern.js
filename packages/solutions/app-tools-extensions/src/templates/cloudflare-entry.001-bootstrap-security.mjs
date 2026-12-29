/**
 * Serialized deploy output: absent resources are omitted, not empty objects.
 * @typedef {{entryName: string, worker?: string, routeDataWorker?: string, responseHeaders?: Record<string, string>}} DispatchRoute
 * @typedef {{renderer: string, appId: string, entryName: string, protocolVersion: number, buildId: string}} DispatchIdentity
 * @typedef {Record<string, unknown> | undefined} DispatchEnv
 * @typedef {{waitUntil(task: Promise<unknown>): void}} DispatchContext
 * @typedef {{boundaryId: string, remote: string, expose: string}} FragmentIdentity
 * @typedef {FragmentIdentity & {path: string}} FragmentDefinition
 * @typedef {DispatchRoute & {urlPath: string, entryPath?: string, isSSG: boolean, isSPA: boolean, isSSR: boolean, workerExists: boolean}} WorkerRoute
 * @typedef {{html: Record<string, string>, routeManifest?: string, loadableStats?: string, federationRemotes?: string}} WorkerResources
 * @typedef {{name: string, exposes: {path: string, css: string[]}[], routeCss: string[]}} WorkerFederationManifest
 * @typedef {{binding: string, interface: 'fetch'} & (
 *   {service: string, prefix: string, fragments?: FragmentDefinition[], vpcServiceId?: never} |
 *   {service: string, prefix?: never, fragments: FragmentDefinition[], vpcServiceId?: never} |
 *   {vpcServiceId: string, prefix: string, service?: never, fragments?: never}
 * )} WorkerBinding
 * @typedef {{i18nextDetector: boolean, languages: string[], fallbackLanguage: string,
 *   detection: {order: string[], lookupQuerystring: string, lookupCookie: string, lookupHeader: string},
 *   ignoreRedirectRoutes: string[], staticRoutePrefixes: string[], localisedUrls?: Record<string, Record<string, string>>}} WorkerLocale
 * @typedef {{assets: boolean, allowedOrigins: string[], allowedMethods: string[], allowedHeaders: string[], reason?: string}} WorkerCors
 * @typedef {{cors: WorkerCors, reason?: string} & ({enabled: false} | {
 *   enabled: true,
 *   headers: {referrerPolicy: string | false, contentTypeOptions: string | false, permissionsPolicy: string | false},
 *   contentSecurityPolicy: {mode: 'off' | 'report-only' | 'enforce', directives: Record<string, string[]>, reason?: string},
 *   noindex: {workersDev: boolean, localhost: boolean, previewHostnames: string[], reason?: string}
 * })} WorkerSecurity
 * @typedef {{name: string, version: string}} RendererPackage
 * @typedef {RendererPackage & {coreName: string, coreVersion: string}} RendererRouter
 * @typedef {RendererRouter & {framework: string}} RouterProvider
 * @typedef {{owner: string, evidence: 'owned-default' | 'file-routes' | 'provider-registry', defaultProvider: RouterProvider, providers: RouterProvider[]}} RouterBinding
 * @typedef {{unitId: string, buildMarker: string, sourceRevision: string, appId: string,
 *   schemaVersion: 1, kind: 'microvertical-delivery-unit', packageName: string, version: string, deployProfile: 'cloudflare-ssr-mf-effect-v1', build: string}} WorkerUnit
 * @typedef {WorkerUnit & {surface: 'ui', rendererIdentity: DispatchIdentity,
 *   rendererProfile: {renderer: string, protocolVersion: 1, compiler: RendererPackage, hydration: RendererPackage, router: RendererRouter},
 *   routerBindings: Record<string, RouterBinding>}} WorkerUi
 * @typedef {{assets: unknown[], nativeManifest?: unknown, hydrationBuildId?: string,
 *   serverConfig: {ssr: boolean | 'stream', ssrByRouteIds?: string[]}, csrFallbackHeader?: string, nonce?: string}} NativeEntry
 * @typedef {{entryName: string, boundaryId: string, paths: Record<string, string>, native: {publisherBuildId: string, runtimeABI: 1}}} NativeExpose
 * @typedef {{remote: string, alias?: string, manifestUrl: string, binding: string,
 *   fragments: {expose: string, boundaryId: string, paths: Record<string, string>}[]}} NativeService
 * @typedef {{schema: 'ultramodern-native-worker-resources', version: 1, renderer: string, entries: Record<string, NativeEntry>,
 *   workerFederation?: {renderer: unknown, worker: {schema: 'ultramodern.worker-federation', schemaVersion: 1, remote: string, exposes: Record<string, NativeExpose>}},
 *   workerFederationManifestUrl?: string, workerFederationServices?: NativeService[]}} NativeRenderer
 * @typedef {{
 *   version: 1,
 *   runtime: {type: 'cloudflare-module-worker', entry: string, fetchExport: true, nodeListen: false},
 *   assets: {binding: 'ASSETS', directory: string, runWorkerFirst: true},
 *   routeSpec: {file: string, routes: WorkerRoute[]},
 *   workerBundles: {directory: string, format: 'commonjs', importableFromModuleWorker: true, requestHandlerExport: 'requestHandler'},
 *   resources: WorkerResources,
 *   security: WorkerSecurity,
 *   moduleFederation?: WorkerFederationManifest,
 *   deliveryUnit?: WorkerUnit & {surfaces: {ui?: WorkerUi, api?: WorkerUnit & {surface: 'api'}}},
 *   renderer?: {name: string, nativeDocuments: boolean, rsc: boolean},
 *   rendererIdentities?: Record<string, DispatchIdentity>,
 *   nativeRenderer?: NativeRenderer,
 *   i18n?: {entries: Record<string, WorkerLocale>},
 *   bff?: {worker: string, prefix: string, runtimeFramework: 'effect', dispatcherExport: '__modern_create_effect_bff_dispatcher',
 *     effect: {openapi?: boolean | {path?: string}, dataPlatform?: unknown, crossProjectPolicy: {
 *       enabled: boolean, requireEnvelope: boolean, requireOperationContext: boolean, requireOperationContextDetails: boolean,
 *       requireOperationSchemaHash: boolean, requireOperationVersion: boolean, allowUnknownOperations: boolean,
 *       allowedNamespaces?: string[], denyStatus?: number, expectedOperationContracts: Record<string, {schemaHash?: string, operationVersion?: number}>
 *     }}},
 *   serviceBindings?: WorkerBinding[]
 * }} WorkerManifest
 */

/**
 * @param {unknown} binding
 * @returns {binding is {fetch(request: Request): Response | Promise<Response>}}
 */
export function isFetchBinding(binding) {
  return (
    binding != null &&
    (typeof binding === 'object' || typeof binding === 'function') &&
    typeof Reflect.get(binding, 'fetch') === 'function'
  );
}

/**
 * @typedef {{ workersDev?: boolean, localhost?: boolean, previewHostnames?: string[] }} BootstrapNoindex
 */

const ASSET_CORS_HEADERS = {
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-origin': '*',
};

/** @param {Headers} headers */
function appendVaryOrigin(headers) {
  const vary = headers.get('vary');

  if (vary === null || vary === '') {
    headers.set('vary', 'origin');
    return;
  }

  const varyValues = vary.split(',').map(value => value.trim().toLowerCase());

  if (!varyValues.includes('origin')) {
    headers.set('vary', `${vary}, origin`);
  }
}

/**
 * @param {Headers} headers
 * @param {string} name
 * @param {string | false | undefined} value
 */
function setHeaderIfEnabled(headers, name, value) {
  if (value === false || typeof value !== 'string' || value.trim() === '') {
    return;
  }

  if (!headers.has(name)) {
    headers.set(name, value);
  }
}

/** @param {Record<string, string[]> | undefined} directives */
function renderContentSecurityPolicy(directives) {
  return Object.entries(directives || {})
    .filter(([, values]) => Array.isArray(values) && values.length > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, values]) => `${name} ${values.join(' ')}`)
    .join('; ');
}

/** @param {Response} response */
function isHtmlResponse(response) {
  return (response.headers.get('content-type') || '').includes('text/html');
}

/**
 * @param {string} hostname
 * @param {string} pattern
 */
function matchesPreviewHostname(hostname, pattern) {
  const normalizedHostname = hostname.toLowerCase();
  const normalizedPattern = String(pattern || '').toLowerCase();

  if (normalizedPattern === '') {
    return false;
  }

  if (normalizedPattern.startsWith('*.')) {
    return normalizedHostname.endsWith(normalizedPattern.slice(1));
  }

  return normalizedHostname === normalizedPattern;
}

/**
 * @param {Request} request
 * @param {BootstrapNoindex | false | null | undefined} noindex
 */
function shouldNoindex(request, noindex) {
  if (noindex == null || noindex === false) {
    return false;
  }

  const { hostname } = new URL(request.url);
  const normalizedHostname = hostname.toLowerCase();

  if (
    noindex.localhost !== false &&
    (normalizedHostname === 'localhost' ||
      normalizedHostname === '127.0.0.1' ||
      normalizedHostname === '[::1]')
  ) {
    return true;
  }

  if (
    noindex.workersDev !== false &&
    normalizedHostname.endsWith('.workers.dev')
  ) {
    return true;
  }

  return (noindex.previewHostnames || []).some(pattern =>
    matchesPreviewHostname(normalizedHostname, pattern),
  );
}

/** @param {Request} request */
export function createRenderableRequest(request) {
  if (
    request.method !== 'HEAD' ||
    (request.headers.get('x-rsc-action') ?? '') !== '' ||
    (request.headers.get('x-rsc-tree') ?? '') !== ''
  ) {
    return request;
  }

  return new Request(request, { method: 'GET' });
}

/**
 * @param {WorkerManifest} manifest
 */
export function createWorkerSecurity(manifest) {
  const CORS_POLICY = manifest.security?.cors || {};

  const ASSET_CORS_ENABLED = CORS_POLICY.assets !== false;

  const APP_CORS_ALLOWED_ORIGINS = (CORS_POLICY.allowedOrigins || []).map(
    origin => String(origin).toLowerCase(),
  );

  const APP_CORS_ALLOWED_METHODS = (
    (CORS_POLICY.allowedMethods?.length ?? 0) > 0
      ? CORS_POLICY.allowedMethods
      : ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
  ).join(', ');

  const APP_CORS_ALLOWED_HEADERS = (
    (CORS_POLICY.allowedHeaders?.length ?? 0) > 0
      ? CORS_POLICY.allowedHeaders
      : ['*']
  ).join(', ');

  /** @param {Request} request */
  function getAllowedAppCorsOrigin(request) {
    if (APP_CORS_ALLOWED_ORIGINS.length === 0) {
      return null;
    }

    const origin = request.headers.get('origin');

    if (origin === null || origin === '') {
      return null;
    }

    if (APP_CORS_ALLOWED_ORIGINS.includes('*')) {
      return '*';
    }

    return APP_CORS_ALLOWED_ORIGINS.includes(origin.toLowerCase())
      ? origin
      : null;
  }

  /**
   * @param {Response} response
   * @param {Request} request
   */
  function withAppCorsHeaders(response, request) {
    const allowedOrigin = getAllowedAppCorsOrigin(request);

    if (allowedOrigin === null || allowedOrigin === '') {
      return response;
    }

    const headers = new Headers(response.headers);

    if (!headers.has('access-control-allow-origin')) {
      headers.set('access-control-allow-origin', allowedOrigin);
    }

    if (allowedOrigin !== '*') {
      appendVaryOrigin(headers);
    }

    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  /** @param {Response} response */
  function withAssetCorsHeaders(response) {
    if (!ASSET_CORS_ENABLED) {
      return response;
    }

    const headers = new Headers(response.headers);

    for (const [name, value] of Object.entries(ASSET_CORS_HEADERS)) {
      if (!headers.has(name)) {
        headers.set(name, value);
      }
    }

    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  /**
   * @param {Response} response
   * @param {Request} request
   */
  function withCloudflareSecurityHeaders(response, request) {
    const security = manifest.security;

    if (security == null || security.enabled === false) {
      return response;
    }

    const headers = new Headers(response.headers);
    const configuredHeaders = security.headers || {};

    setHeaderIfEnabled(
      headers,
      'referrer-policy',
      configuredHeaders.referrerPolicy,
    );
    setHeaderIfEnabled(
      headers,
      'x-content-type-options',
      configuredHeaders.contentTypeOptions,
    );
    setHeaderIfEnabled(
      headers,
      'permissions-policy',
      configuredHeaders.permissionsPolicy,
    );

    const csp = security.contentSecurityPolicy;
    const cspHeader =
      csp?.mode === 'enforce'
        ? 'content-security-policy'
        : 'content-security-policy-report-only';
    const cspValue = renderContentSecurityPolicy(csp?.directives);

    if (
      isHtmlResponse(response) &&
      csp?.mode !== 'off' &&
      cspValue !== '' &&
      !headers.has(cspHeader)
    ) {
      headers.set(cspHeader, cspValue);
    }

    if (shouldNoindex(request, security.noindex)) {
      headers.set('x-robots-tag', 'noindex, nofollow');
    }

    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  /**
   * @param {Response} response
   * @param {Request} request
   */
  function finalizeResponseForRequest(response, request) {
    const securedResponse = withCloudflareSecurityHeaders(response, request);

    if (request.method !== 'HEAD') {
      return securedResponse;
    }

    const headers = new Headers(securedResponse.headers);
    headers.delete('content-length');
    // A HEAD response sends no body, so release the producer's stream instead of abandoning it:
    // a stream nobody reads never finishes, and whatever waits for its end never runs.
    securedResponse.body?.cancel().catch(() => undefined);

    return new Response(null, {
      headers,
      status: securedResponse.status,
      statusText: securedResponse.statusText,
    });
  }

  return {
    APP_CORS_ALLOWED_HEADERS,
    APP_CORS_ALLOWED_METHODS,
    getAllowedAppCorsOrigin,
    withAssetCorsHeaders,
    finalizeResponseForRequest,
    withAppCorsHeaders,
  };
}
