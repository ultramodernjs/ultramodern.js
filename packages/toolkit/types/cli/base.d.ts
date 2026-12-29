/**
 * Bundle entrypoint
 */
export interface Entrypoint {
  entryName: string;
  isMainEntry: boolean;
  entry: string;
  internalEntry?: string;
  nestedRoutesEntry?: string;
  pageRoutesEntry?: string;
  isAutoMount?: boolean;
  /**
   * use src/{entryName}/entry.tsx to custom entry
   */
  customEntry?: boolean | undefined;

  customServerEntry?: string | false;

  fileSystemRoutes?:
    | {
        globalApp?: string | false;
        routes?: any[];
      }
    | undefined;
  absoluteEntryDir?: string;
  /**
   * use source.entries to custom entry
   */
  isCustomSourceEntry?: boolean;
}

/**
 * file system routes.
 */
export type RouteLegacy = {
  path: string;
  exact: boolean;
  component: string;
  _component: string;
  routes?: RouteLegacy[];
  parent?: RouteLegacy;
};

export interface Route<Element> {
  caseSensitive?: boolean;
  path?: string;
  id?: string;
  loader?: any;
  loaderDeps?: any;
  action?: any;
  hasErrorBoundary?: boolean;
  shouldRevalidate?: any;
  validateSearch?: any;
  handle?: any;
  index?: boolean;
  children?: Route<Element>[] | undefined;
  element?: Element | null;
  errorElement?: Element | null;
  type: string;
}

export interface NestedRoute<Component, Element> extends Route<Element> {
  type: 'nested';
  origin: 'file-system' | 'config';
  // Route type to distinguish between page and layout routes
  routeType?: 'page' | 'layout';
  parentId?: string;
  data?: string;
  clientData?: string;
  ssgParams?: string;
  children?: NestedRoute<Component, Element>[];
  filename?: string;
  _component?: string;
  component?: Component;
  lazyImport?: () => Promise<any>;
  loading?: Component;
  error?: Component;
  isRoot?: boolean;
  config?: string | Record<string, any>;
  inValidSSRRoute?: boolean;
  isClientComponent?: boolean;
  params?: string[];
}

export interface PageRoute<Element> extends Route<Element> {
  type: 'page';
  parent?: PageRoute<Element>;
  _component: string;
  component: string;
  children?: PageRoute<Element>[];
}

/**
 * custom html partials.
 */
export interface HtmlPartials {
  top: string[];
  head: string[];
  body: string[];
}

export interface HtmlTemplates {
  [name: string]: string;
}

export type SSGRouteOptions =
  | string
  | {
      url: string;
      /** Override the entry's React hydration policy for this document. */
      hydrate?: boolean;
      output?: string;
      headers?: Record<string, any>;
    };

export type SSGSingleEntryOptions =
  | boolean
  | {
      /** Render static HTML without framework JavaScript when false. Defaults to true. */
      hydrate?: boolean;
      headers?: Record<string, any>;
      routes?: SSGRouteOptions[];
    };

export type SSGSingleEntryOptionsFactory = (
  entryName: string,
  ctx: { baseUrl?: string | string[] },
) => SSGSingleEntryOptions;

export type SSGMultiEntryOptions = Record<
  string,
  SSGSingleEntryOptions | SSGSingleEntryOptionsFactory
>;

export type SSGConfig =
  boolean | SSGSingleEntryOptions | SSGSingleEntryOptionsFactory;

export type Merge<Destination, Source> = import('type-fest', { with: {
  'resolution-mode': 'import',
}}).Merge<Destination, Source>;

/** Generate complete parameter combinations for one page during SSG. */
export type SSGParams = () =>
  | Record<string, string | undefined>[]
  | Promise<Record<string, string | undefined>[]>;
