import type { CloudflareWorkerSecurityConfig } from '../config';
import { PUBLIC_ASSETS_DIRECTORY } from './constants';
import type {
  CloudflarePublication,
  CloudflarePublicationFile,
} from './publication';
import { createCloudflareWorkerSecurityPolicy } from './security-policies';
import type { CloudflareModernConfig } from './types';
import { isRecord } from './utils';

const ASSET_CORS = [
  'Access-Control-Allow-Origin: *',
  'Access-Control-Allow-Methods: GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers: *',
];
const PLATFORM_FILE =
  /^(?:_headers|_redirects|_routes\.json|_worker\.js|\.assetsignore|wrangler\.(?:jsonc?|toml))(?:\/|$)/iu;

function unsupported(field: string): never {
  throw new Error(
    `Cloudflare assets-only cannot represent ${field} in _headers. Remove it or use deploy.worker.mode: 'worker'.`,
  );
}

// Reject unknown options as well as callbacks: silently ignoring a policy
// here would publish a different site than the operator configured.
function checkFields(
  field: string,
  options: unknown,
  checks: Record<string, (value: unknown) => boolean>,
) {
  if (options === undefined) return;
  if (!isRecord(options)) unsupported(field);
  for (const [name, value] of Object.entries(options)) {
    if (
      value !== undefined &&
      (!Object.hasOwn(checks, name) || checks[name]?.(value) !== true)
    ) {
      unsupported(`${field}.${name}`);
    }
  }
}

// Check raw strings before Worker normalization trims them. Cloudflare also
// interpolates :splat from the request path into values in the global rule.
const isString = (v: unknown) => typeof v === 'string';
const isFlag = (v: unknown) => typeof v === 'boolean';
const isLiteral = (v: unknown) =>
  isString(v) && !/[^\x20-\x7e]|:splat/u.test(v);
const isLiteralList = (v: unknown) => Array.isArray(v) && v.every(isLiteral);
const optionalHeader = (v: unknown) => v === false || isLiteral(v);
const emptyList = (v: unknown) => Array.isArray(v) && v.length === 0;

function checkSecurity(security?: CloudflareWorkerSecurityConfig) {
  if (security === undefined) return;
  const prefix = 'deploy.worker.security';
  checkFields(prefix, security, {
    enabled: isFlag,
    headers: isRecord,
    contentSecurityPolicy: isRecord,
    noindex: v => isFlag(v) || isRecord(v),
    cors: isRecord,
    cookies: isRecord,
    reason: isString,
  });
  // Application CORS requires checking Origin and handling OPTIONS. Asset
  // CORS remains independent even when other security defaults are disabled.
  checkFields(`${prefix}.cors`, security.cors, {
    assets: isFlag,
    allowedOrigins: emptyList,
    allowedMethods: emptyList,
    allowedHeaders: emptyList,
    reason: isString,
  });
  checkFields(`${prefix}.cookies`, security.cookies, {
    mutateSetCookie: v => v === false,
    reason: isString,
  });
  if (security.enabled === false) return;
  checkFields(`${prefix}.headers`, security.headers, {
    referrerPolicy: optionalHeader,
    contentTypeOptions: v => v === false || v === 'nosniff',
    permissionsPolicy: optionalHeader,
  });
  if (typeof security.noindex !== 'boolean') {
    checkFields(`${prefix}.noindex`, security.noindex, {
      localhost: isFlag,
      workersDev: isFlag,
      previewHostnames: Array.isArray,
      reason: isString,
    });
  }
  const csp = security.contentSecurityPolicy;
  const field = `${prefix}.contentSecurityPolicy`;
  checkFields(field, csp, {
    mode: v => v === 'off' || v === 'report-only' || v === 'enforce',
    directives: isRecord,
    frameAncestors: v => v === false || isLiteralList(v),
    additionalConnectSrc: isLiteralList,
    additionalScriptSrc: isLiteralList,
    additionalStyleSrc: isLiteralList,
    additionalImgSrc: isLiteralList,
    reportUri: isLiteral,
    reason: isString,
  });
  for (const [name, value] of Object.entries(csp?.directives ?? {})) {
    if (
      !/^[a-zA-Z0-9-]+$/u.test(name) ||
      !(optionalHeader(value) || isLiteralList(value))
    ) {
      unsupported(`${field}.directives.${name}`);
    }
  }
}

function previewHosts({
  workersDev,
  localhost,
  previewHostnames,
}: {
  workersDev: boolean;
  localhost: boolean;
  previewHostnames: string[];
}) {
  const hosts = new Set<string>();
  // Wrangler allows one splat, needed for the path. Each named host
  // placeholder matches one DNS label. A version prefix shares the Worker label.
  if (workersDev) {
    hosts.add(':account.workers.dev');
    hosts.add(':worker.:account.workers.dev');
  }
  if (localhost) {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
    hosts.add('[::1]');
  }
  for (const raw of previewHostnames) {
    const host = typeof raw === 'string' ? raw.toLowerCase() : '';
    if (
      host !== '[::1]' &&
      (host.length > 253 ||
        host
          .split('.')
          .some(
            label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
          ))
    ) {
      unsupported(
        'deploy.worker.security.noindex.previewHostnames (list exact hostnames without wildcards, schemes or ports)',
      );
    }
    // Overlapping rules append, rather than replace, X-Robots-Tag.
    if (!workersDev || !/^(?:[^.]+\.){1,2}workers\.dev$/u.test(host))
      hosts.add(host);
  }
  return hosts;
}

function isAsset({ kind, logicalPath }: CloudflarePublicationFile) {
  if (kind === 'federation' || kind === 'federation-css') return true;
  if (kind === 'browser')
    return !/\.html?(?:\.(?:br|gz|zst))?$/iu.test(logicalPath);
  return (
    (kind === 'public' || kind === 'declared') &&
    /\.(?:[cm]?js|css|wasm|woff2?|ttf|otf|eot|avif|bmp|gif|ico|jpe?g|png|svg|webp|mp[34]|ogg|wav|webm|webmanifest)$/iu.test(
      logicalPath,
    )
  );
}

export function createStaticHeaders(
  modernConfig: CloudflareModernConfig,
  publication: CloudflarePublication,
): string | undefined {
  checkSecurity(modernConfig.deploy?.worker?.security);
  const policy = createCloudflareWorkerSecurityPolicy(modernConfig);
  const rules: string[] = [];
  function add(selector: string, lines: string[]) {
    if (lines.length === 0) return;
    const rule = [selector, ...lines.map(line => `  ${line}`)];
    if (rule.some(line => line.length > 2000))
      unsupported('lines beyond the Wrangler limit of 2000 characters');
    if (rules.length >= 100) unsupported('more than 100 Wrangler header rules');
    rules.push(rule.join('\n'));
  }

  let cspHeader: string | undefined;
  if (policy.headers !== undefined) {
    const { headers, contentSecurityPolicy: csp, noindex } = policy;
    const global: string[] = [];
    for (const [name, value] of [
      ['Referrer-Policy', headers.referrerPolicy],
      ['X-Content-Type-Options', headers.contentTypeOptions],
      ['Permissions-Policy', headers.permissionsPolicy],
    ] as const) {
      if (typeof value === 'string' && value.trim() !== '')
        global.push(`${name}: ${value.trim()}`);
    }
    const directives = Object.entries(csp.directives)
      .filter(([, values]) => values.length > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, values]) => `${name} ${values.join(' ')}`)
      .join('; ');
    if (csp.mode !== 'off' && directives !== '') {
      cspHeader =
        csp.mode === 'enforce'
          ? 'Content-Security-Policy'
          : 'Content-Security-Policy-Report-Only';
      global.push(`${cspHeader}: ${directives}`);
    }
    add('/*', global);
    for (const host of previewHosts(noindex)) {
      add(`https://${host}/*`, ['X-Robots-Tag: noindex, nofollow']);
    }
  }

  // The asset router matches request URLs, not MIME types. Even /*.js can
  // serve an authored .js.html document or a custom HTML 404 page.
  const assetHeaders = [
    ...(policy.cors.assets ? ASSET_CORS : []),
    ...(cspHeader !== undefined ? [`! ${cspHeader}`] : []),
  ];
  for (const file of publication.files) {
    if (file.kind === 'private') continue;
    const name = file.logicalPath.slice(PUBLIC_ASSETS_DIRECTORY.length + 1);
    if (PLATFORM_FILE.test(name)) unsupported(`authored ${file.logicalPath}`);
    if (assetHeaders.length === 0 || !isAsset(file)) continue;
    if (name.includes('*'))
      unsupported(`wildcard in asset path ${file.logicalPath}`);
    add(`/${name.split('/').map(encodeURIComponent).join('/')}`, assetHeaders);
  }
  return rules.length > 0 ? `${rules.join('\n\n')}\n` : undefined;
}
