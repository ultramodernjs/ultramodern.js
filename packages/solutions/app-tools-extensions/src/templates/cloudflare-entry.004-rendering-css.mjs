import { isFetchBinding } from './cloudflare-entry.001-bootstrap-security.mjs';
/** @import { DispatchContext, DispatchEnv, FragmentDefinition, FragmentIdentity, WorkerManifest } from './cloudflare-entry.001-bootstrap-security.mjs' */

/** @typedef {Record<string, string | undefined>} StylesheetAttributes */

/** @typedef {{ href: string, preloadHref: string, reactResource: boolean }} StylesheetEntry */

/** @typedef {string | Uint8Array} StylesheetChunk */

/**
 * @typedef {string | number | boolean | null} FragmentJsonPrimitive
 * @typedef {Partial<Record<'boundaryId' | 'expose' | 'remote' | 'buildMarker' | 'digest' | 'sourceRevision' | 'unitId', unknown>>} FragmentProvenance
 * @typedef {{binding: FragmentBinding, fragment: FragmentDefinition, stylesheetHrefs: Set<string>}} FragmentConfiguration
 * @typedef {{alias?: string, federationContainerName?: string, entry?: string}} FragmentRemote
 * @typedef {{binding: string, fragments?: FragmentDefinition[]}} FragmentBinding
 * @typedef {FragmentIdentity & {status: 'degraded', reason: string, renderedExposes?: never, stylesheetHrefs?: never}} FragmentFailure
 * @typedef {FragmentIdentity & {status: 'ready', buildMarker: string, digest: string, html: string, provenance: FragmentProvenance}} FragmentReady
 * @typedef {FragmentReady & {renderedExposes: {boundaryId: string, expose: string}[], stylesheetHrefs: string[]}} FragmentFetched
 * @typedef {FragmentReady | FragmentFailure} FragmentResult
 */

/**
 * @typedef {{entryName: string, entryPath?: string}} RenderCssRoute
 * @typedef {{routeAssets?: Record<string, {assets?: unknown[], referenceCssAssets?: unknown[]}>}} RenderCssManifest
 * @typedef {{route: RenderCssRoute, routeManifest: RenderCssManifest, loadableStats: unknown, htmlTemplate?: string, entryName: string}} RenderCssResource
 * @typedef {{getCurrentStylesheetHrefs(boundaryId?: string, expose?: string): string[] | undefined, getStylesheetHrefs(): Promise<string[]>}} RenderCssFragments
 */

/**
 * @typedef {{referenceCssAssets?: unknown, assets?: unknown}} RemoteCssRouteAssets
 * @typedef {{routeAssets?: Record<string, RemoteCssRouteAssets>}} RemoteCssRoutes
 * @typedef {{css?: {sync?: unknown, async?: unknown}}} RemoteCssAssets
 * @typedef {{path?: string, name?: string, css?: string[], assets?: RemoteCssAssets}} RemoteCssExpose
 * @typedef {{metaData?: {publicPath?: unknown}, exposes?: (RemoteCssExpose | null)[]}} RemoteCssManifest
 * @typedef {RemoteCssManifest & RemoteCssRoutes} RemoteCssJson
 * @typedef {Map<string, Promise<RemoteCssJson | null>>} RemoteCssPending
 * @typedef {{entry?: unknown, alias?: string, federationContainerName?: string}} RemoteCssRemote
 */

export function createNoopMonitors() {
  const noop = () => {};

  return {
    counter: noop,
    debug: noop,
    error: noop,
    info: noop,
    push: noop,
    timing: noop,
    trace: noop,
    warn: noop,
  };
}

export const DISTRIBUTED_SSR_FRAGMENTS_LOCALS_KEY =
  '__modernDistributedSsrFragments';

const DISTRIBUTED_SSR_FRAGMENT_REQUEST_LOCALS_KEY =
  '__modernDistributedSsrFragmentRequest';

const DISTRIBUTED_SSR_CSS_HEADER = 'x-modern-distributed-ssr-css';

const DISTRIBUTED_SSR_PROVENANCE_HEADER = 'x-modern-distributed-ssr-provenance';

const CLOUDFLARE_STYLESHEET_LINKS_SENTINEL =
  '<meta data-modern-cloudflare-stylesheet-links>';

/**
 * @param {string} remote
 * @param {string} expose
 */
function distributedSsrFragmentKey(remote, expose) {
  return `${remote}::${expose}`;
}

/** @param {string} value */
function escapeFragmentRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string} openingTag
 * @param {string} name
 * @param {string} value
 */
function openingTagHasAttribute(openingTag, name, value) {
  const pattern = new RegExp(
    `\\s${escapeFragmentRegExp(name)}=(?:"${escapeFragmentRegExp(value)}"|'${escapeFragmentRegExp(value)}')`,
    'u',
  );

  return pattern.test(openingTag);
}

/**
 * @param {string} html
 * @param {string} boundaryId
 * @param {string} expose
 */
function extractRenderedBoundaryElement(html, boundaryId, expose) {
  const boundaryPattern = new RegExp(
    `\\sdata-modern-boundary-id=(?:"${escapeFragmentRegExp(boundaryId)}"|'${escapeFragmentRegExp(boundaryId)}')`,
    'u',
  );
  const boundaryMatch = boundaryPattern.exec(html);
  if (boundaryMatch === null) {
    return undefined;
  }

  const openingStart = html.lastIndexOf('<', boundaryMatch.index);
  const openingEnd = html.indexOf('>', boundaryMatch.index);
  if (openingStart < 0 || openingEnd < 0) {
    return undefined;
  }

  const openingTag = html.slice(openingStart, openingEnd + 1);
  const tagName = /^<([a-z][\w:-]*)\b/iu.exec(openingTag)?.[1];
  if (
    tagName === undefined ||
    !openingTagHasAttribute(openingTag, 'data-modern-mf-expose', expose)
  ) {
    return undefined;
  }

  const tagPattern = new RegExp(
    `<\\/?${escapeFragmentRegExp(tagName)}\\b[^>]*>`,
    'giu',
  );
  let depth = 0;

  for (const tagMatch of html.slice(openingStart).matchAll(tagPattern)) {
    const tag = tagMatch[0];
    const absoluteStart = openingStart + (tagMatch.index ?? 0);
    if (tag.startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(openingStart, absoluteStart + tag.length);
      }
    } else if (!tag.endsWith('/>')) {
      depth += 1;
    }
  }

  return undefined;
}

/**
 * @param {string} html
 * @param {string} boundaryId
 * @param {string} expose
 * @param {'start' | 'end'} marker
 */
function findFragmentMarker(html, boundaryId, expose, marker, fromIndex = 0) {
  const tagPattern = /<template\b[^>]*>/giu;
  tagPattern.lastIndex = fromIndex;

  for (const match of html.matchAll(tagPattern)) {
    const tag = match[0];
    if (
      openingTagHasAttribute(tag, 'data-modern-boundary-id', boundaryId) &&
      openingTagHasAttribute(tag, 'data-modern-mf-expose', expose) &&
      openingTagHasAttribute(tag, 'data-modern-distributed-ssr-marker', marker)
    ) {
      return {
        end: (match.index ?? 0) + tag.length,
        start: match.index ?? 0,
      };
    }
  }

  return undefined;
}

/**
 * @param {string} html
 * @param {string} boundaryId
 * @param {string} expose
 */
function extractRenderedFragmentHtml(html, boundaryId, expose) {
  const start = findFragmentMarker(html, boundaryId, expose, 'start');
  if (start !== undefined) {
    const startClose = html.indexOf('</template>', start.end);
    const contentStart =
      startClose === -1 ? start.end : startClose + '</template>'.length;
    const end = findFragmentMarker(
      html,
      boundaryId,
      expose,
      'end',
      contentStart,
    );

    if (end !== undefined && end.start >= contentStart) {
      return html.slice(contentStart, end.start);
    }
  }

  return extractRenderedBoundaryElement(html, boundaryId, expose);
}

/** @param {string} openingTag */
function readOpeningTagAttributes(openingTag) {
  /** @type {StylesheetAttributes} */
  const attributes = {};
  const opening = /^<\/?[A-Za-z][\w:-]*/u.exec(openingTag);
  if (opening === null) return attributes;
  let remaining = openingTag.slice(opening[0].length);
  const attribute =
    /^\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/u;
  while (remaining.length > 0) {
    const match = attribute.exec(remaining);
    if (match?.[1] === undefined) break;
    const name = match[1].toLowerCase();
    if (!Object.hasOwn(attributes, name))
      attributes[name] = match[2] ?? match[3] ?? match[4] ?? '';
    remaining = remaining.slice(match[0].length);
  }
  return attributes;
}

/**
 * @param {string} openingTag
 * @param {string} name
 */
function readOpeningTagAttribute(openingTag, name) {
  const pattern = new RegExp(
    `\\s${escapeFragmentRegExp(name)}=(?:"([^"]*)"|'([^']*)')`,
    'iu',
  );
  const match = pattern.exec(openingTag);

  return match?.[1] ?? match?.[2];
}

/** @param {string} html */
function collectStylesheetHrefs(html) {
  const hrefs = [];

  for (const match of html.matchAll(/<link\b[^>]*>/giu)) {
    const link = match[0];
    const rel = readOpeningTagAttribute(link, 'rel');
    const href = readOpeningTagAttribute(link, 'href');

    if (
      href !== undefined &&
      href !== '' &&
      rel?.toLowerCase().split(/\s+/u).includes('stylesheet') === true
    ) {
      hrefs.push(href);
    }
  }

  return hrefs;
}

/**
 * @param {string} href
 * @param {string} requestUrl
 */
function normalizeStylesheetHref(href, requestUrl) {
  try {
    return new URL(href, requestUrl).toString();
  } catch {
    return href;
  }
}

/**
 * @param {string} html
 * @param {Set<string> | undefined} seenHrefs
 * @param {string} requestUrl
 */
function dedupeStylesheetLinks(html, seenHrefs = new Set(), requestUrl) {
  return html.replace(/<link\b[^>]*>/giu, link => {
    const rel = readOpeningTagAttribute(link, 'rel');
    const href = readOpeningTagAttribute(link, 'href');

    if (
      href === undefined ||
      href === '' ||
      rel?.toLowerCase().split(/\s+/u).includes('stylesheet') !== true
    ) {
      return link;
    }

    const normalizedHref = normalizeStylesheetHref(href, requestUrl);
    if (seenHrefs.has(normalizedHref)) {
      return '';
    }

    seenHrefs.add(normalizedHref);
    return link;
  });
}

/** @param {string} html */
function stripStylesheetLinks(html) {
  return html.replace(/<link\b[^>]*>/giu, link => {
    const rel = readOpeningTagAttribute(link, 'rel');
    return rel?.toLowerCase().split(/\s+/u).includes('stylesheet') === true
      ? ''
      : link;
  });
}

/** @param {readonly StylesheetEntry[]} stylesheetEntries */
function createStylesheetLinksHtml(stylesheetEntries) {
  return stylesheetEntries
    .map(({ href, reactResource }) =>
      reactResource
        ? `<link href="${escapeAttribute(href)}" rel="stylesheet" type="text/css" data-precedence="default">`
        : `<link rel="stylesheet" href="${escapeAttribute(href)}">`,
    )
    .join('');
}

/**
 * @param {ReadableStream<StylesheetChunk>} body
 * @param {readonly StylesheetEntry[]} stylesheetEntries
 * @param {string} requestUrl
 * @param {(attributes: StylesheetAttributes) => Promise<readonly string[]>} [resolveRemoteCss]
 * @returns {ReadableStream<Uint8Array>}
 */
function createStylesheetLinkStream(
  body,
  stylesheetEntries,
  requestUrl,
  resolveRemoteCss = async () => [],
) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  /** @type {Set<string>} */
  const seenHrefs = new Set();
  const pendingEntries = [...stylesheetEntries];
  const maxTagLength = 64 * 1024;
  const maxHeadLength = 256 * 1024;
  /** @type {ReadableStreamDefaultReader<StylesheetChunk> | undefined} */
  let reader;
  let cancelled = false;
  let finished = false;
  /** @type {string[] | undefined} */
  let headParts;
  let headLength = 0;
  /** @type {number | undefined} */
  let headSlot;
  /** @type {{ comment: true } | { comment: false, tag: string } | undefined} */
  let rawText;
  let pending = '';

  /** @param {readonly StylesheetEntry[]} entries */
  const linksFor = entries => {
    const missing = entries.filter(({ preloadHref }) => {
      if (seenHrefs.has(preloadHref)) return false;
      seenHrefs.add(preloadHref);
      return true;
    });
    return createStylesheetLinksHtml(missing);
  };
  /** @param {string} value */
  const tagEnd = value => {
    let quote;
    for (let index = 1; index < value.length; index += 1) {
      const character = value[index];
      if (quote !== undefined) {
        if (character === quote) quote = undefined;
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '>') {
        return index;
      }
    }
    return -1;
  };

  /** @param {boolean} final */
  const consume = async final => {
    let output = '';
    /** @param {string} value */
    const append = value => {
      if (headParts === undefined) {
        output += value;
      } else {
        headLength += encoder.encode(value).byteLength;
        if (headLength > maxHeadLength)
          throw new RangeError('Cloudflare HTML stream head exceeds 256 KiB');
        headParts.push(value);
      }
    };
    while (pending.length > 0 && !cancelled) {
      if (rawText !== undefined) {
        const match = rawText.comment
          ? /-->/u.exec(pending)
          : new RegExp(`</${rawText.tag}(?=[\\s/>])`, 'iu').exec(pending);
        if (match === null) {
          const keep = final ? 0 : rawText.comment ? 2 : rawText.tag.length + 2;
          const available = Math.max(0, pending.length - keep);
          append(pending.slice(0, available));
          pending = pending.slice(available);
          break;
        }
        const end = match.index + (rawText.comment ? match[0].length : 0);
        append(pending.slice(0, end));
        pending = pending.slice(end);
        rawText = undefined;
        continue;
      }
      const opening = pending.indexOf('<');
      if (opening < 0) {
        append(pending);
        pending = '';
        break;
      }
      if (opening > 0) {
        append(pending.slice(0, opening));
        pending = pending.slice(opening);
      }
      if (!final && pending.length < 4 && '<!--'.startsWith(pending)) break;
      if (pending.startsWith('<!--')) {
        append('<!--');
        pending = pending.slice(4);
        rawText = { comment: true };
        continue;
      }
      const closing = tagEnd(pending);
      if (closing < 0) {
        if (encoder.encode(pending).byteLength > maxTagLength)
          throw new RangeError(
            'Cloudflare HTML stream has an unterminated tag larger than 64 KiB',
          );
        if (final) {
          append(pending);
          pending = '';
        }
        break;
      }
      if (
        encoder.encode(pending.slice(0, closing + 1)).byteLength > maxTagLength
      )
        throw new RangeError('Cloudflare HTML stream tag exceeds 64 KiB');
      const tag = pending.slice(0, closing + 1);
      pending = pending.slice(closing + 1);
      if (/^<head(?:\s|>)/iu.test(tag)) {
        headParts = [];
        headLength = 0;
        headSlot = undefined;
      }
      if (
        tag === CLOUDFLARE_STYLESHEET_LINKS_SENTINEL &&
        headParts !== undefined
      ) {
        if (headSlot === undefined) {
          headSlot = headParts.length;
          append('');
        }
        continue;
      }
      const attributes = readOpeningTagAttributes(tag);
      if (
        output.length > 0 &&
        headParts === undefined &&
        (attributes['data-modern-boundary-id'] ?? '') !== '' &&
        (attributes['data-modern-mf-expose'] ?? '') !== ''
      ) {
        pending = tag + pending;
        return output;
      }
      if (/^<link(?=[\s/>])/iu.test(tag)) {
        const rel = attributes['rel'];
        const href = attributes['href'];
        if (
          href !== undefined &&
          href !== '' &&
          rel?.toLowerCase().split(/\s+/u).includes('stylesheet') === true
        ) {
          const normalized = normalizeStylesheetHref(href, requestUrl);
          if (seenHrefs.has(normalized)) continue;
          seenHrefs.add(normalized);
        }
      }
      const remoteHrefs = await resolveRemoteCss(attributes);
      const remoteEntries = remoteHrefs.map(href => ({
        href,
        preloadHref: normalizeStylesheetHref(href, requestUrl),
        reactResource: true,
      }));
      if (headParts !== undefined) pendingEntries.push(...remoteEntries);
      else append(linksFor(remoteEntries));
      if (/^<\/head\s*>$/iu.test(tag) && headParts !== undefined) {
        const links = linksFor(pendingEntries);
        if (headSlot === undefined) append(links);
        else {
          headLength += encoder.encode(links).byteLength;
          if (headLength > maxHeadLength)
            throw new RangeError('Cloudflare HTML stream head exceeds 256 KiB');
          headParts[headSlot] = links;
        }
        append(tag);
        output += headParts.join('');
        headParts = undefined;
      } else {
        append(tag);
      }
      const rawOpening = /^<(script|style|title|textarea)(?=[\s/>])/iu.exec(
        tag,
      );
      if (rawOpening?.[1] !== undefined)
        rawText = { comment: false, tag: rawOpening[1].toLowerCase() };
    }
    if (final && headParts !== undefined) {
      if (headSlot !== undefined) {
        const links = linksFor(pendingEntries);
        headLength += encoder.encode(links).byteLength;
        if (headLength > maxHeadLength)
          throw new RangeError('Cloudflare HTML stream head exceeds 256 KiB');
        headParts[headSlot] = links;
      }
      output += headParts.join('');
      headParts = undefined;
    }
    return output;
  };

  return new ReadableStream(
    {
      async pull(controller) {
        try {
          reader ??= body.getReader();
          while (!cancelled) {
            const output = await consume(finished);
            if (cancelled) return;
            if (output.length > 0) controller.enqueue(encoder.encode(output));
            if (finished && pending.length === 0) {
              reader.releaseLock();
              controller.close();
            }
            if (output.length > 0 || finished) return;
            const result = await reader.read();
            finished = result.done;
            pending += result.done
              ? decoder.decode()
              : typeof result.value === 'string'
                ? result.value
                : decoder.decode(result.value, { stream: true });
          }
        } catch (error) {
          if (cancelled) return;
          cancelled = true;
          // The error reaches the client without waiting on the source's
          // cancel hook, which may never settle.
          reader?.cancel(error).catch(() => {});
          reader?.releaseLock();
          controller.error(error);
        }
      },
      cancel(reason) {
        cancelled = true;
        if (reader !== undefined) {
          reader.cancel(reason).catch(() => {});
          reader.releaseLock();
        } else {
          body.cancel(reason).catch(() => {});
        }
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * @param {Response} response
 * @returns {string[] | undefined}
 */
function readFragmentStylesheetAssets(response) {
  const value = response.headers.get(DISTRIBUTED_SSR_CSS_HEADER);

  if (value === null) {
    return undefined;
  }

  try {
    /** @type {unknown} */
    const assets = JSON.parse(value);

    return Array.isArray(assets) &&
      assets.every(asset => typeof asset === 'string' && asset.endsWith('.css'))
      ? assets
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @template T
 * @param {string | undefined} text
 * @param {T} absent
 * @returns {T}
 */
function parseEmbeddedJson(text, absent) {
  return text === undefined ? absent : JSON.parse(text);
}

/** @param {string} fragmentHtml */
function createHydratableFragmentHtml(fragmentHtml) {
  return `<!--$-->${fragmentHtml}<!--/$-->`;
}

/** @param {string} value */
async function sha256Hex(value) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
  );

  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {unknown} props */
function serializeDistributedSsrProps(props) {
  const seen = new WeakSet();
  const serialized = JSON.stringify(props, (_key, value) => {
    if (
      typeof value === 'bigint' ||
      typeof value === 'function' ||
      typeof value === 'symbol'
    ) {
      throw new TypeError('Distributed SSR props must be JSON serializable.');
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError('Distributed SSR props must contain finite numbers.');
    }
    if (value !== null && typeof value === 'object') {
      if (seen.has(value)) {
        throw new TypeError('Distributed SSR props must not contain cycles.');
      }
      seen.add(value);
    }
    return value;
  });

  if (typeof serialized !== 'string') {
    throw new TypeError('Distributed SSR props must serialize to JSON.');
  }

  return serialized;
}

/** @param {Response} response */
function readFragmentProvenance(response) {
  const value = response.headers.get(DISTRIBUTED_SSR_PROVENANCE_HEADER);
  if (value === null) {
    return undefined;
  }

  try {
    /** @type {FragmentProvenance | FragmentJsonPrimitive} */
    const provenance = JSON.parse(decodeURIComponent(value));
    return provenance !== null && typeof provenance === 'object'
      ? provenance
      : undefined;
  } catch {
    return undefined;
  }
}

/** @param {Request} request */
function fragmentLocale(request) {
  const segment = new URL(request.url).pathname.split('/').filter(Boolean)[0];

  return segment !== undefined &&
    segment !== '' &&
    /^[a-z\d-]+$/iu.test(segment)
    ? segment
    : 'en';
}

/**
 * @param {FragmentIdentity} fragment
 * @param {string} reason
 * @returns {FragmentFailure}
 */
function createFragmentFailure(fragment, reason) {
  return {
    boundaryId: fragment.boundaryId,
    expose: fragment.expose,
    reason,
    remote: fragment.remote,
    status: 'degraded',
  };
}

/**
 * @param {FragmentBinding} binding
 * @param {FragmentIdentity} fragment
 * @param {string} reason
 */
function emitFragmentFailure(binding, fragment, reason) {
  try {
    console.error(
      JSON.stringify({
        appName: 'modern-js-cloudflare-worker',
        eventName: 'modernjs:microvertical-server-fallback',
        metadata: {
          classification: 'remote-unavailable',
          expose: fragment.expose,
          platform: 'cloudflare-service-binding',
          reason,
          remote: fragment.remote,
          serviceBinding: binding.binding,
          status: 'degraded',
        },
        phase: 'discovery',
        reason: 'remote-unavailable',
        schemaVersion: 1,
      }),
    );
  } catch {}
}

/** @param {Request} request */
function readDistributedSsrFragmentRequest(request) {
  if (request.headers.get('x-modern-js-fragment-request') !== '1') {
    return undefined;
  }

  try {
    const boundaryId = request.headers.get(
      'x-modern-distributed-ssr-boundary-id',
    );
    const expose = request.headers.get('x-modern-distributed-ssr-expose');
    const propsValue = request.headers.get('x-modern-distributed-ssr-props');
    const remote = request.headers.get('x-modern-distributed-ssr-remote');
    const sourceUrl = request.headers.get(
      'x-modern-distributed-ssr-source-url',
    );
    /** @type {Record<string, unknown> | unknown[] | FragmentJsonPrimitive} */
    const props = JSON.parse(decodeURIComponent(propsValue ?? ''));
    if (
      boundaryId === null ||
      boundaryId === '' ||
      expose === null ||
      expose === '' ||
      remote === null ||
      remote === '' ||
      sourceUrl === null ||
      sourceUrl === '' ||
      props === null ||
      typeof props !== 'object' ||
      Array.isArray(props)
    ) {
      return undefined;
    }

    return { boundaryId, expose, props, remote, sourceUrl };
  } catch {
    return undefined;
  }
}

/** @param {string} htmlTemplate */
function withCloudflareStylesheetLinksSentinel(htmlTemplate) {
  if (htmlTemplate.includes(CLOUDFLARE_STYLESHEET_LINKS_SENTINEL)) {
    return htmlTemplate;
  }

  const closingHeads = [...htmlTemplate.matchAll(/<\/head\s*>/giu)];
  const closingHead = closingHeads.at(-1);
  if (closingHead?.index === undefined) {
    return htmlTemplate;
  }

  return `${htmlTemplate.slice(
    0,
    closingHead.index,
  )}${CLOUDFLARE_STYLESHEET_LINKS_SENTINEL}${htmlTemplate.slice(
    closingHead.index,
  )}`;
}

/**
 * @param {{entryName: string}} route
 * @param {RemoteCssRoutes | undefined} routeManifest
 */
function collectRouteCssAssets(route, routeManifest) {
  const routeAssets = routeManifest?.routeAssets || {};
  const candidateKeys = [route.entryName, `async-${route.entryName}`].filter(
    Boolean,
  );
  /** @type {Set<string>} */
  const assets = new Set();

  for (const key of candidateKeys) {
    const routeAsset = routeAssets[key];
    const cssAssets = [
      ...(Array.isArray(routeAsset?.referenceCssAssets)
        ? routeAsset.referenceCssAssets
        : []),
      ...(Array.isArray(routeAsset?.assets) ? routeAsset.assets : []),
    ];

    for (const asset of cssAssets) {
      if (typeof asset === 'string' && asset.endsWith('.css')) {
        assets.add(asset);
      }
    }
  }

  return [...assets];
}

/** @param {string} html */
function collectRenderedFederatedExposes(html) {
  const renderedExposes = [];
  const tagPattern =
    /<[^>]*data-modern-(?:boundary-id|mf-expose)=["'][^"']+["'][^>]*>/g;
  const attributePattern =
    /\s(data-modern-(?:boundary-id|mf-expose))=["']([^"']+)["']/g;

  for (const [tag] of html.matchAll(tagPattern)) {
    /** @type {Record<string, string | undefined>} */
    const attributes = {};

    for (const [, name, value] of tag.matchAll(attributePattern)) {
      if (name !== undefined) attributes[name] = value;
    }

    const boundaryId = attributes['data-modern-boundary-id'];
    const expose = attributes['data-modern-mf-expose'];

    if (
      boundaryId !== undefined &&
      boundaryId !== '' &&
      expose !== undefined &&
      expose !== ''
    ) {
      renderedExposes.push({ boundaryId, expose });
    }
  }

  return renderedExposes;
}

/**
 * @param {RemoteCssRemote} remote
 * @param {Request} request
 */
function getRemoteManifestUrl(remote, request) {
  const entry = remote?.entry;

  if (typeof entry !== 'string' || entry.length === 0) {
    return undefined;
  }

  return new URL(entry, request.url).toString();
}

/** @param {string} value */
function ensureTrailingSlash(value) {
  return value.endsWith('/') ? value : `${value}/`;
}

/** @param {string} publicPath */
function isAutomaticPublicPath(publicPath) {
  return publicPath === 'auto' || publicPath === 'auto/';
}

/**
 * @param {RemoteCssManifest | null | undefined} remoteManifest
 * @param {string} manifestUrl
 */
function getRemoteAssetBase(remoteManifest, manifestUrl) {
  const publicPath =
    typeof remoteManifest?.metaData?.publicPath === 'string'
      ? remoteManifest.metaData.publicPath
      : undefined;
  const fallbackBase = new URL('.', manifestUrl).toString();

  if (
    publicPath === undefined ||
    publicPath === '' ||
    isAutomaticPublicPath(publicPath)
  ) {
    return fallbackBase;
  }

  try {
    return new URL(ensureTrailingSlash(publicPath), manifestUrl).toString();
  } catch {
    return fallbackBase;
  }
}

/**
 * @param {RemoteCssManifest | null | undefined} remoteManifest
 * @param {string} exposePath
 */
function findRemoteExpose(remoteManifest, exposePath) {
  const exposes = Array.isArray(remoteManifest?.exposes)
    ? remoteManifest.exposes
    : [];
  const normalizedExpose = exposePath.replace(/^\.\//u, '');

  return exposes.find(expose => {
    if (expose === null || typeof expose !== 'object') {
      return false;
    }

    return (
      expose.path === exposePath ||
      expose.path === `./${normalizedExpose}` ||
      expose.name === normalizedExpose
    );
  });
}

/** @param {RemoteCssAssets | undefined} assets */
function collectCssAssetEntries(assets) {
  const cssAssets = assets?.css;

  return [
    ...(Array.isArray(cssAssets?.sync) ? cssAssets.sync : []),
    ...(Array.isArray(cssAssets?.async) ? cssAssets.async : []),
  ].filter(asset => typeof asset === 'string' && asset.endsWith('.css'));
}

/** @param {RemoteCssRoutes | null | undefined} routeManifest */
function collectRouteManifestCssAssets(routeManifest) {
  const routeAssets = routeManifest?.routeAssets || {};
  /** @type {Set<string>} */
  const assets = new Set();

  for (const routeAsset of Object.values(routeAssets)) {
    const cssAssets = [
      ...(Array.isArray(routeAsset?.referenceCssAssets)
        ? routeAsset.referenceCssAssets
        : []),
      ...(Array.isArray(routeAsset?.assets) ? routeAsset.assets : []),
    ];

    for (const asset of cssAssets) {
      if (typeof asset === 'string' && asset.endsWith('.css')) {
        assets.add(asset);
      }
    }
  }

  return [...assets];
}

/** @param {unknown} value */
function escapeAttribute(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** @param {string} value */
function isAbsoluteUrl(value) {
  return /^[a-z][a-z\d+.-]*:/iu.test(value);
}

/** @param {string} asset */
function toRouteCssHtmlHref(asset) {
  if (isAbsoluteUrl(asset) || asset.startsWith('/')) {
    return asset;
  }

  return `/${asset.replace(/^\/+/u, '')}`;
}

export function createRemoteJsonCache() {
  // workerd forbids awaiting I/O (a `fetch()` Promise) that was started by a
  // different request's execution context. This worker isolate outlives any
  // single request, so this map may only ever hold settled, plain JSON values
  // — never a live fetch Promise shared across requests. In-flight dedupe is
  // instead scoped per request; see `createRemoteJsonFetchScope`.
  /** @type {Map<string, RemoteCssJson | null>} */
  const remoteJsonCache = new Map();

  // Per-request scope for in-flight remote JSON fetches. A fetch Promise is
  // request-bound I/O in workerd: it must never be stored on a module-level
  // map and awaited by a later, unrelated request (that throws "Cannot
  // perform I/O on behalf of a different request"). This scope only dedupes
  // concurrent lookups for the same URL made while handling one request; it is
  // created fresh per request and discarded once that request completes.
  /** @returns {RemoteCssPending} */
  function createRemoteJsonFetchScope() {
    return new Map();
  }

  /**
   * @param {string} jsonUrl
   * @param {RemoteCssPending} pendingFetches
   * @returns {Promise<RemoteCssJson | null | undefined>}
   */
  async function fetchRemoteJson(jsonUrl, pendingFetches) {
    if (remoteJsonCache.has(jsonUrl)) {
      return remoteJsonCache.get(jsonUrl);
    }

    if (pendingFetches.has(jsonUrl)) {
      return pendingFetches.get(jsonUrl);
    }

    const pending = (async () => {
      let response;
      try {
        response = await fetch(jsonUrl);
      } catch {
        return {};
      }

      if (!response.ok) {
        return {};
      }

      const value = await response.json().catch(() => undefined);
      if (value === undefined) {
        return {};
      }

      // Only a settled, plain value is safe to share across requests.
      remoteJsonCache.set(jsonUrl, value);
      return value;
    })();

    pendingFetches.set(jsonUrl, pending);

    try {
      return await pending;
    } finally {
      pendingFetches.delete(jsonUrl);
    }
  }

  return { createRemoteJsonFetchScope, fetchRemoteJson };
}

/**
 * @param {WorkerManifest} manifest
 */
export function createWorkerRendering(manifest) {
  const { createRemoteJsonFetchScope, fetchRemoteJson } =
    createRemoteJsonCache();

  /** @returns {FragmentRemote[]} */
  function readFederationRemotes() {
    return parseEmbeddedJson(manifest.resources.federationRemotes, []);
  }

  /**
   * @param {string[]} stylesheetAssets
   * @param {FragmentIdentity} fragment
   * @param {URL} fragmentUrl
   * @param {Request} request
   */
  function resolveFragmentStylesheetHrefs(
    stylesheetAssets,
    fragment,
    fragmentUrl,
    request,
  ) {
    const remote = readFederationRemotes().find(
      candidate =>
        candidate?.alias === fragment.remote ||
        candidate?.federationContainerName === fragment.boundaryId,
    );
    const manifestUrl =
      remote !== undefined ? getRemoteManifestUrl(remote, request) : undefined;
    const publicBase =
      manifestUrl !== undefined
        ? new URL('.', manifestUrl).toString()
        : undefined;
    const hrefs = stylesheetAssets.map(href => {
      const resolved = new URL(href, fragmentUrl);

      if (
        publicBase !== undefined &&
        (!isAbsoluteUrl(href) || resolved.origin === fragmentUrl.origin)
      ) {
        return new URL(href.replace(/^\/+/u, ''), publicBase).toString();
      }

      return resolved.toString();
    });

    return [...new Set(hrefs)];
  }

  /**
   * @param {FragmentBinding} binding
   * @param {FragmentDefinition} fragment
   * @param {string} propsJson
   * @param {Request} request
   * @param {DispatchEnv} env
   * @returns {Promise<FragmentFailure | FragmentFetched>}
   */
  async function fetchDistributedSsrFragment(
    binding,
    fragment,
    propsJson,
    request,
    env,
  ) {
    const service = env?.[binding.binding];
    if (!isFetchBinding(service)) {
      emitFragmentFailure(binding, fragment, 'binding-unavailable');
      return createFragmentFailure(fragment, 'binding-unavailable');
    }

    const fragmentPath = fragment.path.replaceAll(
      '{locale}',
      encodeURIComponent(fragmentLocale(request)),
    );
    const fragmentUrl = new URL(fragmentPath, request.url);
    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.set('x-modern-js-fragment-request', '1');
    headers.set('x-modern-distributed-ssr-boundary-id', fragment.boundaryId);
    headers.set('x-modern-distributed-ssr-expose', fragment.expose);
    headers.set(
      'x-modern-distributed-ssr-props',
      encodeURIComponent(propsJson),
    );
    headers.set('x-modern-distributed-ssr-remote', fragment.remote);
    headers.set('x-modern-distributed-ssr-source-url', request.url);

    try {
      const response = await service.fetch(
        new Request(fragmentUrl, {
          headers,
          method: 'GET',
        }),
      );
      if (!response.ok) {
        const reason = `fragment-http-${response.status}`;
        emitFragmentFailure(binding, fragment, reason);
        return createFragmentFailure(fragment, reason);
      }

      const html = await response.text();
      const stylesheetAssets = readFragmentStylesheetAssets(response);
      const renderedBoundaryHtml = extractRenderedFragmentHtml(
        html,
        fragment.boundaryId,
        fragment.expose,
      );
      const provenance = readFragmentProvenance(response);
      if (
        renderedBoundaryHtml === undefined ||
        renderedBoundaryHtml === '' ||
        stylesheetAssets === undefined ||
        provenance?.boundaryId !== fragment.boundaryId ||
        provenance?.expose !== fragment.expose ||
        provenance?.remote !== fragment.remote ||
        typeof provenance?.buildMarker !== 'string' ||
        typeof provenance?.digest !== 'string' ||
        typeof provenance?.sourceRevision !== 'string' ||
        typeof provenance?.unitId !== 'string' ||
        provenance.digest !== (await sha256Hex(renderedBoundaryHtml))
      ) {
        emitFragmentFailure(binding, fragment, 'fragment-contract-mismatch');
        return createFragmentFailure(fragment, 'fragment-contract-mismatch');
      }
      const stylesheetHrefs = resolveFragmentStylesheetHrefs(
        stylesheetAssets,
        fragment,
        fragmentUrl,
        request,
      );
      const fragmentHtml = createHydratableFragmentHtml(
        stripStylesheetLinks(renderedBoundaryHtml),
      );

      return {
        boundaryId: fragment.boundaryId,
        buildMarker: provenance.buildMarker,
        digest: provenance.digest,
        expose: fragment.expose,
        html: fragmentHtml,
        provenance,
        remote: fragment.remote,
        renderedExposes: collectRenderedFederatedExposes(renderedBoundaryHtml),
        status: 'ready',
        stylesheetHrefs,
      };
    } catch {
      emitFragmentFailure(binding, fragment, 'fragment-request-failed');
      return createFragmentFailure(fragment, 'fragment-request-failed');
    }
  }

  /**
   * @param {Request} request
   * @param {DispatchEnv} env
   */
  function createDistributedSsrFragmentContext(request, env) {
    /** @type {FragmentBinding[]} */
    const bindings = Array.isArray(manifest.serviceBindings)
      ? manifest.serviceBindings
      : [];
    /** @type {FragmentConfiguration[]} */
    const configuredFragments = bindings.flatMap(binding =>
      Array.isArray(binding.fragments)
        ? binding.fragments.map(fragment => ({
            binding,
            fragment,
            stylesheetHrefs: new Set(),
          }))
        : [],
    );
    if (configuredFragments.length === 0) {
      return undefined;
    }
    /** @type {Map<string, FragmentResult | Promise<FragmentResult>>} */
    const cache = new Map();
    /** @type {Set<Promise<FragmentResult>>} */
    const pendingResolutions = new Set();
    // Components choose their own boundary id (often the remote alias), so a
    // rendered boundary is attributed to the verified fragment that contained it.
    /** @type {Map<string, Set<string>>} */
    const stylesheetHrefsByRenderedExpose = new Map();

    /**
     * @overload
     * @returns {string[]}
     */
    /**
     * @overload
     * @param {string} [boundaryId]
     * @param {string} [expose]
     * @returns {string[] | undefined}
     */
    /**
     * @param {string} [boundaryId]
     * @param {string} [expose]
     */
    function getCurrentStylesheetHrefs(boundaryId, expose) {
      const renderedHrefs = stylesheetHrefsByRenderedExpose.get(
        distributedSsrFragmentKey(String(boundaryId), String(expose)),
      );
      if (renderedHrefs !== undefined) return [...renderedHrefs];
      /** @type {Set<string>} */
      const hrefs = new Set();
      let configured = false;
      for (const { fragment, stylesheetHrefs } of configuredFragments) {
        if (
          (boundaryId !== undefined && fragment.boundaryId !== boundaryId) ||
          (expose !== undefined && fragment.expose !== expose)
        ) {
          continue;
        }
        configured = true;
        for (const href of stylesheetHrefs) hrefs.add(href);
      }
      if (boundaryId !== undefined && !configured) return undefined;
      return [...hrefs];
    }

    return {
      required: true,
      getCurrentStylesheetHrefs,
      async getStylesheetHrefs() {
        while (pendingResolutions.size > 0) {
          await Promise.all([...pendingResolutions]);
        }
        return getCurrentStylesheetHrefs();
      },
      /**
       * @param {string} remote
       * @param {string} expose
       * @param {unknown} props
       */
      resolve(remote, expose, props) {
        const configured = configuredFragments.find(
          candidate =>
            candidate.fragment.remote === remote &&
            candidate.fragment.expose === expose,
        );
        if (configured === undefined) {
          return {
            boundaryId: remote,
            expose,
            reason: 'fragment-not-configured',
            remote,
            status: 'degraded',
          };
        }

        let propsJson;
        try {
          propsJson = serializeDistributedSsrProps(props);
        } catch {
          return createFragmentFailure(
            configured.fragment,
            'fragment-props-not-serializable',
          );
        }
        const key = `${distributedSsrFragmentKey(remote, expose)}::${propsJson}`;
        if (!cache.has(key)) {
          const resolution = fetchDistributedSsrFragment(
            configured.binding,
            configured.fragment,
            propsJson,
            request,
            env,
          ).then(result => {
            if (result.status === 'ready') {
              for (const href of result.stylesheetHrefs) {
                configured.stylesheetHrefs.add(href);
              }
              for (const rendered of result.renderedExposes) {
                const renderedKey = distributedSsrFragmentKey(
                  rendered.boundaryId,
                  rendered.expose,
                );
                stylesheetHrefsByRenderedExpose.set(
                  renderedKey,
                  new Set([
                    ...(stylesheetHrefsByRenderedExpose.get(renderedKey) ?? []),
                    ...result.stylesheetHrefs,
                  ]),
                );
              }
            }
            const {
              renderedExposes: _renderedExposes,
              stylesheetHrefs: _stylesheetHrefs,
              ...publicResult
            } = result;
            cache.set(key, publicResult);
            return publicResult;
          });

          pendingResolutions.add(resolution);
          resolution.then(
            () => pendingResolutions.delete(resolution),
            () => pendingResolutions.delete(resolution),
          );
          cache.set(key, resolution);
        }

        return cache.get(key);
      },
    };
  }

  /**
   * @param {{
   *   route: RenderCssRoute,
   *   htmlTemplate: string,
   *   routeManifest: RenderCssManifest,
   *   loadableStats: unknown,
   *   env: DispatchEnv,
   *   executionContext: DispatchContext,
   *   distributedSsrFragments: ReturnType<typeof createDistributedSsrFragmentContext>,
   *   distributedSsrFragmentRequest: ReturnType<typeof readDistributedSsrFragmentRequest>
   * }} input
   */
  function createRequestHandlerOptions({
    route,
    htmlTemplate,
    routeManifest,
    loadableStats,
    env,
    executionContext,
    distributedSsrFragments,
    distributedSsrFragmentRequest,
  }) {
    /** @type {{[K in keyof ReturnType<typeof createNoopMonitors>]: (...args: unknown[]) => void}} */
    const monitors = createNoopMonitors();

    /** @type {RenderCssResource} */
    const resource = {
      route,
      routeManifest,
      loadableStats,
      htmlTemplate: withCloudflareStylesheetLinksSentinel(htmlTemplate),
      entryName: route.entryName,
    };

    return {
      resource,
      params: {},
      loaderContext: new Map(),
      config: {},
      platform: { kind: 'worker', bindings: env },
      executionContext,
      locals: {
        ...(distributedSsrFragments === undefined
          ? {}
          : {
              [DISTRIBUTED_SSR_FRAGMENTS_LOCALS_KEY]: distributedSsrFragments,
            }),
        ...(distributedSsrFragmentRequest === undefined
          ? {}
          : {
              [DISTRIBUTED_SSR_FRAGMENT_REQUEST_LOCALS_KEY]:
                distributedSsrFragmentRequest,
            }),
      },
      staticGenerate: false,
      monitors,
      /** @param {unknown} error */
      onError(error) {
        monitors.error(error);
      },
      onTiming() {},
      reporter: {
        reportTiming: () => {},
      },
    };
  }

  /**
   * @param {string} html
   * @param {Request} request
   */
  function collectLocalFragmentCssAssets(html, request) {
    if (request.headers.get('x-modern-js-fragment-request') !== '1') {
      return undefined;
    }

    const renderedExposes = collectRenderedFederatedExposes(html);
    const localManifest = manifest.moduleFederation;
    if (localManifest == null) {
      return undefined;
    }
    const containerName = localManifest?.name;
    /** @type {Set<string>} */
    const assets = new Set();

    for (const { boundaryId, expose } of renderedExposes) {
      if (
        containerName != null &&
        containerName !== '' &&
        boundaryId !== containerName
      ) {
        continue;
      }

      const localExpose = findRemoteExpose(localManifest, expose);

      for (const asset of Array.isArray(localExpose?.css)
        ? localExpose.css
        : []) {
        assets.add(asset);
      }
    }

    // This app's own route rendered the fragment, so the fragment depends on
    // that route's stylesheets too (for example a global Tailwind sheet the
    // exposed component never imports). Report the deploy-time route CSS so
    // the composing shell links it without fetching this app's manifests, as
    // the Node composition does.
    const fragmentRequest = readDistributedSsrFragmentRequest(request);
    if (
      fragmentRequest !== undefined &&
      (containerName == null ||
        containerName === '' ||
        fragmentRequest.boundaryId === containerName) &&
      findRemoteExpose(localManifest, fragmentRequest.expose) != null
    ) {
      for (const asset of Array.isArray(localManifest.routeCss)
        ? localManifest.routeCss
        : []) {
        assets.add(asset);
      }
    }

    return [...assets];
  }

  /**
   * @param {string} html
   * @param {Request} request
   */
  async function createLocalFragmentProvenance(html, request) {
    const fragmentRequest = readDistributedSsrFragmentRequest(request);
    if (fragmentRequest === undefined) {
      return undefined;
    }
    const localManifest = manifest.moduleFederation;
    const deliveryUnit = manifest.deliveryUnit;
    if (
      localManifest == null ||
      localManifest.name !== fragmentRequest.boundaryId ||
      findRemoteExpose(localManifest, fragmentRequest.expose) == null ||
      typeof deliveryUnit?.buildMarker !== 'string' ||
      typeof deliveryUnit?.sourceRevision !== 'string' ||
      typeof deliveryUnit?.unitId !== 'string'
    ) {
      return undefined;
    }
    const fragmentHtml = extractRenderedFragmentHtml(
      html,
      fragmentRequest.boundaryId,
      fragmentRequest.expose,
    );
    if (fragmentHtml === undefined || fragmentHtml === '') {
      return undefined;
    }

    return {
      boundaryId: fragmentRequest.boundaryId,
      buildMarker: deliveryUnit.buildMarker,
      digest: await sha256Hex(fragmentHtml),
      expose: fragmentRequest.expose,
      remote: fragmentRequest.remote,
      sourceRevision: deliveryUnit.sourceRevision,
      unitId: deliveryUnit.unitId,
    };
  }

  /**
   * @param {string} html
   * @param {Request} request
   * @param {{boundaryId: string, expose: string}[] | undefined} exposes
   * @param {RemoteCssPending} pendingRemoteJsonFetches
   */
  async function collectRenderedRemoteCssHrefs(
    html,
    request,
    exposes,
    pendingRemoteJsonFetches,
  ) {
    const bodyStart = html.indexOf('</head>');
    const composedFragmentHrefs = collectStylesheetHrefs(
      bodyStart >= 0 ? html.slice(bodyStart + '</head>'.length) : html,
    );

    if (composedFragmentHrefs.length > 0) {
      return [...new Set(composedFragmentHrefs)];
    }

    const renderedExposes = exposes ?? collectRenderedFederatedExposes(html);

    if (renderedExposes.length === 0) {
      return [];
    }

    /** @type {Map<string, RemoteCssRemote>} */
    const remoteByBoundary = new Map();
    /** @type {Set<string>} */
    const hrefs = new Set();

    for (const remote of readFederationRemotes()) {
      if (typeof remote?.alias === 'string') {
        remoteByBoundary.set(remote.alias, remote);
      }

      if (typeof remote?.federationContainerName === 'string') {
        remoteByBoundary.set(remote.federationContainerName, remote);
      }
    }

    await Promise.all(
      renderedExposes.map(async ({ boundaryId, expose }) => {
        const remote = remoteByBoundary.get(boundaryId);
        const manifestUrl =
          remote !== undefined
            ? getRemoteManifestUrl(remote, request)
            : undefined;

        if (manifestUrl === undefined || manifestUrl === '') {
          return;
        }

        const remoteManifest = await fetchRemoteJson(
          manifestUrl,
          pendingRemoteJsonFetches,
        );
        const remoteExpose = findRemoteExpose(remoteManifest, expose);
        const publicPath = getRemoteAssetBase(remoteManifest, manifestUrl);
        const remoteRouteManifest = await fetchRemoteJson(
          new URL('routes-manifest.json', publicPath).toString(),
          pendingRemoteJsonFetches,
        );

        for (const asset of collectCssAssetEntries(remoteExpose?.assets)) {
          hrefs.add(new URL(asset, publicPath).toString());
        }

        for (const asset of collectRouteManifestCssAssets(
          remoteRouteManifest,
        )) {
          hrefs.add(new URL(asset, publicPath).toString());
        }
      }),
    );

    return [...hrefs];
  }

  /**
   * @param {Response} response
   * @param {RenderCssRoute} route
   * @param {RenderCssManifest} routeManifest
   * @param {Request} request
   * @param {string[] | Promise<string[]>} [distributedSsrFragmentCssHrefs]
   * @param {RenderCssFragments} [distributedSsrFragments]
   */
  async function withRouteCssLinks(
    response,
    route,
    routeManifest,
    request,
    distributedSsrFragmentCssHrefs,
    distributedSsrFragments,
  ) {
    const contentType = response.headers.get('content-type') ?? '';

    if (!contentType.includes('text/html') || response.body === null) {
      return response;
    }

    // Scoped to this one request/response cycle; never stored on a module map.
    const pendingRemoteJsonFetches = createRemoteJsonFetchScope();

    if (readDistributedSsrFragmentRequest(request) === undefined) {
      const resolvedDistributedSsrFragmentCssHrefs =
        distributedSsrFragments?.getCurrentStylesheetHrefs() ??
        (await Promise.resolve(distributedSsrFragmentCssHrefs ?? []));
      const headers = new Headers(response.headers);
      const cssEntries = [
        ...collectRouteCssAssets(route, routeManifest).map(asset => {
          const href = toRouteCssHtmlHref(asset);

          return {
            href,
            preloadHref: new URL(href, request.url).toString(),
            reactResource: false,
          };
        }),
        ...resolvedDistributedSsrFragmentCssHrefs.map(href => ({
          href,
          preloadHref: new URL(href, request.url).toString(),
          reactResource: true,
        })),
      ];
      const seenCssHrefs = new Set();
      const uniqueCssEntries = cssEntries.filter(entry => {
        if (seenCssHrefs.has(entry.preloadHref)) {
          return false;
        }

        seenCssHrefs.add(entry.preloadHref);
        return true;
      });
      const requestOrigin = new URL(request.url).origin;
      for (const { preloadHref } of uniqueCssEntries) {
        const preloadUrl = new URL(preloadHref);
        const preloadReference =
          preloadUrl.origin === requestOrigin
            ? `${preloadUrl.pathname}${preloadUrl.search}`
            : preloadUrl.toString();

        headers.append('link', `<${preloadReference}>; rel=preload; as=style`);
      }
      headers.delete('content-length');

      const seenExposes = new Set();
      /** @param {StylesheetAttributes} attributes */
      const resolveRemoteCss = async attributes => {
        const boundaryId = attributes['data-modern-boundary-id'];
        const expose = attributes['data-modern-mf-expose'];
        if (boundaryId === undefined || boundaryId === '') return [];
        if (expose === undefined || expose === '') return [];
        const verifiedHrefs =
          distributedSsrFragments?.getCurrentStylesheetHrefs(
            boundaryId,
            expose,
          );
        if (verifiedHrefs !== undefined) return verifiedHrefs;
        const key = JSON.stringify([boundaryId, expose]);
        if (seenExposes.has(key)) return [];
        seenExposes.add(key);
        return collectRenderedRemoteCssHrefs(
          '',
          request,
          [{ boundaryId, expose }],
          pendingRemoteJsonFetches,
        );
      };
      return new Response(
        createStylesheetLinkStream(
          response.body,
          uniqueCssEntries,
          request.url,
          resolveRemoteCss,
        ),
        {
          headers,
          status: response.status,
          statusText: response.statusText,
        },
      );
    }

    const resolvedDistributedSsrFragmentCssHrefs = await Promise.resolve(
      distributedSsrFragments?.getStylesheetHrefs() ??
        distributedSsrFragmentCssHrefs ??
        [],
    );
    /** @type {string} */
    const html = dedupeStylesheetLinks(
      await response.text(),
      undefined,
      request.url,
    );
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    const localFragmentCssAssets = collectLocalFragmentCssAssets(html, request);
    const localFragmentProvenance = await createLocalFragmentProvenance(
      html,
      request,
    );

    if (localFragmentCssAssets !== undefined) {
      headers.set(
        DISTRIBUTED_SSR_CSS_HEADER,
        // The composing shell sees nested remotes only inside this fragment, so
        // their verified stylesheets are part of what it must link.
        JSON.stringify([
          ...new Set([
            ...localFragmentCssAssets,
            ...resolvedDistributedSsrFragmentCssHrefs,
          ]),
        ]),
      );
    }
    if (localFragmentProvenance !== undefined) {
      headers.set(
        DISTRIBUTED_SSR_PROVENANCE_HEADER,
        encodeURIComponent(JSON.stringify(localFragmentProvenance)),
      );
    }

    const cssEntries = [
      ...collectRouteCssAssets(route, routeManifest).map(asset => {
        const href = toRouteCssHtmlHref(asset);

        return {
          href,
          preloadHref: new URL(href, request.url).toString(),
          reactResource: false,
        };
      }),
      ...(resolvedDistributedSsrFragmentCssHrefs.length > 0
        ? resolvedDistributedSsrFragmentCssHrefs
        : await collectRenderedRemoteCssHrefs(
            html,
            request,
            undefined,
            pendingRemoteJsonFetches,
          )
      ).map(href => ({
        href,
        preloadHref: new URL(href, request.url).toString(),
        reactResource: true,
      })),
    ];

    const requestOrigin = new URL(request.url).origin;
    if (cssEntries.length === 0) {
      return new Response(html, {
        headers,
        status: response.status,
        statusText: response.statusText,
      });
    }

    const seenCssHrefs = new Set();
    const uniqueCssEntries = cssEntries.filter(entry => {
      if (seenCssHrefs.has(entry.preloadHref)) {
        return false;
      }

      seenCssHrefs.add(entry.preloadHref);
      return true;
    });
    for (const { preloadHref } of uniqueCssEntries) {
      const preloadUrl = new URL(preloadHref);
      const preloadReference =
        preloadUrl.origin === requestOrigin
          ? `${preloadUrl.pathname}${preloadUrl.search}`
          : preloadUrl.toString();

      headers.append('link', `<${preloadReference}>; rel=preload; as=style`);
    }

    const links = uniqueCssEntries
      .filter(
        ({ href, preloadHref }) =>
          !html.includes(href) && !html.includes(preloadHref),
      )
      .map(({ href, reactResource }) =>
        reactResource
          ? `<link href="${escapeAttribute(href)}" rel="stylesheet" type="text/css" data-precedence="default">`
          : `<link rel="stylesheet" href="${escapeAttribute(href)}">`,
      );

    if (links.length === 0 || !html.includes('</head>')) {
      return new Response(html, {
        headers,
        status: response.status,
        statusText: response.statusText,
      });
    }

    return new Response(html.replace('</head>', `${links.join('')}</head>`), {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  /**
   * @param {RenderCssRoute} route
   * @param {Request} request
   * @param {DispatchEnv} env
   * @param {DispatchContext} executionContext
   * @param {boolean} [includeHtmlTemplate]
   */
  function getRequestHandlerOptions(
    route,
    request,
    env,
    executionContext,
    includeHtmlTemplate = true,
  ) {
    const { html, loadableStats, routeManifest } = manifest.resources;
    const distributedSsrFragments = createDistributedSsrFragmentContext(
      request,
      env,
    );
    const distributedSsrFragmentRequest =
      readDistributedSsrFragmentRequest(request);

    const options = createRequestHandlerOptions({
      route,
      htmlTemplate: html[String(route.entryPath)] ?? '',
      routeManifest: parseEmbeddedJson(routeManifest, {}),
      loadableStats: parseEmbeddedJson(loadableStats, {}),
      env,
      executionContext,
      distributedSsrFragments,
      distributedSsrFragmentRequest,
    });
    if (!includeHtmlTemplate) {
      delete options.resource.htmlTemplate;
    }
    return options;
  }

  return {
    getRequestHandlerOptions,
    withRouteCssLinks,
    createDistributedSsrFragmentContext,
  };
}
