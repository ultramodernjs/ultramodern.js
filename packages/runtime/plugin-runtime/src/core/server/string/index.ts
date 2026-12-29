import { renderMatchedRouteStages } from '../../resources/server';
// @effect-diagnostics asyncFunction:off strictBooleanExpressions:off

import {
  getGlobalEnableRsc,
  getGlobalInternalRuntimeContext,
} from '@modern-js/runtime/context';
import { time } from '@modern-js/runtime-utils/time';
import { nanoid } from '@modern-js/utils';
import { SSR_HYDRATION_ID_PREFIX } from '@modern-js/utils/universal/constants';
import type React from 'react';
import ReactDomServer from 'react-dom/server';
import { prerender } from 'react-dom/static';
import { RenderLevel } from '../../constants';
import { getMonitors } from '../../context/monitors';
import {
  wrapRuntimeComponentResolver,
  wrapRuntimeContextProvider,
} from '../../react/wrapper';
import type { SSRServerContext } from '../../types';
import {
  CHUNK_CSS_PLACEHOLDER,
  CHUNK_JS_PLACEHOLDER,
  HTML_PLACEHOLDER,
  SSR_DATA_PLACEHOLDER,
} from '../constants';
import {
  createReplaceHelemt,
  getHelmetData,
  hasTitleTagBefore,
} from '../helmet';
import {
  type BuildHtmlCb,
  buildHtml,
  createSSRRenderLifecycle,
  type RenderOptions,
  type RenderString,
  replaceSSRTemplateChunk,
} from '../shared';
import { SHELL_PROGRESSIVE_CHUNK_SIZE } from '../stream/shared';
import { SSRErrors, SSRTimings } from '../tracer';
import { getSSRConfigByEntry, getStageContext, safeReplace } from '../utils';
import { LoadableCollector } from './loadable';
import { SSRDataCollector } from './ssrData';
import type { ChunkSet, Collector } from './types';

export const renderString: RenderString = async (
  request,
  serverRoot,
  options,
) => {
  const { resource, runtimeContext, config } = options;

  const { routerContext } = runtimeContext;
  const hydrate = runtimeContext.ssrContext?.hydrate !== false;

  const { htmlTemplate, entryName, loadableStats, routeManifest } = resource;

  const ssrConfig = getSSRConfigByEntry(
    entryName,
    config.ssr,
    config.ssrByEntries,
  );

  const chunkSet: ChunkSet = {
    renderLevel: RenderLevel.CLIENT_RENDER,
    ssrScripts: '',
    jsChunk: '',
    cssChunk: '',
  };

  const collectors: Collector[] = [];
  const lifecycle = createSSRRenderLifecycle(collectors);
  const { enableAsyncEntry, ...assetConfig } = config;
  const loadableCollector = new LoadableCollector({
    stats: loadableStats,
    hydrate,
    ...(config.nonce === undefined ? {} : { nonce: config.nonce }),
    routeManifest,
    template: htmlTemplate,
    entryName,
    chunkSet,
    config: {
      ...assetConfig,
      ...(enableAsyncEntry === undefined ? {} : { enableAsyncEntry }),
    },
    lifecycle,
  });
  collectors.push(loadableCollector);
  if (hydrate) {
    collectors.push(
      new SSRDataCollector({
        runtimeContext,
        request,
        ssrConfig,
        ssrContext: runtimeContext.ssrContext! as SSRServerContext,
        chunkSet,
        ...(routerContext === undefined ? {} : { routerContext }),
        ...(config.nonce === undefined ? {} : { nonce: config.nonce }),
        ...(config.useJsonScript === undefined
          ? {}
          : { useJsonScript: config.useJsonScript }),
        lifecycle,
      }),
    );
  }

  const internalRuntimeContext = getGlobalInternalRuntimeContext();
  const hooks = internalRuntimeContext.hooks;

  const extendCollectors = hooks['extendStringSSRCollectors'];
  if (extendCollectors === undefined)
    throw new Error('Missing extendStringSSRCollectors hook');
  const extraCollectors = extendCollectors.call({
    chunkSet,
    render: {
      runtimeContext,
      request,
      resource,
      config,
      platform: 'node',
      mode: 'string',
      monitors: getMonitors(),
      isRsc: getGlobalEnableRsc() === true,
    },
  });

  for (const c of extraCollectors) {
    if (c) collectors.unshift(c);
  }

  let rootElement = wrapRuntimeContextProvider(
    serverRoot,
    Object.assign(runtimeContext, { ssr: true }),
  );
  if (getGlobalEnableRsc() === true && runtimeContext.isBrowser === false) {
    rootElement = wrapRuntimeComponentResolver(rootElement, hooks);
  }

  const html = await generateHtml(
    rootElement,
    htmlTemplate,
    chunkSet,
    collectors,
    runtimeContext.ssrContext?.['htmlModifiers'] || [],
    options,
    request.signal,
    lifecycle,
    loadableCollector.stylesheetInfo,
    process.env['MODERN_RESOURCE_STAGES'] === 'true'
      ? template => {
          // After the loadable chunks, so the files they load are not
          // preloaded again.
          const stages = renderMatchedRouteStages(
            'string',
            template,
            { css: chunkSet.cssChunk, js: chunkSet.jsChunk },
            getStageContext(entryName, runtimeContext, routeManifest, config),
          );
          if (!stages) {
            return template;
          }
          chunkSet.cssChunk += stages.html;
          return stages.template;
        }
      : undefined,
  );

  return html;
};

async function generateHtml(
  App: React.ReactElement,
  htmlTemplate: string,
  chunkSet: ChunkSet,
  collectors: Collector[],
  htmlModifiers: BuildHtmlCb[],
  { onError, onTiming, staticGenerate, runtimeContext }: RenderOptions,
  signal: AbortSignal,
  lifecycle: ReturnType<typeof createSSRRenderLifecycle>,
  stylesheetInfo: LoadableCollector['stylesheetInfo'],
  afterCollect?: (template: string) => string,
): Promise<string> {
  const hydrate = runtimeContext.ssrContext?.hydrate !== false;
  let html = '';
  let helmetData;

  try {
    signal.throwIfAborted();
    try {
      const finalApp = collectors.reduce(
        (pre, creator) => creator.collect?.(pre) || pre,
        App,
      );
      lifecycle.beforeReact();
      const end = time();
      if (staticGenerate) {
        // renderToString silently substitutes a Suspense fallback, including
        // when the component throws. Prerender waits and exposes both cases.
        const failure = new AbortController();
        const fail = (error: unknown) => failure.abort(error);
        const renderSignal = AbortSignal.any([signal, failure.signal]);
        const { prelude, postponed } = await prerender(finalApp, {
          identifierPrefix: SSR_HYDRATION_ID_PREFIX,
          // Even prerender outlines large nested boundaries with a reveal script.
          ...(hydrate
            ? {}
            : { progressiveChunkSize: SHELL_PROGRESSIVE_CHUNK_SIZE }),
          signal: renderSignal,
          onError: fail,
          onBrowserBailout: fail,
        });
        if (renderSignal.aborted || postponed !== null) {
          await prelude.cancel();
          renderSignal.throwIfAborted();
          throw new Error('Static React render returned postponed content');
        }
        html = await new Response(prelude).text();
      } else {
        html = ReactDomServer.renderToString(finalApp, {
          identifierPrefix: SSR_HYDRATION_ID_PREFIX,
        });
      }
      html = lifecycle.completedBody(html, 'complete');
      chunkSet.renderLevel = RenderLevel.SERVER_RENDER;
      helmetData = getHelmetData(collectors);

      const cost = end();
      onTiming(SSRTimings.RENDER_HTML, cost);
    } catch (error) {
      if (staticGenerate) throw error;
      lifecycle.finish({ status: 'fallback', error });
      html = '';
      chunkSet.renderLevel = RenderLevel.CLIENT_RENDER;
      onError(error, SSRErrors.RENDER_HTML);
    }

    // Existing effects remain concurrent and run on the fallback path too.
    await Promise.all(collectors.map(component => component.effect()));
    if (afterCollect) htmlTemplate = afterCollect(htmlTemplate);
    signal.throwIfAborted();

    const { cssChunk } = chunkSet;
    const jsChunk = hydrate ? chunkSet.jsChunk : '';
    const ssrScripts = hydrate ? chunkSet.ssrScripts : '';

    const replaceChunks: BuildHtmlCb[] = [
      template =>
        replaceSSRTemplateChunk(
          {
            name: 'scripts',
            template,
            placeholder: CHUNK_JS_PLACEHOLDER,
            content: jsChunk,
          },
          hydrate ? lifecycle : undefined,
        ),
      template =>
        replaceSSRTemplateChunk(
          {
            name: 'styles',
            template,
            placeholder: CHUNK_CSS_PLACEHOLDER,
            content: cssChunk,
            ...stylesheetInfo,
          },
          lifecycle,
        ),
    ];
    const replaceData: BuildHtmlCb = template =>
      replaceSSRTemplateChunk(
        {
          name: 'data',
          template,
          placeholder: SSR_DATA_PLACEHOLDER,
          content: ssrScripts,
        },
        hydrate ? lifecycle : undefined,
      );
    const replaceHelmet = createReplaceHelemt(helmetData);
    const appHtmlMayHaveFirstTitle =
      html.includes('<title') &&
      !hasTitleTagBefore(htmlTemplate, htmlTemplate.indexOf(HTML_PLACEHOLDER));
    // Template observers can inspect the completed app and earlier replacements.
    // Keep that ordering for them; optimize the observer-free path only.
    const needsCompleteTemplate =
      appHtmlMayHaveFirstTitle ||
      collectors.some(
        collector => collector.transformTemplateChunk !== undefined,
      );
    const finalHtml = await buildHtml(htmlTemplate, [
      ...(needsCompleteTemplate
        ? [
            createReplaceHtml(html),
            ...replaceChunks,
            replaceData,
            replaceHelmet,
          ]
        : [
            (template: string) =>
              safeReplace(
                safeReplace(template, HTML_PLACEHOLDER, HTML_MARKER),
                SSR_DATA_PLACEHOLDER,
                SSR_DATA_MARKER,
              ),
            ...replaceChunks,
            replaceHelmet,
            (template: string) =>
              safeReplace(template, SSR_DATA_MARKER, ssrScripts),
            (template: string) => safeReplace(template, HTML_MARKER, html),
          ]),
      ...htmlModifiers,
    ]);

    signal.throwIfAborted();
    lifecycle.finish({ status: 'complete' });
    return finalHtml;
  } catch (error) {
    lifecycle.finish(
      signal.aborted
        ? { status: 'cancelled', reason: signal.reason }
        : { status: 'error', error },
    );
    throw error;
  }
}

const markerId = nanoid();
const HTML_MARKER = `<!--modern-html-${markerId}-->`;
const SSR_DATA_MARKER = `<!--modern-ssr-data-${markerId}-->`;

function createReplaceHtml(html: string): BuildHtmlCb {
  return (template: string) => safeReplace(template, HTML_PLACEHOLDER, html);
}
