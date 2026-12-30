import { ROUTE_MANIFEST_FILE, SSG_TEMPLATE_DIRECTORY } from '@modern-js/utils';
import { merge, mergeWith } from '@modern-js/utils/lodash';
import { ROUTE_MANIFEST } from '@modern-js/utils/universal/constants';
import type { Rspack, ScriptLoading } from '@rsbuild/core';
import { createHash } from 'crypto';

const PLUGIN_NAME = 'ModernjsRoutePlugin';

export interface RouteAssets {
  [routeId: string]: {
    chunkIds?: (string | number)[] | undefined;
    assets?: string[];
    referenceCssAssets?: string[];
  };
}

type Compiler = Rspack.Compiler;
type Compilation = Rspack.Compilation;
type Chunks = Rspack.StatsChunk[];

type Options = {
  HtmlBundlerPlugin: typeof Rspack.HtmlRspackPlugin;
  staticJsDir?: string | undefined;
  enableInlineRouteManifests: boolean;
  disableFilenameHash?: boolean;
  scriptLoading?: ScriptLoading | undefined;
  nonce?: string | undefined;
  useRsc?: boolean;
};

const generateContentHash = (content: string) =>
  createHash('md5').update(content).digest('hex').slice(0, 8);

const isAutomaticPublicPath = (
  publicPath: unknown,
): publicPath is 'auto' | 'auto/' =>
  publicPath === 'auto' || publicPath === 'auto/';

const normalizeAutomaticHtmlAsset = (asset: string): string =>
  asset.startsWith('auto/') ? `/${asset.slice('auto/'.length)}` : asset;

export const normalizeRouterAssetPublicPath = (
  publicPath: string | undefined,
): string => {
  if (publicPath === undefined || publicPath === '') {
    return '';
  }

  if (isAutomaticPublicPath(publicPath)) {
    return '/';
  }

  return publicPath.endsWith('/') ? publicPath : `${publicPath}/`;
};

export class RouterPlugin {
  readonly name: string = 'RouterPlugin';

  private HtmlBundlerPlugin: typeof Rspack.HtmlRspackPlugin;

  private enableInlineRouteManifests: boolean;

  private staticJsDir: string;

  private disableFilenameHash: boolean;

  private scriptLoading: ScriptLoading;

  private nonce: string | undefined;

  private useRsc: boolean;

  constructor({
    staticJsDir = 'static/js',
    HtmlBundlerPlugin,
    enableInlineRouteManifests,
    disableFilenameHash = false,
    scriptLoading = 'defer',
    nonce,
    useRsc = false,
  }: Options) {
    this.HtmlBundlerPlugin = HtmlBundlerPlugin;
    this.enableInlineRouteManifests = enableInlineRouteManifests;
    this.staticJsDir = staticJsDir;
    this.disableFilenameHash = disableFilenameHash;
    this.scriptLoading = scriptLoading;
    this.nonce = nonce;
    this.useRsc = useRsc;
  }

  private isTargetNodeOrWebWorker(target: Compiler['options']['target']) {
    if (
      target === 'node' ||
      (Array.isArray(target) && target.includes('node'))
    ) {
      return true;
    }

    if (
      target === 'webworker' ||
      (Array.isArray(target) && target.includes('webworker'))
    ) {
      return true;
    }
    return false;
  }

  private getEntryChunks(compilation: Compilation, chunks: Chunks) {
    const entrypointsArray = Array.from(
      compilation.entrypoints.entries() as IterableIterator<[string, unknown]>,
    );
    const entryChunkIds = entrypointsArray.map(entrypoint => entrypoint[0]);
    const entryChunks = [...chunks].filter(chunk =>
      chunk.names?.some(name => entryChunkIds.includes(name)),
    );
    return entryChunks;
  }

  apply(compiler: Compiler) {
    const { target } = compiler.options;
    if (this.isTargetNodeOrWebWorker(target)) {
      return;
    }

    const { rspack } = compiler;
    const { Compilation, sources } = rspack;
    const { RawSource } = sources;

    const chunksToHtmlName = new Map();
    const ROUTE_MANIFEST_HOLDER = `route-manifest`;
    const placeholder = `<!--<?- ${ROUTE_MANIFEST_HOLDER} ?>-->`;

    compiler.hooks.thisCompilation.tap(PLUGIN_NAME, compilation => {
      const htmlPluginHooks =
        this.HtmlBundlerPlugin.getCompilationHooks(compilation);
      htmlPluginHooks.beforeAssetTagGeneration.tapAsync(
        'RouterManifestPlugin',
        (data, callback) => {
          if (isAutomaticPublicPath(compiler.options.output.publicPath)) {
            data.assets.publicPath = '/';
            data.assets.js = data.assets.js.map(normalizeAutomaticHtmlAsset);
            data.assets.css = data.assets.css.map(normalizeAutomaticHtmlAsset);
            if (
              data.assets.favicon !== undefined &&
              data.assets.favicon !== ''
            ) {
              data.assets.favicon = normalizeAutomaticHtmlAsset(
                data.assets.favicon,
              );
            }
          }

          callback(null, data);
        },
      );
      htmlPluginHooks.beforeEmit.tapAsync(
        'RouterManifestPlugin',
        (data, callback) => {
          const { outputName } = data;
          if (outputName.startsWith(`${SSG_TEMPLATE_DIRECTORY}/`)) {
            callback(null, data);
            return;
          }
          const { chunks } = data.plugin.options!;
          chunksToHtmlName.set(chunks, outputName);

          data.html = data.html.replace('</script>', `</script>${placeholder}`);
          callback(null, data);
        },
      );

      compilation.hooks.processAssets.tapPromise(
        {
          name: PLUGIN_NAME,
          stage: Compilation.PROCESS_ASSETS_STAGE_REPORT,
        },
        async () => {
          const stats = compilation.getStats().toJson({
            all: false,
            publicPath: true,
            assets: true,
            chunkGroups: true,
            chunks: true,
            ids: true,
          });
          const {
            publicPath,
            chunks = [],
            namedChunkGroups,
          } = stats as Rspack.StatsCompilation;
          const assetPublicPath = normalizeRouterAssetPublicPath(publicPath);
          const routeAssets: RouteAssets = {};

          if (namedChunkGroups === undefined) {
            return;
          }

          const prevManifestAsset = compilation.getAsset(ROUTE_MANIFEST_FILE);
          const prevManifestStr =
            prevManifestAsset !== undefined
              ? prevManifestAsset.source.source().toString()
              : JSON.stringify({ routeAssets: {} });
          const prevManifest: { routeAssets: RouteAssets } =
            JSON.parse(prevManifestStr);

          // Walk descendant chunk groups (reached via dynamic import / React.lazy)
          // to collect their CSS, so streaming SSR can inject them into the
          // shell and avoid a flash of unstyled content when the lazy chunk
          // arrives on the client.
          const namedChunkGroupInstances = new Map<string, any>();
          for (const cg of (compilation as any).chunkGroups || []) {
            if (Boolean(cg.name)) {
              namedChunkGroupInstances.set(cg.name, cg);
            }
          }
          const collectDescendantCssAssets = (name: string): string[] => {
            const root = namedChunkGroupInstances.get(name);
            if (root === undefined) return [];
            const cssFiles = new Set<string>();
            const visited = new Set<unknown>();
            const stack: any[] = [...root.childrenIterable];
            while (stack.length > 0) {
              const child = stack.pop();
              if (visited.has(child)) continue;
              visited.add(child);
              for (const chunk of child.chunks) {
                for (const file of chunk.files) {
                  if (/\.css$/.test(file)) {
                    cssFiles.add(assetPublicPath + file);
                  }
                }
              }
              for (const c of child.childrenIterable) {
                stack.push(c);
              }
            }
            return Array.from(cssFiles);
          };

          const asyncEntryNames = [];
          for (const [name, chunkGroup] of Object.entries(namedChunkGroups)) {
            if (name.startsWith('async-')) {
              asyncEntryNames.push(name);
            }

            type ChunkGroupLike = {
              assets: { name: string; [prop: string]: any }[];
              [prop: string]: any;
            };

            const assets = (chunkGroup as ChunkGroupLike).assets.map(asset => {
              const filename = asset.name;
              return assetPublicPath + filename;
            });
            const directCssAssets = assets.filter(asset =>
              /\.css$/.test(asset),
            );
            const descendantCssAssets = collectDescendantCssAssets(name).filter(
              asset => !directCssAssets.includes(asset),
            );
            const referenceCssAssets = [
              ...directCssAssets,
              ...descendantCssAssets,
            ];
            routeAssets[name] = {
              chunkIds: chunkGroup.chunks,
              assets,
              referenceCssAssets,
            };

            if (prevManifest.routeAssets[name] !== undefined) {
              mergeWith(
                routeAssets[name],
                prevManifest.routeAssets[name],
                (obj, source) => {
                  if (Array.isArray(obj)) {
                    return obj.concat(source);
                  }
                  return Object.assign(source, obj);
                },
              );
            }
          }

          // Ensure that the corresponding sync resources have been processed, so wo merge here
          if (asyncEntryNames.length > 0) {
            for (const asyncEntryName of asyncEntryNames) {
              const syncEntryName = asyncEntryName.replace('async-', '');
              const syncEntry = routeAssets[syncEntryName];
              const asyncEntry = routeAssets[asyncEntryName];
              merge(syncEntry, asyncEntry);
            }
          }

          const manifest = {
            routeAssets,
          };

          const entryChunks = this.getEntryChunks(compilation, chunks);
          for (const chunk of entryChunks) {
            // Chunks are listed in the order of their ids, not of the entries.
            const entryName = chunk.names?.find(name =>
              compilation.entrypoints.has(name),
            );
            const file = chunk.files?.find(fname => fname.includes('.js'));
            if (file === undefined) continue;
            const { names: chunkNames, id: chunkId } = chunk;
            const asset = compilation.assets[file];
            // The asset may be removed by InlineChunkHtmlPlugin; `0` is a valid
            // chunk id.
            if (
              asset === undefined ||
              chunkId === undefined ||
              chunkId === null
            ) {
              continue;
            }

            let relatedAssets: typeof routeAssets = {};
            if (entryChunks.length > 1) {
              Object.entries(routeAssets).forEach(([routeId, routeAsset]) => {
                const chunkName = routeId.replace(/_.*$/s, '');
                if (chunkNames?.includes(chunkName) === true) {
                  relatedAssets[routeId] = routeAsset;
                }
              });
            } else {
              relatedAssets = routeAssets;
            }

            const manifest = { routeAssets: relatedAssets };

            // Slim the inline manifest based on what the client actually reads:
            //   - PrefetchLink: only `chunkIds` (CSS loading rides on the
            //     webpack chunk runtime via `__webpack_require__.e`).
            //   - RSC `injectRouteCss`: needs `referenceCssAssets` for client
            //     navigation CSS injection.
            //   - `assets` has no client consumer (server reads it from the
            //     on-disk `route-manifest.json` instead).
            // So in non-RSC mode we drop `assets` and `referenceCssAssets`
            // from the inline payload to keep the HTML small. The on-disk
            // manifest below stays complete so SSR still injects lazy CSS.
            const { useRsc } = this;
            const injectedContent = `
            ;(function(){
              window.${ROUTE_MANIFEST} = ${JSON.stringify(manifest, (k, v) => {
                if (
                  (k === 'assets' || k === 'referenceCssAssets') &&
                  Array.isArray(v)
                ) {
                  if (!useRsc) return undefined;
                  return v.map(item =>
                    assetPublicPath !== ''
                      ? item.replace(assetPublicPath, '')
                      : item,
                  );
                }
                return v;
              })};
            })();
          `;

            let htmlName;
            for (const [chunks, name] of chunksToHtmlName.entries()) {
              if (
                Array.isArray(chunkNames) &&
                Array.isArray(chunks) &&
                chunkNames.every((value, index) => value === chunks[index])
              ) {
                htmlName = name;
                break;
              }
            }

            const oldHtml = compilation.assets[htmlName];
            const {
              enableInlineRouteManifests,
              disableFilenameHash,
              staticJsDir,
              scriptLoading,
              nonce,
            } = this;

            const nonceAttr = Boolean(nonce) ? `nonce="${nonce}"` : '';

            if (oldHtml !== undefined) {
              if (enableInlineRouteManifests) {
                compilation.updateAsset(
                  htmlName,
                  new RawSource(
                    oldHtml
                      .source()
                      .toString()
                      .replace(
                        placeholder,
                        `<script ${nonceAttr}>${injectedContent}</script>`,
                      ),
                  ),
                  undefined,
                );
              } else {
                const scriptPath = `${staticJsDir}/${ROUTE_MANIFEST_HOLDER}-${entryName}${
                  disableFilenameHash
                    ? '.js'
                    : `.${generateContentHash(injectedContent)}.js`
                }`;

                const scriptUrl = `${assetPublicPath}${scriptPath}`;

                const scriptLoadingAttr =
                  scriptLoading === 'defer'
                    ? scriptLoading
                    : scriptLoading === 'module'
                      ? `type="module"`
                      : '';

                const script = `<script ${scriptLoadingAttr} ${nonceAttr} src="${scriptUrl}"></script>`;

                compilation.updateAsset(
                  htmlName,
                  new RawSource(
                    oldHtml.source().toString().replace(placeholder, script),
                  ),
                  undefined,
                );
                compilation.emitAsset(
                  scriptPath,
                  new RawSource(injectedContent),
                );
              }
            }
          }

          if (prevManifestAsset !== undefined) {
            compilation.updateAsset(
              ROUTE_MANIFEST_FILE,
              new RawSource(JSON.stringify(manifest, null, 2)),
              undefined,
            );
          } else {
            compilation.emitAsset(
              ROUTE_MANIFEST_FILE,
              new RawSource(JSON.stringify(manifest, null, 2)),
            );
          }
        },
      );
    });
  }
}
