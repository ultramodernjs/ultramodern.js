import { identityCacheKey, type RendererIdentity } from '../identity';
import type {
  DocumentCachePolicy,
  ResponseHeaders,
  ResponsePolicy,
} from './types';

type CacheMode = DocumentCachePolicy['mode'];

/** Compute this before looking up any application-provided request key. */
export function documentCacheKey(
  identity: RendererIdentity,
  requestKey: string,
): string {
  if (typeof requestKey !== 'string' || requestKey.length === 0) {
    throw new TypeError('A document cache request key must be nonempty.');
  }
  return JSON.stringify([identityCacheKey(identity), requestKey]);
}

/** Header fields with each Set-Cookie kept as its own entry. */
export function responseHeaders(headers: Headers): [string, string][] {
  const fields: [string, string][] = [];
  headers.forEach((value, name) => {
    if (name !== 'set-cookie') fields.push([name, value]);
  });
  for (const cookie of headers.getSetCookie()) {
    fields.push(['set-cookie', cookie]);
  }
  return fields;
}

export function policyHeaders(headers: ResponseHeaders): Headers {
  const result = new Headers();
  for (const [name, value] of headers) result.append(name, value);
  return result;
}

type CacheDirectives = { mode: CacheMode; ages: number[] };

const NO_STORE: CacheDirectives = { mode: 'no-store', ages: [] };

const CACHE_DIRECTIVE =
  /\s*([!#$%&'*+.^_`|~\w-]+)\s*(?:=\s*([!#$%&'*+.^_`|~\w-]+|"(?:[^"\\]|\\.)*"))?\s*(?:,|$)/uy;

/**
 * Every Cache-Control directive in order, names lowercased, or `undefined`
 * when any part is malformed (an unterminated quote, trailing syntax). Quoted
 * values are consumed whole, so their text is never read as a directive.
 */
export function parseCacheControl(
  value: string,
): { name: string; value: string | undefined }[] | undefined {
  const directives: { name: string; value: string | undefined }[] = [];
  let index = 0;
  while (index < value.length) {
    CACHE_DIRECTIVE.lastIndex = index;
    const match = CACHE_DIRECTIVE.exec(value);
    if (match?.[1] === undefined || CACHE_DIRECTIVE.lastIndex === index)
      return undefined;
    directives.push({ name: match[1].toLowerCase(), value: match[2] });
    index = CACHE_DIRECTIVE.lastIndex;
  }
  return directives;
}

/** Read Cache-Control. Malformed or repeated lifetimes never cache. */
function cacheDirectives(value: string | null): CacheDirectives {
  let mode: CacheMode = 'public';
  const ages: number[] = [];
  const ageNames = new Set<string>();
  const parsed = parseCacheControl(value ?? '');
  if (parsed == null) return NO_STORE;
  for (const { name, value: raw } of parsed) {
    if (name === 'no-store' || name === 'no-cache') mode = 'no-store';
    else if (name === 'private' && mode !== 'no-store') mode = 'private';
    if (name === 'max-age' || name === 's-maxage') {
      const age = Number(raw);
      if (
        ageNames.has(name) ||
        !/^\d+$/u.test(raw ?? '') ||
        !Number.isSafeInteger(age)
      ) {
        return NO_STORE;
      }
      ageNames.add(name);
      ages.push(age);
    }
  }
  return { mode, ages };
}

/** The `max-age` and `s-maxage` lifetimes these headers declare. */
export function headerMaxAgeSeconds(headers: Headers): number[] {
  return cacheDirectives(headers.get('cache-control')).ages;
}

/** The most shareable mode these headers allow; lifetimes go into `ages`. */
function headerCacheMode(headers: Headers, ages: number[]): CacheMode {
  const control = cacheDirectives(headers.get('cache-control'));
  ages.push(...control.ages);
  if (
    headers.has('set-cookie') ||
    headers
      .get('vary')
      ?.split(',')
      .some(value => value.trim() === '*') === true
  ) {
    return 'no-store';
  }
  return control.mode;
}

function isSingleHtmlContentType(headers: Headers): boolean {
  const type = headers.get('content-type');
  return (
    type?.includes(',') !== true &&
    type?.split(';')[0]?.trim().toLowerCase() === 'text/html'
  );
}

export function permitsDocumentCache(policy: ResponsePolicy): boolean {
  if (
    policy.kind !== 'document' ||
    policy.status !== 200 ||
    policy.cache.mode !== 'public'
  ) {
    return false;
  }
  const headers = policyHeaders(policy.headers);
  return (
    headerCacheMode(headers, []) === 'public' &&
    isSingleHtmlContentType(headers)
  );
}

/**
 * Narrow a policy's cache to what every header source allows, then write the
 * matching Cache-Control to `outgoing`. Only a 200 HTML document can be public;
 * its lifetime is the shortest one any source declares.
 */
export function restrictDocumentCache(
  policy: ResponsePolicy,
  sources: readonly Headers[],
  outgoing: Headers,
): DocumentCachePolicy {
  const original = policyHeaders(policy.headers);
  let mode: CacheMode = policy.cache.mode;
  const ages =
    policy.cache.mode === 'public' ? [policy.cache.maxAgeSeconds] : [];
  for (const headers of [original, ...sources, outgoing]) {
    const restricted = headerCacheMode(headers, ages);
    if (restricted === 'no-store') mode = 'no-store';
    else if (restricted === 'private' && mode === 'public') mode = 'private';
  }
  if (
    policy.kind !== 'document' ||
    policy.status !== 200 ||
    !isSingleHtmlContentType(original) ||
    !isSingleHtmlContentType(outgoing)
  ) {
    mode = 'no-store';
  }
  if (mode === 'public') {
    const maxAgeSeconds = Math.min(...ages);
    outgoing.set(
      'cache-control',
      `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}, must-revalidate`,
    );
    return { mode, maxAgeSeconds };
  }
  outgoing.set(
    'cache-control',
    mode === 'private' ? 'private, max-age=0, must-revalidate' : 'no-store',
  );
  return { mode };
}
