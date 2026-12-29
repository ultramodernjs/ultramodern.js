// @effect-diagnostics asyncFunction:off processEnv:off strictBooleanExpressions:off unnecessaryArrowBlock:off
import { type Chunk, ChunkExtractor } from '@loadable/server';
import type { ReactElement } from 'react';
import type { createSSRRenderLifecycle } from '../shared';
import {
  attributesToString,
  checkIsNode,
  createStylesheetLinkChecker,
  readAssetWithCache,
} from '../utils';
import type { ChunkSet, Collector } from './types';

declare module '@loadable/server' {
  export interface ChunkExtractor {
    chunks: string[];

    getChunkAssets: (chunks: string[]) => Chunk[];
  }
}

const extname = (uri: string): string => {
  if (typeof uri !== 'string' || !uri.includes('.')) {
    return '';
  }
  return `.${uri?.split('.').pop()}` || '';
};

const generateChunks = (chunks: Chunk[], ext: string) =>
  chunks
    .filter(chunk => Boolean(chunk.url))
    .filter(chunk => extname(chunk.url).slice(1) === ext);

const assetToChunk = (asset: string): Chunk => ({
  chunk: asset,
  filename: asset.replace(/^\//, ''),
  linkType: 'preload',
  path: asset,
  scriptType: asset.endsWith('.css') ? 'style' : 'script',
  type: 'routeAsset',
  url: asset,
});

const checkIsInline = (
  chunk: Chunk,
  enableInline: boolean | RegExp | undefined,
) => {
  // only production apply the inline config
  if (process.env['NODE_ENV'] === 'production') {
    if (enableInline instanceof RegExp) {
      return enableInline.test(chunk.url);
    } else {
      return Boolean(enableInline);
    }
  } else {
    return false;
  }
};

const readAsset = async (chunk: Chunk) => {
  // working node env
  const path = await import('path');

  // only working in 'production' env
  // we need ensure the assetsDir is same as ssr bundles.
  const filepath = path.resolve(__dirname, chunk.filename);

  return readAssetWithCache(filepath);
};

export interface LoadableCollectorOptions {
  hydrate?: boolean;
  nonce?: string;
  stats?: Record<string, any>;
  routeManifest?: Record<string, any>;
  template: string;
  entryName: string;
  lifecycle?: ReturnType<typeof createSSRRenderLifecycle>;
  chunkSet: ChunkSet;
  config: LoadableCollectorConfig;
}

export interface LoadableCollectorConfig {
  scriptLoading?: 'defer' | 'blocking' | 'module' | 'async';
  inlineStyles?: boolean | RegExp;
  inlineScripts?: boolean | RegExp;
  crossorigin?: boolean | 'anonymous' | 'use-credentials';
  enableAsyncEntry?: boolean;
}

export class LoadableCollector implements Collector {
  private options: LoadableCollectorOptions;

  private extractor?: ChunkExtractor;

  readonly stylesheetInfo: {
    emittedAssets: string[];
    attributes: Record<string, unknown>;
  } = { emittedAssets: [], attributes: {} };

  constructor(options: LoadableCollectorOptions) {
    this.options = options;
  }

  private get existsAssets(): string[] | undefined {
    const { routeManifest, entryName } = this.options;
    return routeManifest?.['routeAssets']?.[entryName]?.assets;
  }

  collect(comopnent: ReactElement): ReactElement {
    const { stats, entryName } = this.options;

    if (!stats) {
      return comopnent;
    }

    this.extractor = new ChunkExtractor({
      stats,
      entrypoints: [entryName],
    });

    return this.extractor.collectChunks(comopnent);
  }

  async effect() {
    const { extractor, options } = this;
    const { entryName, config } = options;
    const asyncChunks: Chunk[] = [];
    if (extractor && config.enableAsyncEntry) {
      try {
        asyncChunks.push(...extractor.getChunkAssets([`async-${entryName}`]));
      } catch (e) {
        // TODO add log, now runtime not inject logger instance
      }
    }

    const collectedChunks = extractor
      ? extractor.getChunkAssets(extractor.chunks)
      : [];
    const groups = [
      { name: 'async-entry', assets: asyncChunks },
      { name: 'loadable', assets: collectedChunks },
    ];
    const nativeChunks = [...asyncChunks, ...collectedChunks];
    const prepare = (kind: 'script' | 'style') =>
      options.lifecycle?.transformAssets(groups, {
        kind,
        source: 'loadable',
        template: options.template,
        createAsset: assetToChunk,
      }) ?? nativeChunks;
    const scriptChunks =
      options.hydrate === false
        ? undefined
        : generateChunks([...prepare('script')], 'js');
    const styleChunks = generateChunks([...prepare('style')], 'css');

    if (extractor && scriptChunks) {
      this.emitLoadableScripts(extractor);
      await this.emitScriptAssets(scriptChunks);
    }
    await this.emitStyleAssets(styleChunks);
  }

  private emitLoadableScripts(extractor: ChunkExtractor) {
    const check = (scripts: string) =>
      (scripts || '').includes('__LOADABLE_REQUIRED_CHUNKS___ext');

    const scripts = extractor.getScriptTags();

    if (!check(scripts)) {
      return;
    }

    const { chunkSet } = this.options;

    const s = scripts
      .split('</script>')
      // The first two scripts are essential for Loadable.
      .slice(0, 2)
      .map(i => `${i}</script>`)
      .join('');

    chunkSet.jsChunk += s;
  }

  private async emitScriptAssets(chunks: Chunk[]) {
    const { template, nonce, chunkSet, config } = this.options;
    const { scriptLoading = 'defer', inlineStyles } = config;

    const scriptLoadingAtr = {
      defer: scriptLoading === 'defer' ? true : undefined,
      type: scriptLoading === 'module' ? 'module' : undefined,
      async: scriptLoading === 'async' ? true : undefined,
    };

    const attributes = attributesToString(
      this.generateAttributes({
        nonce,
        ...scriptLoadingAtr,
      }),
    );

    const jsScriptRegExp = /<script .*?src="([^"]+)".*?>/g;

    const matchs = template.matchAll(jsScriptRegExp);

    // we match all script directly, it can be more faster.
    const existedScript: string[] = [];

    for (const match of matchs) {
      if (match[1] !== undefined) existedScript.push(match[1]);
    }

    const scripts = await Promise.all(
      chunks
        .filter(chunk => {
          return (
            !existedScript.includes(chunk.url) &&
            !this.existsAssets?.includes(chunk.path)
          );
        })
        .map(async chunk => {
          const script = `<script${attributes} src="${chunk.url}"></script>`;

          // only in node read assets
          if (checkIsNode() && checkIsInline(chunk, inlineStyles)) {
            return readAsset(chunk)
              .then(content => `<script>${content}</script>`)
              .catch(_ => {
                // if read file occur error, we should return script tag to import js assets.
                return script;
              });
          } else {
            return script;
          }
        }),
    );
    // filter empty string;
    chunkSet.jsChunk += scripts.filter(script => Boolean(script)).join('');
  }

  private async emitStyleAssets(chunks: Chunk[]) {
    const { template, chunkSet, config } = this.options;

    const { inlineStyles } = config;

    const atrributes = attributesToString(this.generateAttributes());

    const hasStylesheetLink = createStylesheetLinkChecker(template);
    const emittedAssetUrls = new Set<string>();
    const emittedChunks = chunks.filter(chunk => {
      const shouldEmit =
        !hasStylesheetLink(chunk.url) &&
        (this.options.hydrate === false ||
          !this.existsAssets?.includes(chunk.path)) &&
        !emittedAssetUrls.has(chunk.url);
      if (shouldEmit) emittedAssetUrls.add(chunk.url);
      return shouldEmit;
    });

    const css = await Promise.all(
      emittedChunks.map(async chunk => {
        const link = `<link${atrributes} href="${chunk.url}" rel="stylesheet" />`;

        // only in node read asserts
        if (checkIsNode() && checkIsInline(chunk, inlineStyles)) {
          return readAsset(chunk)
            .then(content => `<style>${content}</style>`)
            .catch(_ => {
              // if read file occur error, we should return link to import css assets.
              return link;
            });
        } else {
          return link;
        }
      }),
    );

    // filter empty string;
    chunkSet.cssChunk += css.filter(css => Boolean(css)).join('');
    this.stylesheetInfo.emittedAssets = emittedChunks.map(chunk => chunk.url);
    this.stylesheetInfo.attributes = this.generateAttributes();
  }

  private generateAttributes(
    extraAtr: Record<string, any> = {},
  ): Record<string, any> {
    const { config } = this.options;
    const { crossorigin } = config;

    const attributes: Record<string, any> = {};

    if (crossorigin) {
      attributes['crossorigin'] =
        crossorigin === true ? 'anonymous' : crossorigin;
    }

    return {
      ...attributes,
      ...extraAtr,
    };
  }
}
