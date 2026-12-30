/**
 * @typedef {{path: string, equals: unknown}} Expectation
 * @typedef {{route: string, method?: string, body?: unknown, expectations?: Expectation[], expect?: Record<string, unknown>}} Probe
 * @typedef {{localhost?: boolean, workersDev?: boolean, previewHostnames?: string[]}} Noindex
 * @typedef {{
 *   enabled?: boolean,
 *   headers?: {referrerPolicy?: string | false, contentTypeOptions?: string | false, permissionsPolicy?: string | false},
 *   contentSecurityPolicy?: {mode?: 'off' | 'enforce' | 'report-only'},
 *   noindex?: Noindex | false
 * }} Security
 * @typedef {{
 *   statusCodes?: {notFoundRoute?: string, unknownRouteStatus?: number},
 *   assets?: {cacheControlRequiredForCss?: boolean},
 *   budgets?: {cssAssetMaxBytes?: number, sitemapXmlMaxBytes?: number, ssrHtmlMaxBytes?: number, mfManifestMaxBytes?: number, localeJsonMaxBytes?: number}
 * }} QualityGates
 * @typedef {{ssr?: string, locale?: string, mfManifest?: string, apiReadiness?: string, rpc?: string}} ProofRoutes
 * @typedef {{
 *   workerName?: string, publicUrlEnv?: string, routes?: ProofRoutes,
 *   security?: Security, qualityGates?: QualityGates,
 *   serviceBindings?: (Probe & {appId: string, binding: string, expectedMarker?: string})[],
 *   jsonSmokeChecks?: (Probe & {id?: string, payload?: unknown, requestBody?: unknown})[]
 * }} Cloudflare
 * @typedef {{
 *   publicRoutes?: unknown[], contentSources?: unknown[], concreteUrlPaths?: string[],
 *   routeEntries?: {localeUrlPaths?: Record<string, string>}[]
 * }} PublicSurface
 * @typedef {{buildMarker: string}} Surface
 * @typedef {{
 *   id: string, marker?: {build?: string}, deploy?: {cloudflare?: Cloudflare},
 *   deliveryUnit?: Surface & {unitId: string, surfaces?: {ui?: Surface, api?: Surface}},
 *   styling?: {federation?: {rootSelector?: string}}, i18n?: {namespace?: string},
 *   moduleFederation?: {exposes?: unknown},
 *   routes?: {publicSurface?: PublicSurface, publicHead?: {alternates?: {hreflang?: string[]}}}
 * }} ProofApp
 * @typedef {{type: string, status: 'pass' | 'fail', route?: string, statusCode?: number} & Record<string, unknown>} Assertion
 * @typedef {ReturnType<typeof createAppEvidence>} Evidence
 * @typedef {Awaited<ReturnType<typeof fetchText>>} TextResponse
 * @typedef {{method?: string, body?: string, headers?: Record<string, string>}} ProbeRequest
 */

/**
 * @param {string} baseUrl
 * @param {string} routePath
 */
function joinUrl(baseUrl, routePath) {
  return new URL(routePath, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
}

/** @param {string} url */
function normalizeUrlWithTrailingSlash(url) {
  return url.endsWith('/') ? url : `${url}/`;
}

/**
 * @param {unknown} publicPath
 * @param {string | URL} manifestUrl
 */
function resolveModuleFederationPublicPath(publicPath, manifestUrl) {
  if (typeof publicPath !== 'string' || publicPath.trim().length === 0) {
    return undefined;
  }

  try {
    return normalizeUrlWithTrailingSlash(
      new URL(publicPath.trim(), manifestUrl).toString(),
    );
  } catch {
    return undefined;
  }
}

// A deployment behind Cloudflare Access admits the proof through an Access service token. Cloudflare
// reads its id and secret from these request headers on every probe, so set both or neither.
/** @returns {Record<string, string>} */
function cloudflareAccessHeaders() {
  const clientId = process.env['CF_ACCESS_CLIENT_ID']?.trim() ?? '';
  const clientSecret = process.env['CF_ACCESS_CLIENT_SECRET']?.trim() ?? '';
  if (clientId === '' && clientSecret === '') {
    return {};
  }
  if (clientId === '' || clientSecret === '') {
    throw new Error(
      'Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to prove a deployment behind Cloudflare Access, or neither',
    );
  }
  return {
    'cf-access-client-id': clientId,
    'cf-access-client-secret': clientSecret,
  };
}

const MAX_REDIRECTS = 20;

// The same rewrite fetch applies: 303 turns anything but HEAD into GET, 301 and 302 turn POST into GET.
/**
 * @param {number} status
 * @param {string} [method]
 */
function redirectBecomesGet(status, method = 'GET') {
  const upper = String(method).toUpperCase();
  if (status === 303) {
    return upper !== 'HEAD';
  }
  return (status === 301 || status === 302) && upper === 'POST';
}

// The service token only ever goes to the origin of the deployment under proof. fetch would carry
// custom headers across a cross-origin redirect, so redirects are followed here, dropping the token
// on any other origin, the way fetch drops Authorization.
/**
 * @param {string} publicUrl
 * @param {string | URL} url
 * @param {ProbeRequest} init
 * @param {Record<string, string>} accessHeaders
 */
async function fetchWithAccessToken(publicUrl, url, init, accessHeaders) {
  const trustedOrigin = new URL(publicUrl).origin;
  let current = new URL(url);
  let request = init;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const credentials = current.origin === trustedOrigin ? accessHeaders : {};
    const response = await fetch(current, {
      ...request,
      headers: { ...request.headers, ...credentials },
      redirect: 'manual',
    });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status > 399 || location === null || location === '') {
      return response;
    }
    current = new URL(location, current);
    if (redirectBecomesGet(response.status, request.method)) {
      const { body: _body, ...rest } = request;
      const { 'content-type': _contentType, ...headers } = request.headers ?? {};
      request = { ...rest, method: 'GET', headers };
    }
  }
  throw new Error(`${url} redirected more than ${MAX_REDIRECTS} times`);
}

/**
 * @param {string} publicUrl
 * @param {string | URL} url
 * @param {ProbeRequest} [init]
 */
async function fetchText(publicUrl, url, init = {}) {
  const accessHeaders = cloudflareAccessHeaders();
  const response =
    Object.keys(accessHeaders).length === 0
      ? await fetch(url, init)
      : await fetchWithAccessToken(publicUrl, url, init, accessHeaders);
  return {
    ok: response.ok,
    status: response.status,
    accessControlAllowOrigin: response.headers.get('access-control-allow-origin'),
    cacheControl: response.headers.get('cache-control'),
    contentLength: response.headers.get('content-length'),
    contentSecurityPolicy: response.headers.get('content-security-policy'),
    contentSecurityPolicyReportOnly: response.headers.get('content-security-policy-report-only'),
    contentType: response.headers.get('content-type'),
    link: response.headers.get('link'),
    permissionsPolicy: response.headers.get('permissions-policy'),
    referrerPolicy: response.headers.get('referrer-policy'),
    xContentTypeOptions: response.headers.get('x-content-type-options'),
    xRobotsTag: response.headers.get('x-robots-tag'),
    body: await response.text(),
  };
}

/**
 * @param {string} body
 * @returns {unknown}
 */
function parseMaybeJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object';
}

/**
 * @param {unknown} value
 * @param {string} path
 */
function jsonPathValue(value, path) {
  const segments = String(path ?? '')
    .split('.')
    .filter(Boolean);
  let current = value;

  for (const segment of segments) {
    if (current === null || current === undefined) {
      return undefined;
    }

    if (Array.isArray(current) && /^\d+$/u.test(segment)) {
      current = current[Number(segment)];
      continue;
    }

    if (isRecord(current) && Object.hasOwn(current, segment)) {
      current = current[segment];
      continue;
    }

    return undefined;
  }

  return current;
}

/**
 * @param {unknown} left
 * @param {unknown} right
 */
function jsonValuesEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * @param {Probe} check
 * @returns {Expectation[]}
 */
function normalizeJsonSmokeExpectations(check) {
  if (Array.isArray(check.expectations)) {
    return check.expectations;
  }

  if (isRecord(check.expect)) {
    return Object.entries(check.expect).map(([path, equals]) => ({
      path,
      equals,
    }));
  }

  return [];
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function markerFromJson(value) {
  if (!isRecord(value)) {
    return undefined;
  }
  if (isRecord(value['marker']) && typeof value['marker']['build'] === 'string') {
    return value['marker']['build'];
  }
  if (typeof value['build'] === 'string') {
    return value['build'];
  }
  for (const nested of Object.values(value)) {
    if (Array.isArray(nested)) {
      for (const item of nested) {
        const marker = markerFromJson(item);
        if (marker !== undefined && marker !== '') {
          return marker;
        }
      }
    } else {
      const marker = markerFromJson(nested);
      if (marker !== undefined && marker !== '') {
        return marker;
      }
    }
  }
  return undefined;
}

/** @param {string} html */
function extractUiMarker(html) {
  return html.match(/data-build-marker=["']([^"']+)["']/u)?.[1];
}

/**
 * @param {unknown} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assert(condition, message) {
  if (!Boolean(condition)) {
    throw new Error(message);
  }
}

/** @param {TextResponse} response */
function responseByteLength(response) {
  return Buffer.byteLength(response.body, 'utf8');
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {TextResponse} response
 * @param {{route: string, label: string, maxBytes: number}} options
 */
function assertByteBudget(evidence, app, response, options) {
  const bytes = responseByteLength(response);
  const passed = bytes <= options.maxBytes;
  evidence.assertions.push({
    type: 'byte-budget',
    label: options.label,
    route: options.route,
    actualBytes: bytes,
    maxBytes: options.maxBytes,
    status: passed ? 'pass' : 'fail',
  });
  assert(
    passed,
    app.id + ' ' + options.route + ' exceeds ' + options.label + ' byte budget: ' + bytes + ' > ' + options.maxBytes,
  );
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {TextResponse} response
 * @param {{route: string, includes: string}} options
 */
function assertContentType(evidence, app, response, options) {
  const actual = response.contentType ?? '';
  const passed = actual.toLowerCase().includes(options.includes);
  evidence.assertions.push({
    type: 'content-type',
    route: options.route,
    expectedIncludes: options.includes,
    actual,
    status: passed ? 'pass' : 'fail',
  });
  assert(passed, app.id + ' ' + options.route + ' content-type must include ' + options.includes);
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {TextResponse} response
 * @param {{route: string, required: boolean | undefined}} options
 */
function assertCacheControl(evidence, app, response, options) {
  const actual = response.cacheControl ?? '';
  const passed = options.required === false || actual.trim() !== '';
  evidence.assertions.push({
    type: 'cache-control',
    route: options.route,
    actual,
    status: passed ? 'pass' : 'fail',
  });
  assert(passed, app.id + ' ' + options.route + ' is missing cache-control');
}

/**
 * @param {string} hostname
 * @param {string} pattern
 */
function matchesPreviewHostname(hostname, pattern) {
  const normalizedHostname = hostname.toLowerCase();
  const normalizedPattern = String(pattern ?? '').toLowerCase();

  if (normalizedPattern === '') {
    return false;
  }

  if (normalizedPattern.startsWith('*.')) {
    return normalizedHostname.endsWith(normalizedPattern.slice(1));
  }

  return normalizedHostname === normalizedPattern;
}

/**
 * @param {string} publicUrl
 * @param {Noindex | false | undefined} noindex
 */
function shouldNoindexUrl(publicUrl, noindex) {
  if (noindex == null || noindex === false) {
    return false;
  }

  const { hostname } = new URL(publicUrl);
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

  return (noindex.previewHostnames ?? []).some(pattern =>
    matchesPreviewHostname(normalizedHostname, pattern),
  );
}

/**
 * @param {Evidence} evidence
 * @param {TextResponse} response
 * @param {string | false | undefined} expected
 * @param {{appId: string, route: string, header: string, field: 'referrerPolicy' | 'xContentTypeOptions' | 'permissionsPolicy'}} options
 */
function assertHeader(evidence, response, expected, options) {
  if (expected === false || expected === undefined) {
    return;
  }

  const actual = response[options.field];
  evidence.assertions.push({
    type: 'security-header',
    header: options.header,
    route: options.route,
    expected,
    actual,
    status: actual === expected ? 'pass' : 'fail',
  });
  assert(actual === expected, `${options.appId} ${options.route} is missing ${options.header}`);
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {TextResponse} response
 * @param {string} route
 * @param {string} publicUrl
 * @param {{html?: boolean | undefined}} [options]
 */
function assertCloudflareSecurity(evidence, app, response, route, publicUrl, options = {}) {
  const security = app.deploy?.cloudflare?.security;

  if (security == null || security.enabled === false) {
    return;
  }

  const headers = security.headers ?? {};
  assertHeader(evidence, response, headers.referrerPolicy, {
    appId: app.id,
    field: 'referrerPolicy',
    header: 'referrer-policy',
    route,
  });
  assertHeader(evidence, response, headers.contentTypeOptions, {
    appId: app.id,
    field: 'xContentTypeOptions',
    header: 'x-content-type-options',
    route,
  });
  assertHeader(evidence, response, headers.permissionsPolicy, {
    appId: app.id,
    field: 'permissionsPolicy',
    header: 'permissions-policy',
    route,
  });

  const csp = security.contentSecurityPolicy;
  if (options.html === true && csp?.mode !== 'off') {
    const header =
      csp?.mode === 'enforce'
        ? 'content-security-policy'
        : 'content-security-policy-report-only';
    const actual =
      csp?.mode === 'enforce'
        ? response.contentSecurityPolicy
        : response.contentSecurityPolicyReportOnly;
    const expectedDirectives = ['script-src', 'style-src', 'connect-src'];
    const missingDirectives = expectedDirectives.filter(
      directive => actual?.includes(directive) !== true,
    );

    evidence.assertions.push({
      type: 'security-csp',
      header,
      route,
      mode: csp?.mode ?? 'report-only',
      actual,
      missingDirectives,
      status: Boolean(actual) && missingDirectives.length === 0 ? 'pass' : 'fail',
    });
    assert(actual, `${app.id} ${route} is missing ${header}`);
    assert(
      missingDirectives.length === 0,
      `${app.id} ${route} CSP is missing ${missingDirectives.join(', ')}`,
    );
  }

  if (shouldNoindexUrl(publicUrl, security.noindex)) {
    evidence.assertions.push({
      type: 'security-noindex',
      route,
      actual: response.xRobotsTag,
      status: response.xRobotsTag === 'noindex, nofollow' ? 'pass' : 'fail',
    });
    assert(
      response.xRobotsTag === 'noindex, nofollow',
      `${app.id} ${route} is missing noindex X-Robots-Tag`,
    );
  }
}

/**
 * @param {unknown} value
 * @param {string[]} [results]
 */
function collectStringValues(value, results = []) {
  if (typeof value === 'string') {
    results.push(value);
    return results;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringValues(item, results);
    }
    return results;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      collectStringValues(item, results);
    }
  }
  return results;
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {unknown} manifestJson
 */
function assertNoPublicSourcemapRefs(evidence, app, manifestJson) {
  const sourcemapRefs = collectStringValues(manifestJson).filter(value =>
    /\.map(?:$|[?#])/u.test(value),
  );
  evidence.assertions.push({
    type: 'sourcemap-policy',
    actual: sourcemapRefs,
    status: sourcemapRefs.length === 0 ? 'pass' : 'fail',
  });
  assert(
    sourcemapRefs.length === 0,
    app.id + ' MF manifest must not publicly reference sourcemaps',
  );
}

/**
 * @param {string | null} linkHeader
 * @param {string} publicUrl
 */
function extractPreloadStyleUrls(linkHeader, publicUrl) {
  const urls = [];
  for (const match of String(linkHeader ?? '').matchAll(/<([^>]+)>\s*;[^,]*rel=preload[^,]*as=style/giu)) {
    assert(match[1] !== undefined, 'Missing CSS preload URL');
    urls.push(String(joinUrl(publicUrl, match[1])));
  }
  return urls;
}

/**
 * @param {string} html
 * @param {string} expectedContent
 */
function htmlHasRobotsDirective(html, expectedContent) {
  return htmlHasTagWithAttributes(html, 'meta', {
    name: 'robots',
    content: expectedContent,
  });
}

/** @param {unknown} value */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string} html
 * @param {string} tagName
 * @param {Record<string, string>} attributes
 */
function htmlHasTagWithAttributes(html, tagName, attributes) {
  const tagPattern = new RegExp(`<${tagName}\\b[^>]*>`, 'giu');
  const tags = html.match(tagPattern) ?? [];
  return tags.some(tag =>
    Object.entries(attributes).every(([name, value]) => {
      const attrPattern = new RegExp(
        `\\b${escapeRegExp(name)}=["']${escapeRegExp(value)}["']`,
        'iu',
      );
      return attrPattern.test(tag);
    }),
  );
}

/**
 * @param {Evidence} evidence
 * @param {string} html
 * @param {{appId: string, route: string, label: string, tag: string, attributes: Record<string, string>}} options
 */
function assertHeadTag(evidence, html, options) {
  const found = htmlHasTagWithAttributes(
    html,
    options.tag,
    options.attributes,
  );
  evidence.assertions.push({
    type: 'ssr-head',
    route: options.route,
    tag: options.tag,
    attributes: options.attributes,
    status: found ? 'pass' : 'fail',
  });
  assert(found, `${options.appId} ${options.route} SSR head is missing ${options.label}`);
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 * @param {string} ssrRoute
 * @param {TextResponse} ssr
 */
async function validateSsrHead(evidence, app, publicUrl, ssrRoute, ssr) {
  const titleFound = /<title\b[^>]*>[^<]+<\/title>/iu.test(ssr.body);
  evidence.assertions.push({
    type: 'ssr-head',
    route: ssrRoute,
    tag: 'title',
    status: titleFound ? 'pass' : 'fail',
  });
  assert(titleFound, `${app.id} ${ssrRoute} SSR head is missing title`);
  assertHeadTag(evidence, ssr.body, {
    appId: app.id,
    route: ssrRoute,
    tag: 'meta',
    attributes: { name: 'description' },
    label: 'description meta',
  });
  assertHeadTag(evidence, ssr.body, {
    appId: app.id,
    route: ssrRoute,
    tag: 'meta',
    attributes: { name: 'robots' },
    label: 'robots meta',
  });

  const publicSurface = app.routes?.publicSurface ?? {};
  const routeEntry = (publicSurface.routeEntries ?? [])[0];
  if (routeEntry == null) {
    const canonicalFound = htmlHasTagWithAttributes(ssr.body, 'link', {
      rel: 'canonical',
    });
    evidence.assertions.push({
      type: 'ssr-head-private-canonical',
      route: ssrRoute,
      status: canonicalFound ? 'fail' : 'pass',
    });
    assert(!canonicalFound, `${app.id} ${ssrRoute} private SSR head must not emit canonical links`);
    return;
  }

  const publicRoute = routeEntry.localeUrlPaths?.['en'] ?? publicSurface.concreteUrlPaths?.[0];
  const headRoute = publicRoute === undefined || publicRoute === '' ? ssrRoute : publicRoute;
  const headResponse =
    headRoute === ssrRoute ? ssr : await fetchText(publicUrl, joinUrl(publicUrl, headRoute));
  if (headRoute !== ssrRoute) {
    evidence.assertions.push({
      type: 'ssr-head-route',
      route: headRoute,
      status: headResponse.ok ? 'pass' : 'fail',
      statusCode: headResponse.status,
    });
    assert(headResponse.ok, `${app.id} public head route returned HTTP ${headResponse.status}`);
    assertCloudflareSecurity(evidence, app, headResponse, headRoute, publicUrl, {
      html: true,
    });
  }
  const isPreview = shouldNoindexUrl(publicUrl, app.deploy?.cloudflare?.security?.noindex);
  const robotsIndexable = htmlHasRobotsDirective(headResponse.body, 'index, follow');
  evidence.assertions.push({
    type: 'indexing-policy',
    route: headRoute,
    mode: isPreview ? 'preview' : 'production',
    xRobotsTag: headResponse.xRobotsTag,
    htmlRobotsIndexable: robotsIndexable,
    status:
      isPreview || (headResponse.xRobotsTag !== 'noindex, nofollow' && robotsIndexable)
        ? 'pass'
        : 'fail',
  });
  if (!isPreview) {
    assert(
      headResponse.xRobotsTag !== 'noindex, nofollow' && robotsIndexable,
      `${app.id} ${headRoute} production public route must be indexable`,
    );
  }

  const canonicalUrl = String(joinUrl(publicUrl, headRoute));
  assertHeadTag(evidence, headResponse.body, {
    appId: app.id,
    route: headRoute,
    tag: 'link',
    attributes: { rel: 'canonical', href: canonicalUrl },
    label: 'canonical link',
  });
  for (const language of app.routes?.publicHead?.alternates?.hreflang ?? []) {
    const href = String(joinUrl(publicUrl, routeEntry.localeUrlPaths?.[language] ?? headRoute));
    assertHeadTag(evidence, headResponse.body, {
      appId: app.id,
      route: headRoute,
      tag: 'link',
      attributes: { rel: 'alternate', hreflang: language, href },
      label: `hreflang ${language}`,
    });
  }
  assertHeadTag(evidence, headResponse.body, {
    appId: app.id,
    route: headRoute,
    tag: 'link',
    attributes: { rel: 'alternate', hreflang: 'x-default' },
    label: 'x-default hreflang',
  });
  for (const property of ['og:title', 'og:description', 'og:url', 'og:type']) {
    assertHeadTag(evidence, headResponse.body, {
      appId: app.id,
      route: headRoute,
      tag: 'meta',
      attributes: { property },
      label: property,
    });
  }
  for (const name of ['twitter:card', 'twitter:title', 'twitter:description']) {
    assertHeadTag(evidence, headResponse.body, {
      appId: app.id,
      route: headRoute,
      tag: 'meta',
      attributes: { name },
      label: name,
    });
  }
  assertHeadTag(evidence, headResponse.body, {
    appId: app.id,
    route: headRoute,
    tag: 'script',
    attributes: { type: 'application/ld+json' },
    label: 'JSON-LD structured data',
  });
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 */
async function validateNotFound(evidence, app, publicUrl) {
  const qualityGates = app.deploy?.cloudflare?.qualityGates ?? {};
  const notFoundRoute =
    qualityGates.statusCodes?.notFoundRoute ??
    '/__ultramodern-smoke-missing/nope';
  const expectedStatus = qualityGates.statusCodes?.unknownRouteStatus ?? 404;
  const response = await fetchText(publicUrl, joinUrl(publicUrl, notFoundRoute));
  evidence.assertions.push({
    type: 'status-code',
    route: notFoundRoute,
    expectedStatus,
    actualStatus: response.status,
    status: response.status === expectedStatus ? 'pass' : 'fail',
  });
  assert(
    response.status === expectedStatus,
    `${app.id} unknown route must return HTTP ${expectedStatus}, got ${response.status}`,
  );
  assertCloudflareSecurity(evidence, app, response, notFoundRoute, publicUrl, {
    html: response.contentType?.includes('text/html'),
  });
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 * @param {TextResponse} ssr
 */
async function validateCssAsset(evidence, app, publicUrl, ssr) {
  const qualityGates = app.deploy?.cloudflare?.qualityGates ?? {};
  const budgets = qualityGates.budgets ?? {};
  const styleUrls = extractPreloadStyleUrls(ssr.link, publicUrl);
  evidence.assertions.push({
    type: 'css-preload-assets',
    actual: styleUrls,
    status: styleUrls.length > 0 ? 'pass' : 'fail',
  });
  const styleUrl = styleUrls[0];
  assert(styleUrl !== undefined, `${app.id} SSR response did not expose preloadable CSS assets`);

  const route = new URL(styleUrl).pathname;
  const css = await fetchText(publicUrl, styleUrl);
  evidence.assertions.push({
    type: 'css-asset',
    route,
    status: css.ok && css.body.trim() !== '' ? 'pass' : 'fail',
    statusCode: css.status,
  });
  assert(css.ok, `${app.id} CSS asset returned HTTP ${css.status}`);
  assert(css.body.trim() !== '', `${app.id} CSS asset is empty`);
  assertContentType(evidence, app, css, {
    route,
    includes: 'text/css',
  });
  assertCacheControl(evidence, app, css, {
    route,
    required: qualityGates.assets?.cacheControlRequiredForCss,
  });
  assertByteBudget(evidence, app, css, {
    label: 'cssAssetMaxBytes',
    maxBytes: budgets.cssAssetMaxBytes ?? 750_000,
    route,
  });
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 */
async function validatePublicSurface(evidence, app, publicUrl) {
  const publicSurface = app.routes?.publicSurface ?? {};
  const qualityGates = app.deploy?.cloudflare?.qualityGates ?? {};
  const budgets = qualityGates.budgets ?? {};
  const hasPublicRoutes =
    (publicSurface.publicRoutes ?? []).length > 0 ||
    (publicSurface.routeEntries ?? []).length > 0 ||
    (publicSurface.contentSources ?? []).length > 0;

  const robotsRoute = '/robots.txt';
  const robots = await fetchText(publicUrl, joinUrl(publicUrl, robotsRoute));
  evidence.assertions.push({
    type: 'public-surface-robots',
    route: robotsRoute,
    status: robots.ok ? 'pass' : 'fail',
    statusCode: robots.status,
  });
  assert(robots.ok, `${app.id} robots.txt returned HTTP ${robots.status}`);
  assertContentType(evidence, app, robots, {
    route: robotsRoute,
    includes: 'text/plain',
  });
  assertCloudflareSecurity(evidence, app, robots, robotsRoute, publicUrl);

  if (!hasPublicRoutes) {
    const disallowsAll = robots.body.includes('Disallow: /');
    const referencesSitemap = /\bSitemap:/iu.test(robots.body);
    evidence.assertions.push({
      type: 'public-surface-private-robots',
      route: robotsRoute,
      disallowsAll,
      referencesSitemap,
      status: disallowsAll && !referencesSitemap ? 'pass' : 'fail',
    });
    assert(disallowsAll, `${app.id} private public surface robots.txt must disallow crawling`);
    assert(!referencesSitemap, `${app.id} private public surface robots.txt must not reference sitemap.xml`);
    return;
  }

  const sitemapRoute = '/sitemap.xml';
  const sitemap = await fetchText(publicUrl, joinUrl(publicUrl, sitemapRoute));
  evidence.assertions.push({
    type: 'public-surface-sitemap',
    route: sitemapRoute,
    status: sitemap.ok ? 'pass' : 'fail',
    statusCode: sitemap.status,
  });
  assert(sitemap.ok, `${app.id} sitemap.xml returned HTTP ${sitemap.status}`);
  assertContentType(evidence, app, sitemap, {
    route: sitemapRoute,
    includes: 'xml',
  });
  assertByteBudget(evidence, app, sitemap, {
    label: 'sitemapXmlMaxBytes',
    maxBytes: budgets.sitemapXmlMaxBytes ?? 500_000,
    route: sitemapRoute,
  });

  const sitemapUrl = String(joinUrl(publicUrl, sitemapRoute));
  const robotsReferencesSitemap = robots.body.includes(`Sitemap: ${sitemapUrl}`);
  evidence.assertions.push({
    type: 'robots-sitemap-consistency',
    route: robotsRoute,
    sitemapUrl,
    status: robotsReferencesSitemap ? 'pass' : 'fail',
  });
  assert(
    robotsReferencesSitemap,
    `${app.id} robots.txt must reference generated sitemap.xml`,
  );

  for (const urlPath of publicSurface.concreteUrlPaths ?? []) {
    const loc = `<loc>${String(joinUrl(publicUrl, urlPath))}</loc>`;
    evidence.assertions.push({
      type: 'sitemap-route',
      route: urlPath,
      status: sitemap.body.includes(loc) ? 'pass' : 'fail',
    });
    assert(sitemap.body.includes(loc), `${app.id} sitemap.xml is missing ${urlPath}`);
  }

  const manifestRoute = '/site.webmanifest';
  const webManifest = await fetchText(publicUrl, joinUrl(publicUrl, manifestRoute));
  const webManifestJson = parseMaybeJson(webManifest.body);
  evidence.assertions.push({
    type: 'public-surface-webmanifest',
    route: manifestRoute,
    status: webManifest.ok && Boolean(webManifestJson) ? 'pass' : 'fail',
    statusCode: webManifest.status,
  });
  assert(webManifest.ok, `${app.id} site.webmanifest returned HTTP ${webManifest.status}`);
  assert(webManifestJson, `${app.id} site.webmanifest must be valid JSON`);
  assertContentType(evidence, app, webManifest, {
    route: manifestRoute,
    includes: 'manifest',
  });
}

/**
 * @param {ProofApp} app
 * @param {string} publicUrl
 */
function createAppEvidence(app, publicUrl) {
  const cloudflare = app.deploy?.cloudflare;

  return {
    appId: app.id,
    publicUrl,
    workerName: cloudflare?.workerName,
    publicUrlEnv: cloudflare?.publicUrlEnv,
    /** @type {Assertion[]} */
    assertions: [],
  };
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 * @param {ProofRoutes} routes
 */
async function validateSsrEvidence(evidence, app, publicUrl, routes) {
  const cloudflare = app.deploy?.cloudflare;
  const qualityGates = cloudflare?.qualityGates ?? {};
  const budgets = qualityGates.budgets ?? {};

  const ssrRoute = routes.ssr ?? '/en';
  const ssr = await fetchText(publicUrl, joinUrl(publicUrl, ssrRoute));
  evidence.assertions.push({
    type: 'ssr',
    route: ssrRoute,
    status: ssr.ok ? 'pass' : 'fail',
    statusCode: ssr.status,
  });
  assert(ssr.ok, `${app.id} SSR route returned HTTP ${ssr.status}`);
  assertCloudflareSecurity(evidence, app, ssr, ssrRoute, publicUrl, {
    html: true,
  });
  assertContentType(evidence, app, ssr, {
    route: ssrRoute,
    includes: 'text/html',
  });
  assertByteBudget(evidence, app, ssr, {
    label: 'ssrHtmlMaxBytes',
    maxBytes: budgets.ssrHtmlMaxBytes ?? 250_000,
    route: ssrRoute,
  });
  await validateSsrHead(evidence, app, publicUrl, ssrRoute, ssr);
  await validateNotFound(evidence, app, publicUrl);
  await validatePublicSurface(evidence, app, publicUrl);

  return ssr;
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {TextResponse} ssr
 */
function validateUiMarkerEvidence(evidence, app, ssr) {
  const uiMarker = extractUiMarker(ssr.body);
  evidence.assertions.push({
    type: 'ui-marker',
    expected: app.marker?.build,
    actual: uiMarker,
    status: uiMarker === app.marker?.build ? 'pass' : 'fail',
  });
  assert(uiMarker === app.marker?.build, `${app.id} UI marker mismatch`);

  if (app.deliveryUnit != null) {
    const expectedUiMarker =
      app.deliveryUnit.surfaces?.ui?.buildMarker ?? app.deliveryUnit.buildMarker;
    evidence.assertions.push({
      type: 'delivery-unit-ui-marker',
      unitId: app.deliveryUnit.unitId,
      expected: expectedUiMarker,
      actual: uiMarker,
      status: uiMarker === expectedUiMarker ? 'pass' : 'fail',
    });
    assert(
      uiMarker !== undefined,
      `${app.id} delivery unit ${app.deliveryUnit.unitId} is declared but SSR response is missing its build marker`,
    );
    assert(
      uiMarker === expectedUiMarker,
      `${app.id} delivery unit ${app.deliveryUnit.unitId} UI surface build marker mismatch`,
    );
  }
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {TextResponse} ssr
 */
function validateCssRootMarkerEvidence(evidence, app, ssr) {
  const cssRootSelector = app.styling?.federation?.rootSelector;
  const expectedAppId = cssRootSelector?.match(/data-app-id="([^"]+)"/u)?.[1];
  evidence.assertions.push({
    type: 'css-root-marker',
    expected: cssRootSelector,
    status:
      expectedAppId !== undefined && expectedAppId !== '' && ssr.body.includes(`data-app-id="${expectedAppId}"`)
        ? 'pass'
        : 'fail',
  });
  assert(
    expectedAppId !== undefined && expectedAppId !== '' && ssr.body.includes(`data-app-id="${expectedAppId}"`),
    `${app.id} SSR response is missing CSS root marker ${cssRootSelector}`,
  );
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {TextResponse} ssr
 */
function validateCssPreloadLinkEvidence(evidence, app, ssr) {
  const cssPreloadLinkHeader = ssr.link ?? '';
  evidence.assertions.push({
    type: 'css-preload-link-header',
    actual: cssPreloadLinkHeader,
    status:
      cssPreloadLinkHeader.includes('rel=preload') &&
      cssPreloadLinkHeader.includes('as=style')
        ? 'pass'
        : 'fail',
  });
  assert(
    cssPreloadLinkHeader.includes('rel=preload') &&
      cssPreloadLinkHeader.includes('as=style'),
    `${app.id} SSR response is missing CSS preload Link headers`,
  );
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 * @param {TextResponse} ssr
 */
async function validateRenderedAssetEvidence(evidence, app, publicUrl, ssr) {
  validateUiMarkerEvidence(evidence, app, ssr);
  validateCssRootMarkerEvidence(evidence, app, ssr);
  validateCssPreloadLinkEvidence(evidence, app, ssr);
  await validateCssAsset(evidence, app, publicUrl, ssr);
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 * @param {ProofRoutes} routes
 */
async function validateModuleFederationManifestEvidence(evidence, app, publicUrl, routes) {
  const qualityGates = app.deploy?.cloudflare?.qualityGates ?? {};
  const budgets = qualityGates.budgets ?? {};

  const manifestRoute = routes.mfManifest ?? '/mf-manifest.json';
  const manifestUrl = joinUrl(publicUrl, manifestRoute);
  const manifest = await fetchText(publicUrl, manifestUrl);
  const manifestJson = parseMaybeJson(manifest.body);
  evidence.assertions.push({
    type: 'mf-manifest',
    route: manifestRoute,
    status: manifest.ok ? 'pass' : 'fail',
    statusCode: manifest.status,
  });
  assert(
    manifest.ok,
    `${app.id} MF manifest returned HTTP ${manifest.status}`,
  );
  assertCloudflareSecurity(evidence, app, manifest, manifestRoute, publicUrl);
  assertContentType(evidence, app, manifest, {
    route: manifestRoute,
    includes: 'json',
  });
  assertByteBudget(evidence, app, manifest, {
    label: 'mfManifestMaxBytes',
    maxBytes: budgets.mfManifestMaxBytes ?? 500_000,
    route: manifestRoute,
  });
  assertNoPublicSourcemapRefs(evidence, app, manifestJson);
  evidence.assertions.push({
    type: 'mf-manifest-cors',
    route: manifestRoute,
    actual: manifest.accessControlAllowOrigin,
    status: manifest.accessControlAllowOrigin === '*' ? 'pass' : 'fail',
  });
  assert(
    manifest.accessControlAllowOrigin === '*',
    `${app.id} MF manifest is missing Cloudflare CORS headers`,
  );
  const expectedPublicPath = normalizeUrlWithTrailingSlash(
    new URL('.', manifestUrl).toString(),
  );
  const manifestPublicPath = jsonPathValue(manifestJson, 'metaData.publicPath');
  const resolvedPublicPath = resolveModuleFederationPublicPath(
    manifestPublicPath,
    manifestUrl,
  );
  evidence.assertions.push({
    type: 'mf-manifest-public-path',
    expected: expectedPublicPath,
    actual: manifestPublicPath,
    resolved: resolvedPublicPath,
    status: resolvedPublicPath === expectedPublicPath ? 'pass' : 'fail',
  });
  assert(
    resolvedPublicPath === expectedPublicPath,
    `${app.id} MF manifest publicPath must resolve remote assets from ${expectedPublicPath}; got ${String(
      manifestPublicPath,
    )}`,
  );
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 * @param {ProofRoutes} routes
 */
async function validateI18nEvidence(evidence, app, publicUrl, routes) {
  const qualityGates = app.deploy?.cloudflare?.qualityGates ?? {};
  const budgets = qualityGates.budgets ?? {};

  const localeRoute = routes.locale ?? `/locales/en/${app.i18n?.namespace}.json`;
  const locale = await fetchText(publicUrl, joinUrl(publicUrl, localeRoute));
  const localeJson = parseMaybeJson(locale.body);
  const hasNamespace = localeJson != null && Boolean(localeJson) &&
    Object.hasOwn(localeJson, String(app.i18n?.namespace));
  evidence.assertions.push({
    type: 'i18n-marker',
    namespace: app.i18n?.namespace,
    route: localeRoute,
    status:
      locale.ok &&
      hasNamespace
        ? 'pass'
        : 'fail',
    statusCode: locale.status,
  });
  assert(locale.ok, `${app.id} locale JSON returned HTTP ${locale.status}`);
  assertCloudflareSecurity(evidence, app, locale, localeRoute, publicUrl);
  assertContentType(evidence, app, locale, {
    route: localeRoute,
    includes: 'json',
  });
  assertByteBudget(evidence, app, locale, {
    label: 'localeJsonMaxBytes',
    maxBytes: budgets.localeJsonMaxBytes ?? 100_000,
    route: localeRoute,
  });
  evidence.assertions.push({
    type: 'i18n-cors',
    route: localeRoute,
    actual: locale.accessControlAllowOrigin,
    status: locale.accessControlAllowOrigin === '*' ? 'pass' : 'fail',
  });
  assert(
    locale.accessControlAllowOrigin === '*',
    `${app.id} locale JSON is missing Cloudflare CORS headers`,
  );
  assert(
    hasNamespace,
    `${app.id} locale JSON is missing namespace ${app.i18n?.namespace}`,
  );
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 * @param {ProofRoutes} routes
 */
async function validateReadinessEvidence(evidence, app, publicUrl, routes) {
  if (routes.apiReadiness !== undefined && Boolean(routes.apiReadiness)) {
    const readiness = await fetchText(publicUrl, joinUrl(publicUrl, routes.apiReadiness));
    const readinessJson = parseMaybeJson(readiness.body);
    const apiMarker = markerFromJson(readinessJson);
    evidence.assertions.push({
      type: 'api-marker',
      route: routes.apiReadiness,
      expected: app.marker?.build,
      actual: apiMarker,
      status: readiness.ok && apiMarker === app.marker?.build ? 'pass' : 'fail',
      statusCode: readiness.status,
    });
    assert(
      readiness.ok,
      `${app.id} Effect readiness returned HTTP ${readiness.status}`,
    );
    assert(apiMarker === app.marker?.build, `${app.id} API marker mismatch`);

    if (app.deliveryUnit != null) {
      const expectedApiMarker =
        app.deliveryUnit.surfaces?.api?.buildMarker ??
        app.deliveryUnit.buildMarker;
      evidence.assertions.push({
        type: 'delivery-unit-api-marker',
        route: routes.apiReadiness,
        unitId: app.deliveryUnit.unitId,
        expected: expectedApiMarker,
        actual: apiMarker,
        status: apiMarker === expectedApiMarker ? 'pass' : 'fail',
      });
      assert(
        apiMarker !== undefined,
        `${app.id} delivery unit ${app.deliveryUnit.unitId} is declared but readiness response is missing its build marker`,
      );
      assert(
        apiMarker === expectedApiMarker,
        `${app.id} delivery unit ${app.deliveryUnit.unitId} API surface build marker mismatch`,
      );
    }
  }
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 */
async function validateServiceBindingEvidence(evidence, app, publicUrl) {
  const serviceBindings = app.deploy?.cloudflare?.serviceBindings ?? [];

  for (const binding of serviceBindings) {
    const method = String(binding.method ?? 'GET').toUpperCase();
    const response = await fetchText(publicUrl, joinUrl(publicUrl, binding.route), {
      method,
      headers: {
        accept: 'application/json',
        ...(binding.body === undefined
          ? {}
          : { 'content-type': 'application/json' }),
      },
      ...(binding.body === undefined
        ? {}
        : { body: JSON.stringify(binding.body) }),
    });
    const responseJson = parseMaybeJson(response.body);
    const expectations = normalizeJsonSmokeExpectations(binding);
    const apiMarker = markerFromJson(responseJson);
    const passed =
      response.ok &&
      (expectations.length > 0
        ? expectations.every(expectation =>
            jsonValuesEqual(
              jsonPathValue(responseJson, expectation.path),
              expectation.equals,
            ),
          )
        : apiMarker === binding.expectedMarker);

    evidence.assertions.push({
      type:
        expectations.length > 0
          ? 'service-binding-json'
          : 'service-binding-api-marker',
      appId: binding.appId,
      binding: binding.binding,
      method,
      route: binding.route,
      expected:
        expectations.length > 0 ? expectations : binding.expectedMarker,
      actual: expectations.length > 0 ? responseJson : apiMarker,
      status: passed ? 'pass' : 'fail',
      statusCode: response.status,
    });
    assert(
      response.ok,
      `${app.id} service binding ${binding.binding} returned HTTP ${response.status}`,
    );
    assert(passed, `${app.id} service binding ${binding.binding} mismatch`);
  }
}

/**
 * @param {Evidence} evidence
 * @param {ProofApp} app
 * @param {string} publicUrl
 */
async function validateJsonSmokeEvidence(evidence, app, publicUrl) {
  const checks = app.deploy?.cloudflare?.jsonSmokeChecks ?? [];

  for (const check of checks) {
    const route = check.route;
    assert(
      typeof route === 'string' && route.length > 0,
      `${app.id} JSON smoke check is missing a route`,
    );

    const method = String(check.method ?? 'GET').toUpperCase();
    const requestBody =
      check.body ?? check.payload ?? check.requestBody ?? undefined;
    const response = await fetchText(publicUrl, joinUrl(publicUrl, route), {
      method,
      headers: {
        accept: 'application/json',
        ...(requestBody === undefined
          ? {}
          : { 'content-type': 'application/json' }),
      },
      ...(requestBody === undefined
        ? {}
        : { body: JSON.stringify(requestBody) }),
    });
    const responseJson = parseMaybeJson(response.body);
    const checkId = check.id ?? route;

    evidence.assertions.push({
      type: 'json-smoke-http',
      id: checkId,
      method,
      route,
      status: response.ok && responseJson !== undefined ? 'pass' : 'fail',
      statusCode: response.status,
    });
    assert(
      response.ok,
      `${app.id} JSON smoke ${checkId} returned HTTP ${response.status}`,
    );
    assert(
      responseJson !== undefined,
      `${app.id} JSON smoke ${checkId} did not return JSON`,
    );

    for (const expectation of normalizeJsonSmokeExpectations(check)) {
      const actual = jsonPathValue(responseJson, expectation.path);
      const passed = jsonValuesEqual(actual, expectation.equals);

      evidence.assertions.push({
        type: 'json-smoke-value',
        id: checkId,
        route,
        path: expectation.path,
        expected: expectation.equals,
        actual,
        status: passed ? 'pass' : 'fail',
      });
      assert(
        passed,
        `${app.id} JSON smoke ${checkId} expected ${expectation.path} to equal ${JSON.stringify(
          expectation.equals,
        )}`,
      );
    }
  }
}

/** @param {unknown} value */
function isProofRoute(value) {
  return typeof value === 'string' && value.startsWith('/') &&
    !value.startsWith('//') && !/[\\\\%?#\s]/u.test(value) &&
    !value.split('/').some(segment => segment === '.' || segment === '..');
}

/**
 * @param {ProofApp} app
 * @param {string} publicUrl
 */
async function validateApp(app, publicUrl) {
  const routes = app.deploy?.cloudflare?.routes ?? {};
  const evidence = createAppEvidence(app, publicUrl);
  const exposes = app.moduleFederation?.exposes;
  const noFrontendExposes = exposes === undefined ||
    (Array.isArray(exposes) ? exposes.length === 0 :
      exposes !== null && typeof exposes === 'object' && Object.keys(exposes).length === 0);
  // REST readiness or an explicitly exercised RPC contract needs no invented UI routes.
  const rpcSmokeCheck = (app.deploy?.cloudflare?.jsonSmokeChecks ?? []).find(
    check => check.route === routes.rpc && String(check.method ?? 'GET').toUpperCase() === 'POST',
  );
  const apiOnlyRoutes = noFrontendExposes && (
    isProofRoute(routes.apiReadiness) || (isProofRoute(routes.rpc) && rpcSmokeCheck !== undefined)
  );
  const requiredRoutes = /** @type {const} */ (['ssr', 'locale']);
  for (const field of requiredRoutes) {
    if (Object.hasOwn(routes, field)) {
      assert(isProofRoute(routes[field]), `${app.id} declared ${field} route must be a root-relative path`);
    } else {
      assert(apiOnlyRoutes, `${app.id} missing ${field} route requires an API-only/no-frontend-exposes contract`);
    }
  }

  if (Boolean(routes.rpc)) {
    assert(isProofRoute(routes.rpc), `${app.id} declared RPC route must be a root-relative path`);
    assert(
      rpcSmokeCheck,
      `${app.id} RPC route ${routes.rpc} requires a POST JSON smoke check`,
    );
  }

  if (routes.ssr != null && routes.ssr !== '') {
    const ssr = await validateSsrEvidence(evidence, app, publicUrl, routes);
    await validateRenderedAssetEvidence(evidence, app, publicUrl, ssr);
  }
  // Only an app that exposes modules publishes a browser manifest.
  if (!noFrontendExposes) {
    await validateModuleFederationManifestEvidence(
      evidence,
      app,
      publicUrl,
      routes,
    );
  }
  if (routes.locale != null && routes.locale !== '') {
    await validateI18nEvidence(evidence, app, publicUrl, routes);
  }
  await validateReadinessEvidence(evidence, app, publicUrl, routes);
  await validateServiceBindingEvidence(evidence, app, publicUrl);
  await validateJsonSmokeEvidence(evidence, app, publicUrl);

  assert(
    evidence.assertions.length > 0,
    `${app.id} Cloudflare proof has no behavioral route checks`,
  );

  return evidence;
}

export { resolveModuleFederationPublicPath, validateApp };
