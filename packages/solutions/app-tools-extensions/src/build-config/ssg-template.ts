import { posix } from 'node:path';
import type { SSGConfig, SSGMultiEntryOptions } from '@modern-js/types';
import { getSSGEntryOptions, SSG_TEMPLATE_DIRECTORY } from '@modern-js/utils';
import type {
  HtmlRspackPlugin,
  ModifyBundlerChainUtils,
  Rspack,
  RspackChain,
} from '@rsbuild/core';

const PLUGIN_NAME = 'ModernjsSSGTemplatePlugin';

const needsTemplate = (ssg: SSGConfig | undefined) =>
  // Only the prerenderer knows the final mounts and may evaluate a factory.
  typeof ssg === 'function' ||
  (ssg !== null &&
    typeof ssg === 'object' &&
    (ssg.hydrate === false ||
      ssg.routes?.some(
        route => typeof route !== 'string' && route.hydrate === false,
      ) === true));

const staticTag = ({ tagName, attributes }: HtmlRspackPlugin.HtmlTagObject) => {
  switch (tagName.toLowerCase()) {
    case 'script':
      return String(attributes['type']).toLowerCase() === 'application/ld+json';
    case 'link':
      return !String(attributes['rel'])
        .toLowerCase()
        .split(/\s+/u)
        .some(rel => ['preload', 'modulepreload', 'prefetch'].includes(rel));
    default:
      return true;
  }
};

function keepStaticTags(
  data: Pick<HtmlRspackPlugin.AlterAssetTagGroupsData, 'headTags' | 'bodyTags'>,
) {
  data.headTags = data.headTags.filter(staticTag);
  data.bodyTags = data.bodyTags.filter(staticTag);
}

// Add lazy styles after Rsbuild's inlineStyles processing (stage 0): it
// deletes inlined assets that the hydrated sibling still needs at runtime.
function appendLazyStyles(
  entrypoint: Rspack.Compilation['chunkGroups'][number],
  data: HtmlRspackPlugin.AlterAssetTagGroupsData,
  HtmlPlugin: typeof HtmlRspackPlugin,
) {
  const seen = new Set(entrypoint.getFiles());
  for (const chunk of entrypoint.getEntrypointChunk().getAllAsyncChunks()) {
    for (const file of chunk.files) {
      if (!file.endsWith('.css') || seen.has(file)) continue;
      seen.add(file);
      data.headTags.push(
        HtmlPlugin.createHtmlTagObject('link', {
          rel: 'stylesheet',
          href:
            data.publicPath + file.split('/').map(encodeURIComponent).join('/'),
        }),
      );
    }
  }
}

export function applySSGTemplates(
  chain: RspackChain,
  {
    CHAIN_ID,
    environment,
    HtmlPlugin,
  }: Pick<ModifyBundlerChainUtils, 'CHAIN_ID' | 'environment' | 'HtmlPlugin'>,
  {
    ssg,
    ssgByEntries,
  }: { ssg?: SSGConfig | SSGConfig[]; ssgByEntries?: SSGMultiEntryOptions },
) {
  const templates = new Map<string, string>();
  for (const [entryName, outputName] of Object.entries(environment.htmlPaths)) {
    if (!needsTemplate(getSSGEntryOptions(entryName, ssg, ssgByEntries)))
      continue;
    const normal = chain.plugin(`${CHAIN_ID.PLUGIN.HTML}-${entryName}`);
    // Rspack's native production minifier drops the SSR comment slots before
    // rendering. Both variants of an opted-in entry must retain those slots.
    if (environment.config.html.implementation === 'native') {
      normal.tap(([options]) => [{ ...options, minify: false }]);
    }
    const filename = posix.join(
      SSG_TEMPLATE_DIRECTORY,
      outputName.replaceAll('\\', '/'),
    );
    if (!filename.startsWith(`${SSG_TEMPLATE_DIRECTORY}/`)) {
      throw new Error(
        `SSG template path escapes its private directory: ${outputName}`,
      );
    }
    templates.set(filename, entryName);
    // Resolve at chain materialization so later HTML adapters and user chain
    // changes (including the remote's document publicPath) apply to both.
    chain
      .plugin(`ssg-template-${entryName}`)
      .use(HtmlPlugin)
      .init(() => {
        const [options]: [HtmlRspackPlugin.Options] = normal.get('args');
        return new HtmlPlugin({ ...options, filename, cache: false });
      });
  }
  if (templates.size === 0) return;

  chain.plugin(PLUGIN_NAME).use({
    apply(compiler: Rspack.Compiler) {
      compiler.hooks.compilation.tap(PLUGIN_NAME, compilation => {
        const hooks = HtmlPlugin.getCompilationHooks(compilation);
        hooks.beforeAssetTagGeneration.tap(PLUGIN_NAME, data => {
          if (templates.has(data.outputName)) data.assets.js = [];
          return data;
        });
        // Rsbuild's tag callbacks and the React metadata owner identify the
        // entry by its public HTML path, not the private storage location.
        hooks.alterAssetTagGroups.tap(
          { name: PLUGIN_NAME, stage: -2 },
          data => {
            const entry = templates.get(data.outputName);
            if (entry !== undefined)
              data.outputName = environment.htmlPaths[entry]!;
            return data;
          },
        );
        hooks.alterAssetTagGroups.tap({ name: PLUGIN_NAME, stage: 2 }, data => {
          const filename = data.plugin.options?.filename;
          if (typeof filename !== 'string') return data;
          const entry = templates.get(filename);
          if (entry === undefined) return data;
          data.outputName = filename;
          // A custom template can interpolate htmlPlugin.tags itself.
          keepStaticTags(data);
          appendLazyStyles(
            compilation.entrypoints.get(entry)!,
            data,
            HtmlPlugin,
          );
          return data;
        });
        // Native plugin taps can add tags after the template function runs.
        // This is the final structured tag hook, before HTML serialization.
        hooks.afterTemplateExecution.tap(
          { name: PLUGIN_NAME, stage: Number.MAX_SAFE_INTEGER },
          data => {
            if (templates.has(data.outputName)) keepStaticTags(data);
            return data;
          },
        );
      });
    },
  });
}
