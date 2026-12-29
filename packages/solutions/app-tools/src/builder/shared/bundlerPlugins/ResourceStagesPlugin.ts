import {
  NESTED_ROUTE_SPEC_FILE,
  ROUTE_MANIFEST_FILE,
  SSG_TEMPLATE_DIRECTORY,
} from '@modern-js/utils';
import {
  RESOURCE_STAGES,
  type ResourcePreloadPlan,
  selectMatchedResourcePreloads,
} from '@modern-js/utils/universal';
import type { Rspack } from '@rsbuild/core';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { gzipSync } from 'zlib';
import {
  ELEMENT_STAGES,
  type NormalizedResourceStages,
  normalizeResourceStages,
  type ResourceStagesUserConfig,
} from '../resourceStages/config';
import { getElementDeclarationKey } from '../resourceStages/elementKey';
import { parseStageDeclarations } from '../resourceStages/parse';
import {
  type ChunkId,
  type ChunkInfo,
  checkBudgets,
  type DeclarationInfo,
  type EntryInfo,
  formatBytes,
  type Plan,
  type PreloadItem,
  planResourceStages,
  type RouteInfo,
  type Snapshot,
  type TargetPlan,
} from '../resourceStages/plan';

const PLUGIN_NAME = 'ModernjsResourceStagesPlugin';
const PLACEHOLDER = '<!--modern-resource-stages-->';
export const RESOURCE_STAGES_REPORT_FILE = 'resource-stages.json';

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

type Compiler = Rspack.Compiler;
type Compilation = Rspack.Compilation;
type ChunkGroup = Compilation['chunkGroups'][number];
type Module = Compilation['modules'] extends ReadonlySet<infer M> ? M : never;

export interface ResourceStagesPluginOptions {
  HtmlBundlerPlugin: typeof Rspack.HtmlRspackPlugin;
  /** `performance.resourceStages`; `true` is passed as `{}`. */
  config: ResourceStagesUserConfig;
  appDirectory: string;
  /**
   * Generated code directory. A named chunk group is a route only when it is
   * imported from the generated routes file there; the route manifest also
   * lists other named chunk groups.
   */
  internalDirectory?: string;
  /** Where `modern-resource-stages.d.ts` is written for custom stages. */
  srcDirectory?: string;
  /** The server renders the entry and adds the route lists per request. */
  isServerRendered: (entryName: string) => boolean;
  /** The server renders the entry with streaming SSR. */
  isStreaming?: (entryName: string) => boolean;
  /**
   * Identifies this application's bundle at runtime, so a page running
   * several applications (micro-frontends) uses the stage lists only with the
   * bundle they were built for.
   */
  bundleId?: string;
  /** Output directory; the route tree (`nestedRoutes.json`) is written there. */
  distDirectory?: string;
  staticJsDir?: string | undefined;
  disableFilenameHash?: boolean;
  nonce?: string | undefined;
  crossOriginLoading?: false | 'anonymous' | 'use-credentials' | undefined;
}

/** A route of `nestedRoutes.json`, the route tree the server matches. */
interface NestedRoute {
  id?: string;
  children?: NestedRoute[];
}

const normalizePublicPath = (publicPath?: string) => {
  if (publicPath == null || publicPath === '' || publicPath === 'auto') {
    return '';
  }
  return publicPath.endsWith('/') ? publicPath : `${publicPath}/`;
};

const contentHash = (content: string) =>
  createHash('md5').update(content).digest('hex').slice(0, 8);

const serialize = (value: unknown) =>
  JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

const payloadScript = (payload: unknown) =>
  `(self.${RESOURCE_STAGES}=self.${RESOURCE_STAGES}||[]).push(${serialize(payload)})`;

const getResourcePath = (module: Module | null | undefined) => {
  if (module == null) {
    return undefined;
  }
  const resource =
    (module as { resource?: string }).resource ??
    (
      module as { nameForCondition?: () => string | undefined }
    ).nameForCondition?.();
  return resource?.replace(/\?.*$/, '');
};

/**
 * Entries of an HTML file. Rsbuild marks the HTML plugin of each entry with the
 * entry name; `chunks` is the fallback, and can be customized by the user.
 */
const getHtmlEntries = (options: unknown): string[] => {
  if (options == null || typeof options !== 'object') {
    return [];
  }
  const symbol = Object.getOwnPropertySymbols(options).find(
    item => item.description === 'entryName',
  );
  const entryName =
    symbol != null ? (options as Record<symbol, unknown>)[symbol] : undefined;
  if (typeof entryName === 'string') {
    return [entryName];
  }
  const { chunks } = options as { chunks?: unknown };
  return Array.isArray(chunks) ? (chunks as string[]) : [];
};

const escapeAttribute = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/**
 * A preload is only reused when its `crossorigin` and `integrity` match the
 * ones the bundler runtime puts on the chunk. Without Subresource Integrity
 * the runtime sets `use-credentials` always and `anonymous` only for files
 * from another origin; with it, `crossorigin` is always set (`anonymous`
 * unless configured otherwise) together with `integrity`.
 */
export const renderPreloadTag = (
  item: PreloadItem,
  crossOriginLoading?: false | 'anonymous' | 'use-credentials',
  nonce?: string,
) => {
  let crossorigin: string | undefined;
  if (item.i != null && item.i !== '') {
    crossorigin = crossOriginLoading || 'anonymous';
  } else if (
    crossOriginLoading != null &&
    crossOriginLoading !== false &&
    (crossOriginLoading === 'use-credentials' ||
      /^([a-z][a-z\d+\-.]*:)?\/\//i.test(item.h))
  ) {
    crossorigin = crossOriginLoading;
  }
  return `<link rel="preload" as="${item.a}" href="${escapeAttribute(item.h)}"${
    Boolean(crossorigin) ? ` crossorigin="${crossorigin}"` : ''
  }${item.i != null && item.i !== '' ? ` integrity="${escapeAttribute(item.i)}"` : ''}${
    nonce != null && nonce !== '' ? ` nonce="${escapeAttribute(nonce)}"` : ''
  }${Boolean(item.l) ? ' fetchpriority="low"' : ''}>`;
};

/**
 * Build half of `performance.resourceStages`: finds the `stagedImport`
 * declarations, maps them to chunks with the chunk graph, writes the entry
 * level preloads and stage lists into the HTML, the route level ones into the
 * route manifest for the server, checks the budgets and outputs
 * `resource-stages.json` for analysis.
 */
export class ResourceStagesPlugin {
  readonly name = 'ResourceStagesPlugin';

  private options: ResourceStagesPluginOptions;

  private stages: NormalizedResourceStages;

  /** Parsed declarations by file, reused while the file is unchanged. */
  private parseCache = new Map<
    string,
    { mtime: number; result: ReturnType<typeof parseStageDeclarations> }
  >();

  /** Compressed size by file and content hash. */
  private sizeCache = new Map<string, number>();

  constructor(options: ResourceStagesPluginOptions) {
    this.options = options;
    this.stages = normalizeResourceStages(options.config);
    this.writeStageTypes();
  }

  /**
   * Type declaration of the custom stages, rewritten only when it changes and
   * removed when the config no longer has custom stages.
   */
  private writeStageTypes() {
    const { srcDirectory } = this.options;
    if (srcDirectory == null || srcDirectory === '') {
      return;
    }
    const custom = this.stages.order.filter(
      stage => !['visible', 'interactive', 'idle'].includes(stage),
    );
    const file = path.join(srcDirectory, 'modern-resource-stages.d.ts');
    const header =
      '// Generated from performance.resourceStages.stages, do not edit.';
    try {
      const existing = fs.existsSync(file)
        ? fs.readFileSync(file, 'utf-8')
        : undefined;
      if (custom.length === 0) {
        if (Boolean(existing?.startsWith(header))) {
          fs.unlinkSync(file);
        }
        return;
      }
      const content = `${header}
declare global {
  interface ModernResourceStages {
${custom
  .map(
    stage =>
      // Unquoted when possible, as formatters write it, so a committed file
      // is not rewritten by every build.
      `    ${/^[A-Za-z_$][\w$]*$/.test(stage) ? stage : JSON.stringify(stage)}: true;`,
  )
  .join('\n')}
  }
}

export {};
`;
      if (existing !== content) {
        fs.writeFileSync(file, content);
      }
    } catch {
      // Types are a convenience; a read-only source tree must not fail the build.
    }
  }

  apply(compiler: Compiler) {
    const { target } = compiler.options;
    const targets = Array.isArray(target) ? target : [target];
    if (targets.some(t => typeof t === 'string' && /node|webworker/.test(t))) {
      return;
    }
    const { Compilation, sources, WebpackError } = compiler.rspack;

    compiler.hooks.thisCompilation.tap(PLUGIN_NAME, compilation => {
      /** HTML file -> its entry chunks. */
      const htmlNames = new Map<string, string[]>();
      this.options.HtmlBundlerPlugin.getCompilationHooks(
        compilation,
      ).beforeEmit.tapAsync(PLUGIN_NAME, (data, callback) => {
        if (
          !data.outputName.startsWith(`${SSG_TEMPLATE_DIRECTORY}/`) &&
          data.html.includes('</head>')
        ) {
          htmlNames.set(data.outputName, getHtmlEntries(data.plugin.options));
          data.html = data.html.replace('</head>', `${PLACEHOLDER}</head>`);
        }
        callback(null, data);
      });

      compilation.hooks.processAssets.tapPromise(
        {
          name: PLUGIN_NAME,
          // After RouterPlugin writes the route manifest.
          stage: Compilation.PROCESS_ASSETS_STAGE_REPORT + 1,
        },
        async () => {
          const report = (message: string) => {
            compilation.warnings.push(
              new WebpackError(`[resource stages] ${message}`),
            );
          };
          const htmlParts = new Map<string, string>();
          try {
            const result = this.run(compilation, report);
            for (const [entry, html] of result.html) {
              htmlParts.set(entry, html);
            }
            this.emitFiles(compilation, result, sources.RawSource);
          } finally {
            // Always remove the placeholder.
            for (const [htmlName, entries] of htmlNames) {
              const asset = compilation.getAsset(htmlName);
              if (asset == null) {
                continue;
              }
              const html = asset.source.source().toString();
              if (!html.includes(PLACEHOLDER)) {
                continue;
              }
              compilation.updateAsset(
                htmlName,
                new sources.RawSource(
                  // A function, so `$` in the parts is not a replacement pattern.
                  html.replace(PLACEHOLDER, () =>
                    entries.map(entry => htmlParts.get(entry) ?? '').join(''),
                  ),
                ),
              );
            }
          }
        },
      );
    });
  }

  private run(compilation: Compilation, report: (message: string) => void) {
    const { publicPath } = compilation
      .getStats()
      .toJson({ all: false, publicPath: true });
    const prefix = normalizePublicPath(publicPath);
    // With `assetPrefix: 'auto'` the bundler works out the public path in the
    // browser; the HTML cannot carry preload URLs, so `critical` chunks are
    // prefetched at the first stage instead.
    const noPreload = publicPath === 'auto';
    if (noPreload) {
      report(
        'output.assetPrefix is "auto", so "critical" chunks are prefetched after first paint instead of preloaded from the HTML.',
      );
    }
    const routeManifest = this.readRouteManifest(compilation);
    const snapshot = this.collect(compilation, prefix, routeManifest, report);
    const routes = this.options.config.streamingRoutePreload;
    const routeRule =
      routes === true || (typeof routes === 'object' && routes !== null);
    const plan = planResourceStages(snapshot, this.stages, {
      routeRule,
      noPreload,
    });
    for (const warning of plan.warnings) {
      report(warning);
    }

    const duplicates = this.findDuplicateModules(compilation, snapshot, plan);
    for (const target of plan.targets) {
      const entry = snapshot.entries.get(target.entry);
      const initialChunks = [...(entry?.initial ?? [])].map(id =>
        snapshot.chunks.get(id),
      );
      const entryBytes = initialChunks.reduce<number>(
        (sum, chunk) => sum + (chunk?.size ?? 0),
        0,
      );
      const entryRequests = initialChunks.reduce<number>(
        (sum, chunk) =>
          sum + (chunk != null ? chunk.js.length + chunk.css.length : 0),
        0,
      );
      for (const warning of checkBudgets(
        target,
        this.stages,
        entryBytes,
        entryRequests,
      )) {
        report(warning);
      }
      for (const [stage, count] of duplicates.get(target) ?? []) {
        report(
          `${target.kind} "${target.name}": ${count} modules of stage "${stage}" are also bundled into chunks of another stage.`,
        );
      }
    }

    const result = this.render(
      compilation,
      snapshot,
      plan,
      routeManifest,
      routeRule,
      report,
      duplicates,
    );
    this.checkPageBudgets(result.manifest, snapshot, report);
    return result;
  }

  /**
   * The server puts the entry, every matched layout and the page into one
   * critical budget. Each target fits on its own but a page can still exceed
   * it, which moves its `critical` chunks to `visible` without a warning. Run
   * the same selection as the server for each page of the route tree.
   */
  private checkPageBudgets(
    manifest: ResourcePreloadPlan,
    snapshot: Snapshot,
    report: (message: string) => void,
  ) {
    const { distDirectory } = this.options;
    if (
      distDirectory == null ||
      distDirectory === '' ||
      manifest.budget == null
    ) {
      return;
    }
    let tree: Record<string, NestedRoute[]>;
    try {
      tree = JSON.parse(
        fs.readFileSync(
          path.join(distDirectory, NESTED_ROUTE_SPEC_FILE),
          'utf-8',
        ),
      );
    } catch {
      return;
    }
    for (const [entryName, routes] of Object.entries(tree ?? {})) {
      const entry = snapshot.entries.get(entryName);
      if (entry?.serverRendered !== true || !Array.isArray(routes)) {
        continue;
      }
      // The entry files are loaded by the HTML before any route preload.
      const loaded = new Set<string>();
      for (const id of entry.initial) {
        const chunk = snapshot.chunks.get(id);
        for (const file of [...(chunk?.js ?? []), ...(chunk?.css ?? [])]) {
          loaded.add(file);
        }
      }
      const visit = (route: NestedRoute, chain: string[]) => {
        const ids =
          route.id != null && route.id !== '' ? [...chain, route.id] : chain;
        const children = route.children ?? [];
        if (children.length > 0) {
          for (const child of children) {
            visit(child, ids);
          }
          return;
        }
        // Only a page combines more than one target.
        if (ids.length < 2) {
          return;
        }
        // Streaming SSR outputs the CSS of the matched routes and their async
        // chunks as stylesheets, which the server leaves out of the budget.
        const pageLoaded = new Set(loaded);
        const pageStyles = new Set<string>();
        if (Boolean(entry.streaming)) {
          for (const id of ids) {
            const route = manifest.routes[id];
            for (const group of [
              ...(route?.declared ?? []),
              ...(route?.own ?? []),
              ...(route?.shared ?? []),
            ]) {
              for (const file of group.files) {
                if (file.a === 'style') {
                  pageLoaded.add(file.h);
                  pageStyles.add(file.h);
                }
              }
            }
          }
        }
        const { overflow } = selectMatchedResourcePreloads(
          manifest,
          entryName,
          ids,
          Boolean(entry.streaming) ? 'stream' : 'string',
          pageLoaded,
          pageStyles,
        );
        const declared = new Set(
          ids.flatMap(id =>
            (manifest.routes[id]?.declared ?? []).map(group => group.id),
          ),
        );
        const moved = overflow.filter(group => declared.has(group.id));
        if (moved.length > 0) {
          const budget = manifest.budget!;
          report(
            `page "${ids[ids.length - 1]}": the entry, its layouts and the page together exceed the critical budget (${formatBytes(budget.size)}, ${budget.requests} requests); ${moved.length} chunks declared "critical" are prefetched at "visible" instead (${ids.join(' > ')}).`,
          );
        }
      };
      for (const route of routes) {
        visit(route, []);
      }
    }
  }

  private readRouteManifest(compilation: Compilation) {
    const asset = compilation.getAsset(ROUTE_MANIFEST_FILE);
    if (asset == null) {
      return undefined;
    }
    try {
      return JSON.parse(asset.source.source().toString()) as {
        routeAssets?: Record<string, unknown>;
        [key: string]: unknown;
      };
    } catch {
      return undefined;
    }
  }

  private collect(
    compilation: Compilation,
    prefix: string,
    routeManifest: ReturnType<ResourceStagesPlugin['readRouteManifest']>,
    report: (message: string) => void,
  ): Snapshot {
    const { chunkGraph } = compilation;
    const getSize = (file: string) => {
      const asset = compilation.getAsset(file);
      if (asset == null) {
        return 0;
      }
      // Kept across rebuilds: in development most files do not change.
      const { contenthash } = asset.info;
      const hash = Array.isArray(contenthash)
        ? contenthash.join(' ')
        : contenthash;
      const key = hash != null && hash !== '' ? `${file}\0${hash}` : undefined;
      let size = key != null ? this.sizeCache.get(key) : undefined;
      if (size === undefined) {
        size = gzipSync(asset.source.buffer()).length;
        if (key != null) {
          this.sizeCache.set(key, size);
        }
      }
      return size;
    };

    // The Subresource Integrity plugin (`security.sri`) records the hashes it
    // puts on the chunk `<script>` in the asset info, next to the content hash.
    const getIntegrity = (file: string) => {
      const contenthash = compilation.getAsset(file)?.info.contenthash;
      const hashes = (
        Array.isArray(contenthash) ? contenthash : [contenthash]
      ).filter(
        (hash): hash is string =>
          typeof hash === 'string' && /^sha\d+-/.test(hash),
      );
      return hashes.length > 0 ? hashes.join(' ') : undefined;
    };

    const chunks = new Map<ChunkId, ChunkInfo>();
    for (const chunk of compilation.chunks) {
      const id = chunk.id;
      if (id === undefined || id === null) {
        continue;
      }
      const files = [...chunk.files].filter(
        file => !file.endsWith('.map') && !file.includes('.hot-update.'),
      );
      const js = files.filter(file => /\.[cm]?js$/.test(file));
      const css = files.filter(file => file.endsWith('.css'));
      chunks.set(id, {
        id,
        js: js.map(file => prefix + file),
        css: css.map(file => prefix + file),
        cssFiles: css,
        get size() {
          return [...js, ...css].reduce((sum, file) => sum + getSize(file), 0);
        },
        get fileSizes() {
          return Object.fromEntries(
            [...js, ...css].map(file => [prefix + file, getSize(file)]),
          );
        },
        get integrity() {
          const integrity: Record<string, string> = {};
          for (const file of [...js, ...css]) {
            const value = getIntegrity(file);
            if (value != null && value !== '') {
              integrity[prefix + file] = value;
            }
          }
          return integrity;
        },
      });
    }
    // Compare chunks by id: the binding returns a new wrapper object per call.
    const idsOf = (group: ChunkGroup) =>
      group.chunks
        .map(chunk => chunk.id ?? undefined)
        .filter((id): id is ChunkId => id !== undefined);

    // Groups are keyed by their chunk ids for the same reason.
    const groupKey = (group: ChunkGroup) =>
      `${group.name ?? ''}|${idsOf(group).join(',')}`;
    // Reachable chunks and async depth from each entry.
    const depthOf = new Map<string, number>();
    const reachableFrom = (
      root: ChunkGroup,
      depth?: number,
      visited = new Set<string>(),
    ) => {
      const reachable = new Set<ChunkId>();
      // Breadth first, so a group is first reached by its shortest path.
      const queue: [ChunkGroup, number][] = [[root, 0]];
      while (queue.length > 0) {
        const [group, level] = queue.shift()!;
        const key = groupKey(group);
        if (visited.has(key)) {
          continue;
        }
        visited.add(key);
        if (depth !== undefined) {
          const known = depthOf.get(key);
          if (known === undefined || level < known) {
            depthOf.set(key, level);
          }
        }
        for (const id of idsOf(group)) {
          reachable.add(id);
        }
        for (const child of group.childrenIterable) {
          queue.push([child, level + 1]);
        }
      }
      return reachable;
    };

    const entries = new Map<string, EntryInfo>();
    /** Entry -> chunk groups reachable from it. */
    const groupsOfEntry = new Map<string, Set<string>>();
    for (const [name, entrypoint] of compilation.entrypoints) {
      const groups = new Set<string>();
      groupsOfEntry.set(name, groups);
      // With `source.enableAsyncEntry` the entry module is in the
      // `async-${name}` chunk group, which the server also loads up front.
      const asyncEntry = compilation.namedChunkGroups.get(`async-${name}`) as
        | ChunkGroup
        | undefined;
      entries.set(name, {
        initial: new Set([
          ...idsOf(entrypoint as unknown as ChunkGroup),
          ...(asyncEntry != null ? idsOf(asyncEntry) : []),
        ]),
        reachable: reachableFrom(
          entrypoint as unknown as ChunkGroup,
          0,
          groups,
        ),
        serverRendered: this.options.isServerRendered(name),
        streaming: Boolean(this.options.isStreaming?.(name)),
      });
    }

    const routes = new Map<string, RouteInfo>();
    for (const name of Object.keys(routeManifest?.routeAssets ?? {})) {
      if (entries.has(name) || name.startsWith('async-')) {
        continue;
      }
      const group = compilation.namedChunkGroups.get(name) as
        | ChunkGroup
        | undefined;
      if (group == null || !this.isRouteGroup(group)) {
        continue;
      }
      const chunkIds = idsOf(group);
      // The entry that imports the route. Entries can share chunks, so the
      // chunk group decides, not its chunks.
      const key = groupKey(group);
      const entry = [...groupsOfEntry].find(([, groups]) =>
        groups.has(key),
      )?.[0];
      if (entry == null || entry === '') {
        continue;
      }
      routes.set(name, {
        entry,
        chunks: chunkIds,
        own: new Set(
          group.chunks
            .filter(chunk => chunk.name === name)
            .map(chunk => chunk.id ?? undefined)
            .filter((id): id is ChunkId => id !== undefined),
        ),
        reachable: reachableFrom(group),
      });
    }

    // `import()` sites: declaring file + request -> async chunk groups.
    const groupsByOrigin = new Map<string, ChunkGroup[]>();
    for (const group of compilation.chunkGroups) {
      if (group.isInitial()) {
        continue;
      }
      for (const origin of group.origins) {
        const resource = getResourcePath(origin.module);
        if (resource == null || resource === '' || !Boolean(origin.request)) {
          continue;
        }
        const key = `${resource}\0${origin.request}`;
        groupsByOrigin.set(key, [...(groupsByOrigin.get(key) ?? []), group]);
      }
    }

    // Production builds concatenate modules: the chunk graph then has the
    // concatenated module, not the inner module that declares.
    const concatenatedOf = new Map<string, Module>();
    for (const module of compilation.modules) {
      const inner = (module as { modules?: Module[] }).modules;
      if (!Array.isArray(inner)) {
        continue;
      }
      for (const item of inner) {
        const resource = getResourcePath(item);
        if (resource != null && resource !== '') {
          concatenatedOf.set(resource, module);
        }
      }
    }
    const chunksOfModule = (module: Module, resource: string) => {
      let chunks = chunkGraph.getModuleChunks(module);
      const concatenated = concatenatedOf.get(resource);
      if (chunks.length === 0 && concatenated != null) {
        chunks = chunkGraph.getModuleChunks(concatenated);
      }
      return chunks
        .map(chunk => chunk.id ?? undefined)
        .filter((id): id is ChunkId => id !== undefined);
    };

    const declarations: DeclarationInfo[] = [];
    const scanned = new Set<string>();
    for (const module of compilation.modules) {
      const resource = getResourcePath(module);
      if (
        resource == null ||
        resource === '' ||
        scanned.has(resource) ||
        !SOURCE_FILE.test(resource) ||
        !this.shouldScan(resource)
      ) {
        continue;
      }
      scanned.add(resource);
      const result = this.parse(resource);
      for (const warning of result.warnings) {
        report(warning);
      }
      if (result.declarations.length === 0) {
        continue;
      }
      const declaringChunks = chunksOfModule(module, resource);
      const file = path.relative(this.options.appDirectory, resource);
      for (const declaration of result.declarations) {
        const groups =
          groupsByOrigin.get(`${resource}\0${declaration.request}`) ?? [];
        const chunkIds = [...new Set(groups.flatMap(idsOf))];
        declarations.push({
          ...declaration,
          file,
          chunks: chunkIds,
          depth: Math.max(
            0,
            ...groups.map(group => depthOf.get(groupKey(group)) ?? 0),
          ),
          declaringChunks,
        });
      }
    }

    return { chunks, entries, routes, declarations };
  }

  private isRouteGroup(group: ChunkGroup) {
    const { internalDirectory } = this.options;
    if (internalDirectory == null || internalDirectory === '') {
      return true;
    }
    return group.origins.some(origin =>
      getResourcePath(origin.module)?.startsWith(internalDirectory),
    );
  }

  private shouldScan(resource: string) {
    if (!/[\\/]node_modules[\\/]/.test(resource)) {
      return true;
    }
    return (this.options.config.include ?? []).some(pattern =>
      typeof pattern === 'string'
        ? resource.includes(pattern)
        : pattern.test(resource),
    );
  }

  private parse(resource: string) {
    let mtime = 0;
    try {
      mtime = fs.statSync(resource).mtimeMs;
    } catch {
      return { declarations: [], warnings: [] };
    }
    const cached = this.parseCache.get(resource);
    if (cached != null && cached.mtime === mtime) {
      return cached.result;
    }
    const source = fs.readFileSync(resource, 'utf-8');
    const result = parseStageDeclarations(
      source,
      path.relative(this.options.appDirectory, resource),
      this.stages.known,
    );
    this.parseCache.set(resource, { mtime, result });
    return result;
  }

  /** Modules bundled into chunks of more than one stage of the same target. */
  private findDuplicateModules(
    compilation: Compilation,
    snapshot: Snapshot,
    plan: Plan,
  ) {
    const result = new Map<TargetPlan, Map<string, number>>();
    const chunkById = new Map<
      ChunkId,
      Compilation['chunks'] extends ReadonlySet<infer C> ? C : never
    >();
    for (const chunk of compilation.chunks) {
      if (chunk.id !== undefined && chunk.id !== null) {
        chunkById.set(chunk.id, chunk);
      }
    }
    const modulesOf = new Map<ChunkId, Set<string>>();
    const getModules = (id: ChunkId) => {
      let modules = modulesOf.get(id);
      if (modules == null) {
        const chunk = chunkById.get(id);
        modules = new Set(
          chunk != null
            ? compilation.chunkGraph
                .getChunkModules(chunk)
                .map(module => getResourcePath(module) ?? '')
                .filter(Boolean)
            : [],
        );
        modulesOf.set(id, modules);
      }
      return modules;
    };
    for (const target of plan.targets) {
      const stagesOfModule = new Map<string, Set<string>>();
      const chunkStages: [ChunkId, string][] = [
        ...Object.entries(target.lists).flatMap(([stage, ids]) =>
          ids.map(id => [id, stage] as [ChunkId, string]),
        ),
        ...Object.entries(target.routeLists).flatMap(([stage, ids]) =>
          ids.map(id => [id, stage] as [ChunkId, string]),
        ),
      ];
      const criticalUrls = new Set(target.critical.map(item => item.h));
      for (const chunk of snapshot.chunks.values()) {
        if ([...chunk.js, ...chunk.css].some(file => criticalUrls.has(file))) {
          chunkStages.push([chunk.id, 'critical']);
        }
      }
      for (const [id, stage] of chunkStages) {
        for (const module of getModules(id)) {
          const stages = stagesOfModule.get(module) ?? new Set();
          stages.add(stage);
          stagesOfModule.set(module, stages);
        }
      }
      const counts = new Map<string, number>();
      for (const stages of stagesOfModule.values()) {
        if (stages.size > 1) {
          for (const stage of stages) {
            counts.set(stage, (counts.get(stage) ?? 0) + 1);
          }
        }
      }
      if (counts.size > 0) {
        result.set(target, counts);
      }
    }
    return result;
  }

  private render(
    compilation: Compilation,
    snapshot: Snapshot,
    plan: Plan,
    routeManifest: ReturnType<ResourceStagesPlugin['readRouteManifest']>,
    routeRule: boolean,
    report: (message: string) => void,
    duplicates: Map<TargetPlan, Map<string, number>>,
  ) {
    const { stages, options } = this;
    // Read from the compilation: `tools.rspack` and the Subresource Integrity
    // plugin can change it after the bundler chain is built.
    const finalCrossOrigin = compilation.outputOptions.crossOriginLoading;
    const crossOriginLoading =
      finalCrossOrigin === 'anonymous' || finalCrossOrigin === 'use-credentials'
        ? finalCrossOrigin
        : Boolean(options.crossOriginLoading)
          ? options.crossOriginLoading
          : undefined;
    // With Subresource Integrity the bundler runtime sets `crossorigin` on
    // every chunk, same origin or not; prefetches must do the same to be reused.
    const integrity = [...snapshot.chunks.values()].some(
      chunk => chunk.integrity && Object.keys(chunk.integrity).length,
    );
    const runtimeConfig = {
      o: stages.order,
      ...(Boolean(options.bundleId) ? { b: options.bundleId } : {}),
      ...(stages.manual.length > 0 ? { m: stages.manual } : {}),
      ...(Object.keys(stages.timeouts).length > 0
        ? { t: stages.timeouts }
        : {}),
      ...(Boolean(crossOriginLoading) ? { x: crossOriginLoading } : {}),
      ...(integrity ? { z: 1 } : {}),
    };

    const files = new Map<string, string>();
    const staticJsDir = options.staticJsDir ?? 'static/js';
    const externalize = (
      name: string,
      payload: object,
      stageLists: TargetPlan['lists'][],
    ): [url: string, stage: string | undefined] => {
      const content = payloadScript(payload);
      // Route ids can differ only in characters a file name cannot have.
      const safeName = name.replace(/[^\w.-]/g, '_');
      const file = `${staticJsDir}/resource-stages/${safeName}${
        safeName === name ? '' : `-${contentHash(name)}`
      }${Boolean(options.disableFilenameHash) ? '' : `.${contentHash(content)}`}.js`;
      files.set(file, content);
      const { publicPath } = compilation
        .getStats()
        .toJson({ all: false, publicPath: true });
      const firstStage = stages.order.find(stage =>
        stageLists.some(lists => lists[stage]?.length),
      );
      return [
        normalizePublicPath(publicPath) + file,
        firstStage ?? stages.order[0],
      ];
    };
    const fits = (payload: object) =>
      gzipSync(serialize(payload)).length <= stages.inlineLimit;
    const lists = (target: TargetPlan, withRouteRule: boolean) => {
      const merged: Record<string, ChunkId[]> = {};
      for (const [stage, ids] of Object.entries(target.lists)) {
        merged[stage] = [...ids];
      }
      if (withRouteRule) {
        for (const [stage, ids] of Object.entries(target.routeLists)) {
          merged[stage] = [...(merged[stage] ?? []), ...ids];
        }
      }
      return merged;
    };
    const cssOf = (target: TargetPlan, merged: Record<string, ChunkId[]>) => {
      const css: Record<string, string[]> = {};
      for (const id of Object.values(merged).flat()) {
        const files = target.css[String(id)];
        if (files != null) {
          css[String(id)] = files;
        }
      }
      return css;
    };

    // Route level part for the server, in the route manifest.
    const manifestRoutes: Record<string, Record<string, unknown>> = {};
    const routeTargets = plan.targets.filter(target => target.kind === 'route');
    for (const target of routeTargets) {
      const route: Record<string, unknown> = {};
      if (target.declaredCritical.length > 0)
        route['declared'] = target.declaredCritical;
      if (target.ownCritical.length > 0) route['own'] = target.ownCritical;
      if (target.sharedCritical.length > 0)
        route['shared'] = target.sharedCritical;
      const declared = lists(target, false);
      const all = lists(target, true);
      const declaredPayload = { s: declared, k: cssOf(target, declared) };
      const allPayload = { s: all, k: cssOf(target, all) };
      if (Object.keys(declared).length > 0) {
        if (fits(declaredPayload)) {
          route['s'] = declared;
          route['k'] = declaredPayload.k;
        } else {
          route['u'] = externalize(target.name, declaredPayload, [declared]);
          report(
            `route "${target.name}": its stage list is over ${formatBytes(stages.inlineLimit)} compressed and is loaded from a separate file after first paint.`,
          );
        }
      }
      if (Object.keys(target.routeLists).length > 0) {
        route['rs'] = target.routeLists;
        if (Boolean(route['u']) || !fits(allPayload)) {
          route['ur'] = externalize(`${target.name}-routes`, allPayload, [all]);
        } else {
          route['k'] = allPayload.k;
        }
      }
      manifestRoutes[target.name] = route;
    }

    // Entry level part, written into the HTML at build time.
    const html = new Map<string, string>();
    const entries: Record<string, TargetPlan['critical']> = Object.create(null);
    for (const [entryName, entry] of snapshot.entries) {
      const target = plan.targets.find(
        item => item.kind === 'entry' && item.name === entryName,
      );
      const payload: Record<string, unknown> = { c: runtimeConfig };
      const preloads = target?.critical ?? [];
      if (entry.serverRendered && preloads.length > 0) {
        entries[entryName] = preloads;
      }
      // Chunks without a JS file, so the browser does not request one.
      const noScript = [...entry.reachable].filter(id => {
        const chunk = snapshot.chunks.get(id);
        return chunk != null && chunk.js.length === 0;
      });
      if (noScript.length > 0) {
        payload['d'] = noScript;
      }
      // Element stages: chunks and CSS of each declaration, by the key the
      // build added to the declaration, so the runtime prefetches them when
      // the element triggers without calling the loader.
      const elements: Record<
        string,
        { s: ChunkId[]; k?: Record<string, string[]> }
      > = {};
      for (const declaration of snapshot.declarations) {
        if (
          !(ELEMENT_STAGES as string[]).includes(declaration.stage) ||
          !declaration.declaringChunks.some(id => entry.reachable.has(id))
        ) {
          continue;
        }
        const ids = declaration.chunks.filter(id => !entry.initial.has(id));
        const css: Record<string, string[]> = {};
        for (const id of ids) {
          const chunk = snapshot.chunks.get(id);
          if (chunk != null && chunk.css.length > 0) {
            css[String(id)] = chunk.cssFiles ?? chunk.css;
          }
        }
        elements[getElementDeclarationKey(declaration.file, declaration.line)] =
          { s: ids, ...(Object.keys(css).length > 0 ? { k: css } : {}) };
      }
      if (Object.keys(elements).length > 0) {
        payload['e'] = elements;
      }
      const entryLists = target != null ? lists(target, false) : {};
      const stageLists = [entryLists];
      if (noScript.length > 0) {
        // These ids can be needed by any stage, even in an inline route list.
        stageLists.push({ [String(stages.order[0])]: noScript });
      }
      if (target != null && Object.keys(entryLists).length > 0) {
        payload['s'] = entryLists;
        const css = cssOf(target, entryLists);
        if (Object.keys(css).length > 0) payload['k'] = css;
      }
      // Client rendered entries pick the route lists in the browser.
      if (!entry.serverRendered) {
        const routeLists: Record<string, unknown> = {};
        for (const routeTarget of routeTargets) {
          if (routeTarget.entry !== entryName) continue;
          const merged = lists(routeTarget, false);
          // The HTML of a client rendered page is the same for every route,
          // so `critical` declarations of a route are preloaded by the
          // browser when the route matches. What does not fit the budget is
          // prefetched at `visible`, like on the server.
          const selected = new Set(routeTarget.critical.map(item => item.h));
          const critical: Record<string, [string, string, string?][]> = {};
          const css: Record<string, string[]> = {};
          for (const group of routeTarget.declaredCritical) {
            if (group.files.every(file => selected.has(file.h))) {
              critical[String(group.id)] = group.files.map(file =>
                file.i != null && file.i !== ''
                  ? [file.h, file.a, file.i]
                  : [file.h, file.a],
              );
            } else {
              (merged['visible'] ??= []).push(group.id);
              if (group.css != null) {
                css[String(group.id)] = group.css;
              }
            }
          }
          const hasCritical = Object.keys(critical).length > 0;
          if (Object.keys(merged).length > 0 || hasCritical) {
            if (Object.keys(merged).length > 0) {
              stageLists.push(merged);
            }
            routeLists[routeTarget.name] = {
              ...(Object.keys(merged).length > 0
                ? { s: merged, k: { ...cssOf(routeTarget, merged), ...css } }
                : {}),
              ...(hasCritical ? { p: critical } : {}),
            };
          }
        }
        if (Object.keys(routeLists).length > 0) {
          payload['r'] = routeLists;
        }
      }
      let inline: Record<string, unknown> = payload;
      if (!fits(payload)) {
        // The element keys stay inline: an element can trigger before the
        // external part arrives.
        const { c, e, ...rest } = payload;
        inline = {
          c,
          ...(Boolean(e) ? { e } : {}),
          u: externalize(`entry-${entryName}`, rest, stageLists),
        };
        report(
          `entry "${entryName}": its stage list is over ${formatBytes(stages.inlineLimit)} compressed and is loaded from a separate file after first paint.`,
        );
      }
      const nonce =
        options.nonce != null && options.nonce !== ''
          ? ` nonce="${escapeAttribute(options.nonce)}"`
          : '';
      // Each URL once, like the preloads the server adds.
      const seen = new Set<string>();
      const preloadTags = preloads
        .filter(item => !seen.has(item.h) && Boolean(seen.add(item.h)))
        .map(item => renderPreloadTag(item, crossOriginLoading, options.nonce))
        .join('');
      html.set(
        entryName,
        `${preloadTags}<script${nonce}>${payloadScript(inline)}</script>`,
      );
    }

    const manifest = {
      version: 1 as const,
      routeRule,
      budget: plan.budget,
      entries,
      routes: manifestRoutes,
    };

    const reportFile = {
      version: 1,
      network: stages.network,
      order: ['critical', ...stages.order],
      // Route JS is loaded by the router, not by an `import()` the
      // application can declare; the analysis leaves it out.
      routeChunks: [
        ...new Set(
          [...snapshot.routes.values()].flatMap(route => route.chunks),
        ),
      ],
      targets: plan.targets.map(target => ({
        kind: target.kind,
        name: target.name,
        entry: target.entry,
        stats: target.stats,
        duplicates: Object.fromEntries(duplicates.get(target) ?? []),
      })),
      declarations: plan.declarations.map(item => ({
        file: item.file,
        line: item.line,
        request: item.request,
        stage: item.stage,
        level: item.level,
        depth: item.depth,
        chunks: item.chunks.map(id => {
          const chunk = snapshot.chunks.get(id);
          return {
            id,
            files: chunk != null ? [...chunk.js, ...chunk.css] : [],
            size: chunk?.size ?? 0,
          };
        }),
      })),
    };

    return { html, manifest, files, reportFile, routeManifest };
  }

  private emitFiles(
    compilation: Compilation,
    result: NonNullable<ReturnType<ResourceStagesPlugin['run']>>,
    RawSource: typeof Rspack.sources.RawSource,
  ) {
    for (const [file, content] of result.files) {
      compilation.emitAsset(file, new RawSource(content));
    }
    if (Boolean(result.routeManifest)) {
      compilation.updateAsset(
        ROUTE_MANIFEST_FILE,
        new RawSource(
          JSON.stringify(
            { ...result.routeManifest, resourceStages: result.manifest },
            null,
            2,
          ),
        ),
      );
    }
    const content = JSON.stringify(result.reportFile, null, 2);
    if (compilation.getAsset(RESOURCE_STAGES_REPORT_FILE) != null) {
      compilation.updateAsset(
        RESOURCE_STAGES_REPORT_FILE,
        new RawSource(content),
      );
    } else {
      compilation.emitAsset(
        RESOURCE_STAGES_REPORT_FILE,
        new RawSource(content),
      );
    }
  }
}
