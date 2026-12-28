import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AppTools } from '@modern-js/app-tools';
import {
  createAsyncHook,
  initAppContext,
  initHooks,
  initPluginAPI,
} from '@modern-js/plugin/cli';
import { compile } from '@modern-js/server-utils';
import type { Entrypoint, NestedRouteForCli } from '@modern-js/types';
import { fs } from '@modern-js/utils';
import { tanstackRouterPlugin, writeTanstackRegisterFile } from '../../src/cli';

const execFileAsync = promisify(execFile);
const strictestTsconfigPath = path.resolve(
  __dirname,
  '../../node_modules/@tsconfig/strictest/tsconfig.json',
);

function createRouterApi(
  appDirectory: string,
  plugins: Array<{ name: string }> = [],
) {
  const extendsHooks: AppTools['extendHooks'] = {
    onBeforeBffCompile: createAsyncHook(),
    onAfterBffCompile: createAsyncHook(),
    modifyBffClientArtifacts: createAsyncHook(),
    modifyBffGeneratedEntries: createAsyncHook(),
    onAfterPrepare: createAsyncHook(),
    deploy: createAsyncHook(),
    checkEntryPoint: createAsyncHook(),
    modifyEntrypoints: createAsyncHook(),
    modifyBuilderEnvironments: createAsyncHook(),
    modifyFileSystemRoutes: createAsyncHook(),
    generateEntryCode: createAsyncHook(),
    onBeforeGenerateRoutes: createAsyncHook(),
    onBeforePrintInstructions: createAsyncHook(),
  };
  const hooks = {
    ...initHooks<
      AppTools['config'],
      AppTools['normalizedConfig'],
      AppTools['extendBuildUtils'],
      AppTools['extendConfigUtils']
    >(),
    ...extendsHooks,
  };
  const api = initPluginAPI<AppTools>({
    context: {
      ...initAppContext<AppTools>({
        appDirectory,
        packageName: 'test',
        command: 'build',
        configFile: false,
        metaName: 'modern-js',
        plugins,
      }),
      hooks,
      extendsHooks,
      config: {},
    },
    pluginManager: {
      isPluginExists: name => plugins.some(plugin => plugin.name === name),
    },
  });
  return { api, hooks };
}

/**
 * Compiles the generated registration output with TypeScript 7 under
 * @tsconfig/strictest — the way a consumer's own type check would see it.
 */
async function typecheckGeneratedRegistration(options: {
  entries: string[];
  generatedDirName: string;
  srcDirectory: string;
  i18nRuntimeModule?: string;
  canonicalTypeChecks?: string[];
}) {
  const {
    entries,
    generatedDirName,
    srcDirectory,
    i18nRuntimeModule,
    canonicalTypeChecks = [],
  } = options;
  const runtimeModule = '@modern-js/plugin-tanstack/runtime';
  const projectDirectory = path.dirname(srcDirectory);

  for (const entry of entries) {
    const routerPath = path.join(
      srcDirectory,
      generatedDirName,
      entry,
      'router.gen.ts',
    );
    if (!(await fs.pathExists(routerPath))) {
      await fs.outputFile(routerPath, 'export const router = { context: {} };');
    }
  }

  const runtimeDeclaration = [
    `declare module '${runtimeModule}' {`,
    '  export interface Register {}',
    '  export type ModernRouterContext = { request?: Request; requestContext?: unknown };',
    '  type RouteOptions = { getParentRoute?: (...args: never[]) => unknown; id?: string; loader?: (...args: never[]) => unknown; path?: string; staticData?: unknown };',
    '  type Route<TOptions extends RouteOptions = RouteOptions> = { options: TOptions; addChildren<const TChildren extends readonly unknown[]>(children: TChildren): Route<TOptions> & { children: TChildren } };',
    '  export function createMemoryHistory<TOptions>(options: TOptions): TOptions;',
    '  export function createRootRouteWithContext<TContext extends ModernRouterContext>(): <const TOptions extends RouteOptions>(options: TOptions) => Route<TOptions>;',
    '  export function createRoute<const TOptions extends RouteOptions>(options: TOptions): Route<TOptions>;',
    '  export function createRouter<const TOptions extends { context: ModernRouterContext; routeTree: unknown }>(options: TOptions): TOptions;',
    '  export function createRouteStaticData<const TData extends Record<string, unknown>>(data: TData): TData;',
    '  export function modernLoaderToTanstack<TLoader extends (...args: never[]) => unknown>(options: { hasSplat: boolean }, loader: TLoader): (context: unknown) => Promise<Awaited<ReturnType<TLoader>>>;',
    '  export const modernTanstackRouterFastDefaults: Record<string, unknown>;',
    '}',
    ...(i18nRuntimeModule !== undefined && i18nRuntimeModule !== ''
      ? [
          `declare module '${i18nRuntimeModule}' { export interface UltramodernCanonicalRoutes {} }`,
        ]
      : []),
  ];
  await fs.outputFile(
    path.join(srcDirectory, 'generated-runtime-shim.d.ts'),
    runtimeDeclaration.join('\n'),
  );

  await fs.outputFile(
    path.join(srcDirectory, 'registration-contract.ts'),
    [
      `import type { Register } from '${runtimeModule}';`,
      ...entries.flatMap((entry, index) => [
        `import { router as router${index} } from './${generatedDirName}/${entry}/router.gen';`,
        `const registeredRouter${index}: Register['router'] = router${index};`,
        `void registeredRouter${index};`,
      ]),
      ...canonicalTypeChecks,
    ].join('\n'),
  );
  await fs.outputJSON(path.join(projectDirectory, 'tsconfig.json'), {
    extends: strictestTsconfigPath,
    compilerOptions: {
      lib: ['ESNext', 'DOM'],
      module: 'Preserve',
      moduleResolution: 'Bundler',
      noEmit: true,
      target: 'ESNext',
      types: [],
    },
    include: ['src/**/*.ts', 'src/**/*.d.ts'],
  });

  const compilerPackagePath = createRequire(import.meta.url).resolve(
    'typescript/package.json',
  );
  const compilerPackage = await fs.readJson(compilerPackagePath);
  const compilerPath = path.resolve(
    path.dirname(compilerPackagePath),
    compilerPackage.bin.tsc,
  );

  try {
    await execFileAsync(
      process.execPath,
      [compilerPath, '-p', 'tsconfig.json'],
      { cwd: projectDirectory },
    );
  } catch (error) {
    if (error instanceof Error) {
      for (const output of [
        'stderr' in error && error.stderr,
        'stdout' in error && error.stdout,
      ]) {
        if (typeof output === 'string' && output !== '')
          throw new Error(output, { cause: error });
      }
    }
    throw error;
  }
}

const runtimeCliMocks = {
  handleGeneratorEntryCode: rstest.fn(),
};

rstest.mock('@modern-js/runtime/cli', () => {
  const actualCli = rstest.requireActual<
    typeof import('@modern-js/runtime/cli')
  >('@modern-js/runtime/cli');
  return {
    __esModule: true,
    getPathWithoutExt: actualCli.getPathWithoutExt,
    makeLegalIdentifier: actualCli.makeLegalIdentifier,
    getEntrypointRoutesDir: actualCli.getEntrypointRoutesDir,
    getEntrypointRoutesOwner: actualCli.getEntrypointRoutesOwner,
    // Forward through an arrow: the mock factory is hoisted above the
    // `runtimeCliMocks` initializer, so it must not dereference it eagerly.
    handleGeneratorEntryCode: (...args: unknown[]) =>
      runtimeCliMocks.handleGeneratorEntryCode(...args),
    handleFileChange: async () => {},
    handleModifyEntrypoints: async (entrypoints: Entrypoint[]) => entrypoints,
    isRouteEntry: () => false,
    updateNestedRoutesSpec: async () => {},
  };
});

describe('tanstack router cli plugin', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    runtimeCliMocks.handleGeneratorEntryCode.mockReset();
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  test('excludes its generated declaration from server roots only when installed', async () => {
    tempDir = await fs.realpath(
      await mkdtemp(path.join(tmpdir(), 'tanstack-server-roots-')),
    );
    const srcDirectory = path.join(tempDir, 'src');
    const declaration = path.join(
      srcDirectory,
      'modern-tanstack',
      'register.gen.d.ts',
    );
    const apiDirectory = path.join(tempDir, 'api');
    const compileOptions = {
      sourceDirs: [apiDirectory],
      distDir: path.join(tempDir, 'dist'),
      tsconfigPath: path.join(tempDir, 'tsconfig.json'),
      throwErrorInsteadOfExit: true,
    };
    await fs.outputJSON(compileOptions.tsconfigPath, {
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        types: [],
        noEmitOnError: true,
        skipLibCheck: false,
      },
      include: ['api', 'src'],
    });
    await fs.outputFile(
      path.join(apiDirectory, 'index.ts'),
      'export const server = true;\n',
    );
    await fs.outputFile(
      path.join(srcDirectory, 'routes/page.tsx'),
      "import type { Missing } from 'missing-browser-only-types';\nexport const page: Missing = undefined;\n",
    );
    await fs.outputFile(
      path.join(srcDirectory, 'modern-tanstack', 'main/router.gen.ts'),
      "import { page } from '../../routes/page';\nexport const router = { page };\n",
    );
    await writeTanstackRegisterFile({ entries: ['main'], srcDirectory });

    await expect(compile(tempDir, {}, compileOptions)).rejects.toThrow(
      /missing-browser-only-types/,
    );

    const previousExclusions = [path.join(tempDir, 'other-client.d.ts')];
    const { api } = createRouterApi(tempDir);
    api.updateAppContext({ serverCompileExcludedFiles: previousExclusions });
    tanstackRouterPlugin().setup!(api);
    const { serverCompileExcludedFiles: excludeFiles = [] } =
      api.getAppContext();
    expect(excludeFiles).toEqual([...previousExclusions, declaration]);
    await compile(tempDir, {}, { ...compileOptions, excludeFiles });
    expect(
      await fs.pathExists(path.join(compileOptions.distDir, 'api/index.js')),
    ).toBe(true);
    expect(await fs.pathExists(path.join(compileOptions.distDir, 'src'))).toBe(
      false,
    );
  });

  test('installs the TanStack router only for entrypoints it owns', () => {
    const { api, hooks } = createRouterApi('/tmp/app');
    api.updateAppContext({
      serverRoutes: ['custom', 'home'].map(entryName => ({
        entryName,
        urlPath: '/',
        entryPath: entryName,
      })),
    });
    const { setup } = tanstackRouterPlugin({ routesDir: 'ts-routes' });
    if (setup === undefined) throw new Error('Missing TanStack setup');
    setup(api);

    const custom = {
      entryName: 'custom',
      entry: 'custom',
      isMainEntry: false,
      isAutoMount: true,
    };
    const classic = {
      entryName: 'home',
      entry: 'home',
      isMainEntry: false,
      isAutoMount: true,
      nestedRoutesEntry: '/tmp/app/src/home/routes',
      __modernRoutesDir: 'routes',
    };
    const foreign = {
      ...classic,
      nestedRoutesEntry: '/tmp/app/src/home/acme-routes',
      __modernRoutesDir: 'acme-routes',
      __modernRoutesOwner: '@acme/plugin-file-router',
    };
    const builtIn = {
      name: 'router',
      path: '@modern-js/runtime/router/internal',
      config: { serverBase: ['/'] },
    };
    const tanstack = {
      ...builtIn,
      path: '@modern-js/plugin-tanstack/runtime/router',
    };

    // The hook can redirect an existing plugin in place. Give each invocation
    // a separate input, never the object being used as its expected result.
    const cases = [
      { entrypoint: custom, plugins: [], expected: [tanstack] },
      {
        entrypoint: custom,
        plugins: [structuredClone(builtIn)],
        expected: [tanstack],
      },
      {
        entrypoint: classic,
        plugins: [structuredClone(builtIn)],
        expected: [builtIn],
      },
      { entrypoint: foreign, plugins: [], expected: [] },
    ];
    return Promise.all(
      cases.map(({ entrypoint, plugins, expected }) =>
        hooks._internalRuntimePlugins
          .call({ entrypoint, plugins })
          .then(result => {
            expect(result.plugins).toEqual(expected);
          }),
      ),
    ).then(() => undefined);
  });

  test('emits the plugin-i18n augmentation only when plugin-i18n is registered', async () => {
    const langRoutes: NestedRouteForCli[] = [
      {
        type: 'nested',
        origin: 'file-system',
        id: 'layout',
        isRoot: true,
        children: [
          {
            type: 'nested',
            origin: 'file-system',
            id: '(lang)/layout',
            path: ':lang',
            children: [
              {
                type: 'nested',
                origin: 'file-system',
                id: '(lang)/about/page',
                path: 'about',
              },
            ],
          },
        ],
      },
    ];

    const runGenerate = async (registeredPlugins: Array<{ name: string }>) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'modern-tanstack-cli-'));
      const srcDirectory = path.join(dir, 'src');
      const entrypoint = {
        entryName: 'main',
        entry: path.join(srcDirectory, 'index.tsx'),
        isAutoMount: true,
        isMainEntry: true,
        nestedRoutesEntry: path.join(srcDirectory, 'routes'),
        __modernRoutesDir: 'routes',
      };
      runtimeCliMocks.handleGeneratorEntryCode.mockResolvedValueOnce({
        main: langRoutes,
      });

      const { api, hooks } = createRouterApi(dir, registeredPlugins);
      api.updateAppContext({
        internalSrcAlias: '@/_',
        entrypoints: [entrypoint],
      });
      tanstackRouterPlugin().setup!(api);
      await hooks.generateEntryCode.call({ entrypoints: [entrypoint] });

      const hasI18n = registeredPlugins.some(
        plugin => plugin.name === '@modern-js/plugin-i18n',
      );
      await typecheckGeneratedRegistration({
        entries: ['main'],
        generatedDirName: 'modern-tanstack',
        srcDirectory,
        ...(hasI18n && {
          i18nRuntimeModule: '@modern-js/plugin-i18n/runtime',
        }),
        canonicalTypeChecks: hasI18n
          ? [
              "import type { UltramodernCanonicalRoutes } from '@modern-js/plugin-i18n/runtime';",
              "const aboutParams: UltramodernCanonicalRoutes['/about'] = {};",
              'void aboutParams;',
            ]
          : [],
      });
      await rm(dir, { recursive: true, force: true });
    };

    // A hand-rolled `/:lang/` app WITHOUT plugin-i18n must not get the
    // augmentation — it would reference an unresolvable module (TS2664).
    await runGenerate([{ name: '@modern-js/app-tools' }]);

    // With plugin-i18n registered the canonical route map is emitted.
    await runGenerate([
      { name: '@modern-js/app-tools' },
      { name: '@modern-js/plugin-i18n' },
    ]);
  });
});
