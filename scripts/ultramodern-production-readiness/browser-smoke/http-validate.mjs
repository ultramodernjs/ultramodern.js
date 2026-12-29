import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BrowserSmokeError,
  expectedAppIdFromRootSelector,
  isBrowserProducer,
} from './contract.mjs';
import {
  boundFailureEvidence,
  formatFailureWithLogEvidence,
  readCombinedLogTail,
} from './log-tail.mjs';

/**
 * @typedef {{baseUrl:string,app:import('./contract.mjs').BrowserApp & {marker?:{build:string},staticDelivery?:import('./runtime-evidence.mjs').StaticDelivery},routes:{ssr:string,mfManifest:string}}} ReadyTarget
 * @typedef {ReadyTarget & {app:{styling?:{federation?:{rootSelector?:string}},i18n?:{namespace:string},deploy?:{cloudflare?:import('./contract.mjs').Cloudflare}}, routes:{locale:string,effectReadiness?:string}}} HttpTarget
 * @typedef {(url:string, init?:RequestInit)=>Promise<{ok:boolean,status:number,url?:string,headers?:Pick<Headers,'get'>,text():Promise<string>,arrayBuffer?():Promise<ArrayBuffer>}>} FetchImpl
 * @typedef {{fetchImpl:FetchImpl,retryDelayMs:number,timeoutMs:number}} PollOptions
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string,unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} url
 */
export function normalizeBaseUrl(url) {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/**
 * @param {string} baseUrl
 */
export function joinUrl(baseUrl, routePath = '/') {
  return new URL(routePath, `${normalizeBaseUrl(baseUrl)}/`).toString();
}

/**
 * @param {string} text
 * @returns {unknown}
 */
export function parseMaybeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} value
 * @returns {string|undefined}
 */
export function markerFromJson(value) {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  if ('build' in value && typeof value.build === 'string') {
    return value.build;
  }
  if (
    'marker' in value &&
    typeof value.marker === 'object' &&
    value.marker !== null &&
    'build' in value.marker &&
    typeof value.marker.build === 'string'
  ) {
    return value.marker.build;
  }
  for (const nested of Object.values(value)) {
    if (Array.isArray(nested)) {
      for (const item of nested) {
        const marker = markerFromJson(item);
        if (marker !== undefined && marker.length > 0) {
          return marker;
        }
      }
    } else {
      const marker = markerFromJson(nested);
      if (marker !== undefined && marker.length > 0) {
        return marker;
      }
    }
  }
  return undefined;
}

/**
 * @param {unknown} value
 * @param {string} jsonPath
 */
export function jsonPathValue(value, jsonPath) {
  let current = value;
  for (const segment of String(jsonPath).split('.').filter(Boolean)) {
    if (
      current === null ||
      typeof current !== 'object' ||
      !Object.hasOwn(current, segment)
    ) {
      return undefined;
    }
    current = Object.getOwnPropertyDescriptor(current, segment)?.value;
  }
  return current;
}

/**
 * @param {string} html
 */
export function extractUiMarker(html) {
  return html.match(/data-build-marker=["']([^"']+)["']/u)?.[1];
}

/**
 * @param {string} type
 * @param {'pass'|'fail'} status
 * @param {object} [details]
 */
export function assertion(type, status, details = {}) {
  return {
    status,
    type,
    ...details,
  };
}

/**
 * @param {boolean|string|undefined} condition
 * @param {string} message
 * @param {object} [details]
 */
export function assertPass(condition, message, details = {}) {
  if (
    condition !== true &&
    (typeof condition !== 'string' || condition.length === 0)
  ) {
    throw new BrowserSmokeError(message, details);
  }
}

/**
 * @param {string} value
 */
function diagnosticUrl(value) {
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    ) {
      return '<non-local URL>';
    }
    return boundFailureEvidence(`${url.origin}${url.pathname}`, 256);
  } catch {
    return '<unavailable URL>';
  }
}

/**
 * @param {unknown} value
 * @param {number} limit
 */
function diagnosticText(value, limit) {
  return boundFailureEvidence(
    String(value ?? '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, '[script omitted]')
      .replace(/<(?:"[^"]*"|'[^']*'|[^'">])*>/gu, ' ')
      .replace(/\bhttps?:\/\/[^\s"'<>]+/giu, diagnosticUrl)
      .replace(/[?#][^\s"'<>]*/gu, '?[REDACTED]'),
    limit,
  );
}

/**
 * @param {string} url
 * @param {FetchImpl} fetchImpl
 */
export async function fetchText(url, fetchImpl) {
  const response = await fetchImpl(url);
  return {
    body: await response.text(),
    contentType: response.headers?.get?.('content-type'),
    ok:
      response.ok &&
      (response.url === undefined ||
        response.url === '' ||
        new URL(response.url).origin === new URL(url).origin),
    status: response.status,
    url,
    finalUrl: diagnosticUrl(
      response.url !== undefined && response.url.length > 0
        ? response.url
        : url,
    ),
    ssrHeaders: {
      'x-modernjs-render': diagnosticText(
        response.headers?.get?.('x-modernjs-render'),
        128,
      ),
      'x-modern-ssr-fallback': diagnosticText(
        response.headers?.get?.('x-modern-ssr-fallback'),
        128,
      ),
    },
  };
}

/**
 * @param {ReadyTarget} target
 * @param {PollOptions} options
 */
async function waitForTargetSsr(
  target,
  { fetchImpl, retryDelayMs, timeoutMs },
) {
  const startedAt = performance.now();
  let lastError;
  let ssrResponse;
  while (performance.now() - startedAt < timeoutMs) {
    ssrResponse = undefined;
    try {
      const first = target.app.staticDelivery?.documents[0];
      if (first !== undefined) {
        await validateStaticDocument(target, first, fetchImpl);
        return;
      }
      const response = await fetchText(
        joinUrl(target.baseUrl, target.routes.ssr),
        fetchImpl,
      );
      ssrResponse = {
        requestedUrl: diagnosticUrl(response.url),
        finalUrl: response.finalUrl,
        status: response.status,
        contentType: diagnosticText(response.contentType, 128),
        headers: response.ssrHeaders,
        bodyPreview: response.finalUrl.startsWith('http')
          ? diagnosticText(response.body, 1_024)
          : '<non-local response omitted>',
      };
      if (response.status < 500) {
        const expectedBuildMarker = target.app.marker?.build;
        const actualBuildMarker = extractUiMarker(response.body);
        if (
          typeof expectedBuildMarker !== 'string' ||
          actualBuildMarker === expectedBuildMarker
        ) {
          if (!response.ok)
            throw new Error(
              `Unexpected SSR response HTTP ${response.status} or origin`,
            );
          return;
        }
        lastError = new Error(
          `${
            actualBuildMarker === undefined
              ? 'missing SSR build marker'
              : `foreign SSR build marker ${diagnosticText(actualBuildMarker, 128)}`
          }; expected ${diagnosticText(expectedBuildMarker, 128)}`,
        );
      } else {
        lastError = new Error(`HTTP ${response.status}`);
      }
    } catch (error) {
      lastError = error;
    }
    await delay(retryDelayMs);
  }
  const cause = diagnosticText(
    lastError instanceof Error ? lastError.message : lastError,
    512,
  );
  throw new BrowserSmokeError(
    `${target.app.id} did not become reachable at ${diagnosticUrl(target.baseUrl)}\ncause: ${cause}${
      ssrResponse !== undefined
        ? `\nSSR response: ${JSON.stringify(ssrResponse)}`
        : ''
    }`,
    {
      cause,
      ...(ssrResponse !== undefined ? { ssrResponse } : {}),
    },
  );
}

/**
 * @param {ReadyTarget} target
 * @param {PollOptions} options
 */
async function waitForTargetManifest(
  target,
  { fetchImpl, retryDelayMs, timeoutMs },
) {
  const manifestUrl = joinUrl(target.baseUrl, target.routes.mfManifest);
  const startedAt = performance.now();
  let lastError;
  while (performance.now() - startedAt < timeoutMs) {
    try {
      const manifest = await fetchText(manifestUrl, fetchImpl);
      if (manifest.ok && isRecord(parseMaybeJson(manifest.body))) {
        return;
      }
      lastError = new Error(
        manifest.ok
          ? 'MF manifest is not valid JSON'
          : `HTTP ${manifest.status}`,
      );
    } catch (error) {
      lastError = error;
    }
    await delay(retryDelayMs);
  }
  throw new BrowserSmokeError(
    `${target.app.id} did not publish a ready MF manifest at ${manifestUrl}`,
    {
      cause: lastError instanceof Error ? lastError.message : String(lastError),
      route: target.routes.mfManifest,
    },
  );
}

/**
 * @param {ReadyTarget} target
 * @param {{fetchImpl:FetchImpl,requireManifest?:boolean,retryDelayMs?:number,timeoutMs?:number,serverExit?:Promise<import('./bootstrap.mjs').ServerExit>,serverLogPath?:string}} options
 */
export async function waitForTarget(
  target,
  {
    fetchImpl,
    requireManifest = false,
    retryDelayMs = 500,
    serverExit,
    serverLogPath,
    timeoutMs = 60_000,
  },
) {
  const readiness = async () => {
    await waitForTargetSsr(target, { fetchImpl, retryDelayMs, timeoutMs });
    if (requireManifest) {
      await waitForTargetManifest(target, {
        fetchImpl,
        retryDelayMs,
        timeoutMs,
      });
    }
  };

  if (serverExit === undefined) {
    await readiness();
    return;
  }

  const serverExitResult = serverExit.then(exit => ({ exit }));
  let result;
  try {
    result = await Promise.race([
      readiness().then(() => Promise.race([delay(50), serverExitResult])),
      serverExitResult,
    ]);
  } catch (error) {
    const logTail = readCombinedLogTail(serverLogPath);
    const details = {
      ...(error instanceof BrowserSmokeError ? error.details : {}),
      logPath: serverLogPath,
      ...(logTail.length > 0 ? { logTail } : {}),
    };
    const cause = 'cause' in details ? details.cause : undefined;
    const failureMessage =
      typeof cause === 'string' &&
      cause.length > 0 &&
      !(error instanceof Error && error.message.includes(`cause: ${cause}`))
        ? `${error instanceof Error ? error.message : String(error)}\ncause: ${cause}`
        : error instanceof Error
          ? error.message
          : String(error);
    throw new BrowserSmokeError(
      formatFailureWithLogEvidence(failureMessage, details),
      details,
    );
  }
  if (result !== undefined) {
    const logTail =
      result.exit.logTail !== undefined && result.exit.logTail.length > 0
        ? result.exit.logTail
        : readCombinedLogTail(serverLogPath);
    const details = {
      ...result.exit,
      baseUrl: target.baseUrl,
      logPath: serverLogPath,
      ...(logTail.length > 0 ? { logTail } : {}),
    };
    throw new BrowserSmokeError(
      formatFailureWithLogEvidence(
        `${target.app.id} serve process exited before readiness`,
        details,
      ),
      details,
    );
  }
}

/** @param {ReadyTarget} target @param {FetchImpl} fetchImpl */
async function validateManifest(target, fetchImpl) {
  const { app } = target;
  const assertions = [];
  const manifest = await fetchText(
    joinUrl(target.baseUrl, target.routes.mfManifest),
    fetchImpl,
  );
  assertions.push(
    assertion('mf-manifest', manifest.ok ? 'pass' : 'fail', {
      route: target.routes.mfManifest,
      statusCode: manifest.status,
    }),
  );
  assertPass(
    manifest.ok,
    `${app.id} MF manifest returned HTTP ${manifest.status}`,
  );
  const body = parseMaybeJson(manifest.body);
  if (!isRecord(body))
    throw new BrowserSmokeError(`${app.id} MF manifest is not valid JSON`);
  const metadata = body['metaData'];
  const entry = isRecord(metadata) ? metadata['remoteEntry'] : undefined;
  assertPass(
    Array.isArray(body['exposes']) &&
      body['exposes'].length > 0 &&
      isRecord(entry) &&
      typeof entry['name'] === 'string' &&
      /\.[cm]?js$/u.test(entry['name']),
    `${app.id} MF manifest is not a public producer`,
  );
  assertions.push(
    assertion('mf-manifest-json', 'pass', { route: target.routes.mfManifest }),
  );

  return assertions;
}

/**
 * @param {ReadyTarget} target
 * @param {import('./staged-documents.mjs').DocumentEvidence} document
 * @param {FetchImpl} fetchImpl
 */
export async function validateStaticDocument(target, document, fetchImpl) {
  const { urlPath, logicalPath, byteLength, sha256 } = document;
  const url = joinUrl(target.baseUrl, urlPath);
  const init = /** @type {const} */ ({
    redirect: 'manual',
    headers: { accept: 'text/html' },
  });
  let expectedUrl = url;
  let response = await fetchImpl(expectedUrl, init);
  if (
    target.app.staticDelivery?.mode === 'assets-only' &&
    [301, 307, 308].includes(response.status)
  ) {
    const location = response.headers?.get('location');
    assertPass(
      Boolean(
        location &&
          urlPath !== '/' &&
          new URL(location, url).href === `${url}/`,
      ),
      `${target.app.id} unexpected static redirect for ${urlPath}`,
    );
    expectedUrl = `${url}/`;
    response = await fetchImpl(expectedUrl, init);
  }
  const bytes =
    response.arrayBuffer !== undefined
      ? Buffer.from(await response.arrayBuffer())
      : Buffer.from(await response.text());
  assertPass(
    (response.url === undefined ||
      response.url === '' ||
      response.url === expectedUrl) &&
      response.status === 200 &&
      response.headers?.get('content-type')?.split(';')[0] === 'text/html' &&
      bytes.byteLength === byteLength &&
      createHash('sha256').update(bytes).digest('hex') === sha256,
    `${target.app.id} static response for ${urlPath} does not match ${logicalPath}`,
  );
  return assertion('static-document', 'pass', {
    ...document,
    statusCode: response.status,
  });
}

/**
 * @param {HttpTarget} target
 * @param {{fetchImpl?:FetchImpl,includeCloudflareJsonSmokeChecks?:boolean}} [options]
 */
export async function validateHttpTarget(
  target,
  { fetchImpl = fetch, includeCloudflareJsonSmokeChecks = true } = {},
) {
  const app = target.app;
  const assertions = [];
  if (app.staticDelivery !== undefined) {
    for (const document of app.staticDelivery.documents)
      assertions.push(
        await validateStaticDocument(target, document, fetchImpl),
      );
    if (isBrowserProducer(app))
      assertions.push(...(await validateManifest(target, fetchImpl)));
    return assertions;
  }

  const ssr = await fetchText(
    joinUrl(target.baseUrl, target.routes.ssr),
    fetchImpl,
  );
  assertions.push(
    assertion('ssr-route', ssr.ok ? 'pass' : 'fail', {
      route: target.routes.ssr,
      statusCode: ssr.status,
    }),
  );
  assertPass(ssr.ok, `${app.id} SSR route returned HTTP ${ssr.status}`);

  const uiMarker = extractUiMarker(ssr.body);
  assertions.push(
    assertion(
      'ui-marker-html',
      uiMarker === app.marker?.build ? 'pass' : 'fail',
      {
        actual: uiMarker,
        expected: app.marker?.build,
      },
    ),
  );
  assertPass(
    uiMarker === app.marker?.build,
    `${app.id} SSR UI marker mismatch`,
    {
      actual: uiMarker,
      expected: app.marker?.build,
      url: ssr.url,
    },
  );

  const expectedRootAppId = expectedAppIdFromRootSelector(
    app.styling?.federation?.rootSelector,
  );
  assertions.push(
    assertion(
      'css-root-marker',
      typeof expectedRootAppId === 'string' &&
        expectedRootAppId.length > 0 &&
        ssr.body.includes(`data-app-id="${expectedRootAppId}"`)
        ? 'pass'
        : 'fail',
      {
        expected: app.styling?.federation?.rootSelector,
      },
    ),
  );
  assertPass(
    typeof expectedRootAppId === 'string' &&
      expectedRootAppId.length > 0 &&
      ssr.body.includes(`data-app-id="${expectedRootAppId}"`),
    `${app.id} SSR response is missing CSS root marker`,
  );

  if (isBrowserProducer(app))
    assertions.push(...(await validateManifest(target, fetchImpl)));

  const locale = await fetchText(
    joinUrl(target.baseUrl, target.routes.locale),
    fetchImpl,
  );
  const localeJson = parseMaybeJson(locale.body);
  assertions.push(
    assertion(
      'locale-json',
      locale.ok && isRecord(localeJson) ? 'pass' : 'fail',
      {
        namespace: app.i18n?.namespace,
        route: target.routes.locale,
        statusCode: locale.status,
      },
    ),
  );
  assertPass(locale.ok, `${app.id} locale JSON returned HTTP ${locale.status}`);
  assertPass(isRecord(localeJson), `${app.id} locale JSON is not valid JSON`);
  assertPass(
    isRecord(localeJson) &&
      app.i18n?.namespace !== undefined &&
      Object.hasOwn(localeJson, app.i18n.namespace),
    `${app.id} locale JSON is missing namespace ${app.i18n?.namespace}`,
  );

  if (
    target.routes.effectReadiness !== undefined &&
    target.routes.effectReadiness.length > 0
  ) {
    const readiness = await fetchText(
      joinUrl(target.baseUrl, target.routes.effectReadiness),
      fetchImpl,
    );
    const apiMarker = markerFromJson(parseMaybeJson(readiness.body));
    assertions.push(
      assertion(
        'effect-readiness',
        readiness.ok && apiMarker === app.marker?.build ? 'pass' : 'fail',
        {
          actual: apiMarker,
          expected: app.marker?.build,
          route: target.routes.effectReadiness,
          statusCode: readiness.status,
        },
      ),
    );
    assertPass(
      readiness.ok,
      `${app.id} Effect readiness returned HTTP ${readiness.status}`,
    );
    assertPass(
      apiMarker === app.marker?.build,
      `${app.id} API marker mismatch`,
    );
  }

  const jsonSmokeChecks = includeCloudflareJsonSmokeChecks
    ? (app.deploy?.cloudflare?.jsonSmokeChecks ?? [])
    : [];
  for (const check of jsonSmokeChecks) {
    const method = String(check.method ?? 'GET').toUpperCase();
    /** @type {Record<string,string>} */
    const headers = {};
    /** @type {RequestInit} */
    const init = { headers, method };
    if (check.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(check.body);
    }
    const url = joinUrl(target.baseUrl, check.route);
    const response = await fetchImpl(url, init);
    assertPass(
      response.url === undefined ||
        response.url === '' ||
        new URL(response.url).origin === new URL(target.baseUrl).origin,
      `${app.id} backend smoke used a foreign origin`,
    );
    const bodyText = await response.text();
    const body = parseMaybeJson(bodyText);
    const mismatches = Object.entries(check.expect ?? {}).flatMap(
      ([jsonPath, expected]) => {
        const actual = jsonPathValue(body, jsonPath);
        return JSON.stringify(actual) === JSON.stringify(expected)
          ? []
          : [{ actual, expected, path: jsonPath }];
      },
    );
    assertions.push(
      assertion(
        'backend-json-smoke',
        response.ok && body !== undefined && mismatches.length === 0
          ? 'pass'
          : 'fail',
        {
          checkId: check.id,
          method,
          mismatches,
          route: check.route,
          statusCode: response.status,
        },
      ),
    );
    assertPass(
      response.ok,
      `${app.id} backend smoke ${check.id ?? `${method} ${check.route}`} returned HTTP ${response.status}`,
    );
    assertPass(
      body !== undefined,
      `${app.id} backend smoke ${check.id ?? `${method} ${check.route}`} did not return JSON`,
    );
    assertPass(
      mismatches.length === 0,
      `${app.id} backend smoke ${check.id ?? `${method} ${check.route}`} response mismatch`,
      { mismatches },
    );
  }

  return assertions;
}
