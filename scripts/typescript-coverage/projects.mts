import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import {
  getLeadingCommentRanges,
  isStringLiteralLikeNode,
  SyntaxKind,
} from 'tsrs/ast';
import { API, type CompilerOptions, JsxEmit } from 'tsrs/sync';
import template from '../../packages/toolkit/ultramodern-create/templates/tsconfig.base.json' with {
  type: 'json',
};

export type Project = {
  name: string;
  directory: string;
  config: {
    compilerOptions: object;
    extends?: string;
    references?: unknown;
    files?: string[];
    include?: string[];
  };
  programs?: Project['config'][];
  authoredOptions?: unknown;
  roots?: string[];
};

// TS7 lists files but stops before typechecking if an inherited option has
// been removed. Keep that failure, and independently check the same program
// without the removed settings. In particular this measures pre-existing
// errors on the *old* sources, without ever importing the PR's configuration.
export function semanticOptions(
  options: unknown,
  diagnostics: { code: number; message: string }[],
) {
  const removed = diagnostics.filter(d => d.code === 5102 || d.code === 5108);
  if (removed.length === 0) return;
  const overrides: Record<string, unknown> = {};
  const opts = typeof options === 'object' && options !== null ? options : {};
  for (const { message } of removed) {
    if (message.includes("'baseUrl'")) {
      overrides['baseUrl'] = null;
      if (
        diagnostics.some(d => d.code === 5090) &&
        'paths' in opts &&
        typeof opts.paths === 'object' &&
        opts.paths !== null &&
        'baseUrl' in opts &&
        (opts.baseUrl === '.' || opts.baseUrl === './')
      ) {
        const paths: Record<string, string[]> = {};
        for (const [pattern, values] of Object.entries(opts.paths)) {
          if (
            !Array.isArray(values) ||
            !values.every(v => typeof v === 'string')
          )
            throw new Error(`Invalid TS path mapping: ${pattern}`);
          paths[pattern] = values.map(value =>
            /^(?:\.{1,2}\/|\/)/u.test(value) ? value : `./${value}`,
          );
        }
        overrides['paths'] = paths;
      }
    } else if (message.includes("'moduleResolution=node10'")) {
      if (
        'module' in opts &&
        String(opts.module).toLowerCase() === 'commonjs'
      ) {
        overrides['module'] = 'Node16';
        overrides['moduleResolution'] = 'Node16';
      } else {
        overrides['moduleResolution'] = 'Bundler';
      }
    } else if (message.includes("'target=ES5'")) {
      overrides['target'] = 'ES2015';
    }
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

// The config and source inventories are independent. In particular a JS file
// can be listed by a project without ever receiving a semantic diagnostic.
export function inventory(tracked: string[]) {
  const configs = tracked.filter(f => /(^|\/)tsconfig[^/]*\.json$/iu.test(f));
  const octane = tracked.filter(f => f.endsWith('.tsrx'));
  const sources = tracked.filter(f => /\.[cm]?[jt]sx?$/iu.test(f));
  const packages = tracked.filter(f => basename(f) === 'package.json');
  if (configs.length === 0 || sources.length === 0 || octane.length === 0)
    throw new Error('Empty typecheck inventory');
  // Avoid sharing ambient declarations between unrelated packages/fixtures.
  const boundaries = new Set(
    [...configs, ...packages.filter(f => f !== 'package.json')].map(f =>
      dirname(f),
    ),
  );
  function owner(file: string) {
    let folder = dirname(file);
    while (folder !== '.' && !boundaries.has(folder) && dirname(folder) !== '.')
      folder = dirname(folder);
    return folder;
  }
  return {
    configs,
    octane,
    packages,
    sources,
    groups: Map.groupBy(sources, owner),
  };
}

const strictOptions = {
  noEmit: true,
  noCheck: false,
  skipLibCheck: false,
  skipDefaultLibCheck: false,
  checkJs: true,
  allowJs: true,
  strict: true,
  strictNullChecks: true,
  noImplicitAny: true,
  noImplicitThis: true,
  strictFunctionTypes: true,
  strictBindCallApply: true,
  strictPropertyInitialization: true,
  useUnknownInCatchVariables: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noUncheckedSideEffectImports: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noImplicitReturns: true,
  noPropertyAccessFromIndexSignature: true,
  noFallthroughCasesInSwitch: true,
  allowUnusedLabels: false,
  allowUnreachableCode: false,
};

// These rules ask ordinary code to become Effect code: an async function, a
// console call or a Node import is a mistake only where Effect owns the code.
// Tests drive that code from outside, through promises, files and requests.
const effectOnly = [
  'asyncFunction',
  'cryptoRandomUUID',
  'extendsNativeError',
  'globalConsole',
  'globalDate',
  'globalFetch',
  'globalRandom',
  'globalTimers',
  'newPromise',
  'nodeBuiltinImport',
  'processEnv',
];

const tests = [
  ...['test', 'tests', '__tests__'].map(name => resolve(`**/${name}/**/*`)),
  ...['test', 'spec'].map(name => resolve(`**/*.${name}.*`)),
];

// Every enabled rule is an error. Enabled means that our template enforces it
// for generated applications, or that Effect itself ships it switched on.
export function effectPlugins(packages: string[]) {
  const plugin = template.compilerOptions.plugins[0];
  if (plugin?.diagnosticSeverity.floatingEffect !== 'error')
    throw new Error('Missing strict Effect policy');
  const authored: Record<string, string> = plugin.diagnosticSeverity;
  const schema = JSON.parse(
    readFileSync('node_modules/@effect/tsgo/schema.json', 'utf8'),
  );
  const rules: Record<string, { default: string }> =
    schema.definitions.effectLanguageServicePluginDiagnosticSeverityDefinition
      .properties;
  const diagnosticSeverity: Record<string, string> = {};
  for (const [rule, { default: shipped }] of Object.entries(rules)) {
    if (rule in authored)
      diagnosticSeverity[rule] = authored[rule] === 'error' ? 'error' : 'off';
    else if (shipped !== 'off') diagnosticSeverity[rule] = 'error';
  }
  for (const rule of effectOnly) {
    if (diagnosticSeverity[rule] !== 'error')
      throw new Error(`Unknown or disabled Effect rule: ${rule}`);
  }
  const severity = (value: string) => ({
    options: {
      diagnosticSeverity: Object.fromEntries(
        effectOnly.map(rule => [rule, value]),
      ),
    },
  });
  // The nearest manifest owns a file. Deeper packages come later, and the last
  // matching override wins, so a nested package never inherits its parent's.
  const overrides = packages
    .toSorted((a, b) => a.length - b.length)
    .map(file => {
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      const usesEffect =
        manifest.dependencies?.effect !== undefined ||
        manifest.peerDependencies?.effect !== undefined;
      return {
        include: [`${resolve(dirname(file))}/**/*`],
        ...severity(usesEffect ? 'error' : 'off'),
      };
    });
  overrides.push({ include: tests, ...severity('off') });
  return [
    {
      ...plugin,
      diagnosticSeverity: {
        ...diagnosticSeverity,
        ...severity('off').options.diagnosticSeverity,
      },
      overrides,
    },
  ];
}

type Fixture = {
  roots: Set<string>;
  paths: CompilerOptions['paths'];
  jsx: CompilerOptions['jsx'];
  jsxImportSource: CompilerOptions['jsxImportSource'];
};

// A child can inherit paths from a different directory. The native parser
// reports where they were declared, including through a chain of extends.
function fixture(api: API, file: string): Fixture {
  const { fileNames, options } = api.parseConfigFile(resolve(file));
  const { jsx, jsxImportSource, paths } = options;
  const roots = new Set<string>(fileNames);
  if (paths === undefined || Object.keys(paths).length === 0)
    return { roots, jsx, jsxImportSource, paths: undefined };
  const base = 'pathsBasePath' in options && options.pathsBasePath;
  if (typeof base !== 'string' || base.length === 0)
    throw new Error(`Missing paths declaration directory for ${file}`);
  return {
    roots,
    jsx,
    jsxImportSource,
    paths: Object.fromEntries(
      Object.entries(paths).map(([pattern, targets]) => [
        pattern,
        targets.map(target =>
          /^\.{1,2}(?:[/\\]|$)/u.test(target) ? resolve(base, target) : target,
        ),
      ]),
    ),
  };
}

function matchesPath(name: string, pattern: string) {
  const star = pattern.indexOf('*');
  return star === -1
    ? name === pattern
    : name.length >= pattern.length - 1 &&
        name.startsWith(pattern.slice(0, star)) &&
        name.endsWith(pattern.slice(star + 1));
}

const jsxModes = {
  [JsxEmit.None]: undefined,
  [JsxEmit.Preserve]: 'preserve',
  [JsxEmit.React]: 'react',
  [JsxEmit.ReactNative]: 'react-native',
  [JsxEmit.ReactJSX]: 'react-jsx',
  [JsxEmit.ReactJSXDev]: 'react-jsxdev',
};

function* ancestors(file: string, base: string) {
  for (
    let folder = dirname(file);
    folder.startsWith(`${base}${sep}`);
    folder = dirname(folder)
  )
    yield folder;
}

// A loose fixture can select a renderer without a project of its own. Its
// router declarations augment the same module as the default renderer's.
// Only an actual leading JSX directive selects a different program; normal
// imports (including imports across renderers) still follow the full graph.
function jsxDirective(file: string, defaultRuntime = 'react') {
  if (!/\.[jt]sx$/iu.test(file)) return;
  const text = readFileSync(file, 'utf8');
  let runtime: string | undefined;
  for (const { kind, pos, end } of getLeadingCommentRanges(text, 0) ?? []) {
    if (kind !== SyntaxKind.MultiLineCommentTrivia) continue;
    const directive = /(?:^|\n)\s*\**\s*@jsxImportSource\s+([^\s*]+)/iu.exec(
      text.slice(pos + 2, end - 2),
    );
    if (directive !== null) runtime = directive[1];
  }
  return runtime === defaultRuntime ? undefined : runtime;
}

// A server entry can sit outside the app's include while still loading its
// modules. Follow actual relative imports back from a local alias user. Do
// not give an unrelated root the app's aliases just because it lives nearby.
function aliasImporters(
  api: API,
  options: CompilerOptions,
  folder: string,
  paths: NonNullable<CompilerOptions['paths']>,
  files: string[],
) {
  const patterns = Object.keys(paths);
  const selected = new Set<string>();
  const importers = new Map<string, string[]>();
  using resolver = api.createModuleResolver({ ...options, paths });
  for (const file of files) {
    using lease = api.createSourceFile(file, readFileSync(file, 'utf8'));
    for (const node of lease.sourceFile.imports) {
      if (!isStringLiteralLikeNode(node)) continue;
      const name = node.text;
      const relative = name.startsWith('.');
      if (!relative && !patterns.some(pattern => matchesPath(name, pattern)))
        continue;
      const target = resolver.resolveModuleName(
        name,
        dirname(file),
      ).resolvedModule;
      if (
        target === undefined ||
        target.isExternalLibraryImport === true ||
        !target.resolvedFileName.startsWith(`${folder}${sep}`)
      )
        continue;
      if (!relative) selected.add(file);
      else {
        const callers = importers.get(target.resolvedFileName) ?? [];
        callers.push(file);
        importers.set(target.resolvedFileName, callers);
      }
    }
  }
  for (const file of selected)
    for (const caller of importers.get(file) ?? []) selected.add(caller);
  return selected;
}

// An umbrella test config supplies the checking policy, not one application's
// import map, JSX runtime or global registrations to every sibling application.
function fixturePrograms(
  api: API,
  project: Project,
  fixtures: Map<string, Fixture>,
) {
  const { config, directory } = project;
  const base = resolve(directory);
  const parsed = api.parseJsonConfigFileContent(config, {
    configFileName: resolve(base, '.type-coverage.json'),
  });
  // Preserve config errors and composite projects' explicit input contract.
  if (parsed.errors.length > 0 || parsed.options.composite === true) return;
  const owners = new Map<string, string>();
  const declarations = new Map<string, string>();
  const loose = new Map<string, string[]>();
  const separate = new Set<string>();
  for (const file of parsed.fileNames) {
    let owner: string | undefined;
    let nearest: string | undefined;
    for (const folder of ancestors(file, base)) {
      const candidate = fixtures.get(folder);
      if (candidate === undefined) continue;
      nearest ??= folder;
      if (candidate.roots.has(file)) {
        owner = folder;
        break;
      }
    }
    if (owner !== undefined) {
      owners.set(file, owner);
      const source = fixtures.get(owner)?.jsxImportSource;
      if (source !== undefined && source !== parsed.options.jsxImportSource)
        separate.add(owner);
      if (separate.has(owner)) continue;
    } else if (!/\.d\.[cm]?ts$/iu.test(file)) {
      const runtime = jsxDirective(file, parsed.options.jsxImportSource);
      if (runtime !== undefined) {
        const key = `jsx:${runtime}`;
        owners.set(file, key);
        separate.add(key);
      } else if (
        nearest !== undefined &&
        fixtures.get(nearest)?.paths !== undefined
      ) {
        const files = loose.get(nearest) ?? [];
        files.push(file);
        loose.set(nearest, files);
      }
      continue;
    }
    const lease = api.createSourceFile(file, readFileSync(file, 'utf8'));
    try {
      const source = lease.sourceFile;
      // Generated declarations may sit outside their app's include. Keep
      // the declaration tree together, never the whole surrounding harness.
      if (owner === undefined) {
        if (source.moduleAugmentations.length === 0) continue;
        const folder = dirname(file);
        if (folder === base) continue;
        owner = nearest ?? folder;
        declarations.set(folder, owner);
        if (nearest === undefined) {
          // A generated registration can outlive its app. Only claim local
          // imports the compiler actually resolves inside this loose tree.
          using resolver = api.createModuleResolver(parsed.options);
          for (const node of source.imports) {
            if (!isStringLiteralLikeNode(node) || !node.text.startsWith('.'))
              continue;
            const target = resolver.resolveModuleName(node.text, folder)
              .resolvedModule?.resolvedFileName;
            if (
              target === undefined ||
              !target.startsWith(`${folder}${sep}`) ||
              !parsed.fileNames.some(root => root === target) ||
              ancestors(target, folder).some(nested => fixtures.has(nested))
            )
              throw new Error(`Unowned import ${node.text} in ${file}`);
          }
        }
        owners.set(file, owner);
      }
      const patterns = Object.keys(fixtures.get(owner)?.paths ?? {});
      if (
        source.moduleAugmentations.length > 0 ||
        source.ambientModuleNames.length > 0 ||
        (source.isDeclarationFile &&
          source.externalModuleIndicator === undefined &&
          source.statements.length > 0) ||
        source.imports.some(
          node =>
            isStringLiteralLikeNode(node) &&
            patterns.some(pattern => matchesPath(node.text, pattern)),
        )
      )
        separate.add(owner);
    } finally {
      lease.dispose();
    }
  }
  for (const [folder, files] of loose) {
    const paths = fixtures.get(folder)?.paths;
    if (paths === undefined) continue;
    for (const file of aliasImporters(
      api,
      parsed.options,
      folder,
      paths,
      files,
    )) {
      owners.set(file, folder);
      separate.add(folder);
    }
  }
  if (separate.size === 0) return;
  const groups = Map.groupBy(parsed.fileNames, file => {
    const owner = owners.get(file);
    if (owner !== undefined) return separate.has(owner) ? owner : base;
    for (const folder of ancestors(file, base)) {
      const declarationOwner = declarations.get(folder);
      if (declarationOwner !== undefined) return declarationOwner;
      if (fixtures.has(folder)) break;
    }
    return base;
  });
  return [...groups].map(([owner, files]) => {
    const app = owner === base ? undefined : fixtures.get(owner);
    // An automatic runtime selects its own JSX types even without a custom
    // import source. Bare `preserve` does not select a runtime for the checker.
    const usesRuntime =
      app?.jsxImportSource !== undefined ||
      app?.jsx === JsxEmit.ReactJSX ||
      app?.jsx === JsxEmit.ReactJSXDev;
    return {
      ...config,
      files,
      include: [],
      compilerOptions: {
        ...config.compilerOptions,
        ...(app?.paths === undefined ? {} : { paths: app.paths }),
        ...(usesRuntime && app?.jsx !== undefined
          ? { jsx: jsxModes[app.jsx] }
          : {}),
        ...(app?.jsxImportSource === undefined
          ? {}
          : { jsxImportSource: app.jsxImportSource }),
      },
    };
  });
}

// These folders hold files that are copied into a rebuilt library before they
// run, so nothing they import is installed next to them. Check them against the
// patched release itself, as the listed packages install it.
const patchedLibraries: {
  folder: string;
  installedBy: string[];
  // The library whose own modules the files import from `../src`.
  library?: string;
}[] = [
  {
    folder: 'scripts/ultramodern-renderers/router-corrections',
    installedBy: [
      'packages/runtime/plugin-tanstack',
      'packages/runtime/plugin-tanstack/node_modules/@tanstack/react-router',
      'examples/test-vitest',
    ],
    library: '@tanstack/router-core',
  },
  {
    folder: 'scripts/ultramodern-renderers/react-router-corrections',
    installedBy: ['packages/runtime/plugin-tanstack'],
  },
  {
    folder: 'scripts/ultramodern-renderers/octane-corrections',
    installedBy: ['packages/runtime/renderer-octane', 'examples/test-vitest'],
  },
  {
    folder: 'scripts/ultramodern-dependencies/otel-corrections',
    installedBy: ['packages/server/bff-effect'],
  },
  {
    folder: 'scripts/ultramodern-dependencies/test-peer-corrections',
    installedBy: ['packages/toolkit/runtime-utils'],
  },
];

function patchedLibraryProgram(
  api: API,
  config: Project['config'],
  files: string[],
  { folder, installedBy, library }: (typeof patchedLibraries)[number],
): Project['config'] {
  const { options } = api.parseJsonConfigFileContent(config, {
    configFileName: resolve('.type-coverage.json'),
  });
  using resolver = api.createModuleResolver(options);
  const installed = (name: string) => {
    for (const owner of installedBy) {
      const file = resolver.resolveModuleName(name, realpathSync(owner))
        .resolvedModule?.resolvedFileName;
      if (file !== undefined) return realpathSync(file);
    }
    return undefined;
  };
  const paths: Record<string, string[]> = {};
  for (const file of files) {
    using lease = api.createSourceFile(file, readFileSync(file, 'utf8'));
    for (const node of lease.sourceFile.imports) {
      if (!isStringLiteralLikeNode(node) || /^(?:\.|node:)/u.test(node.text))
        continue;
      const target = installed(node.text);
      if (target !== undefined) paths[node.text] = [target];
    }
  }
  const entry = library === undefined ? undefined : installed(library);
  return {
    ...config,
    files: [...(config.files ?? []), ...files],
    compilerOptions: {
      ...config.compilerOptions,
      paths,
      ...(entry === undefined
        ? {}
        : { rootDirs: [resolve(folder, 'src'), dirname(entry)] }),
    },
  };
}

export function plan(files: ReturnType<typeof inventory>, executable: string) {
  const projects: Project[] = [];
  const strict: Project[] = [];
  const plugins = effectPlugins(files.packages);
  const fixtures = new Map<string, Fixture>();
  const api = new API({ tsserverPath: executable, cwd: process.cwd() });
  try {
    for (const file of files.configs) {
      const { config, error } = api.readConfigFile(resolve(file));
      if (error !== undefined || config === null || typeof config !== 'object')
        throw new Error(`Cannot read ${file}: ${JSON.stringify(error)}`);
      // TypeScript does not inherit references through extends. Keep the
      // overlay next to the authored config so relative paths retain meaning.
      const inherited = {
        extends: `./${basename(file)}`,
        ...('references' in config ? { references: config.references } : {}),
      };
      const directory = dirname(file);
      if (basename(file) === 'tsconfig.json')
        fixtures.set(resolve(directory), fixture(api, file));
      const authoredOptions =
        'compilerOptions' in config ? config.compilerOptions : undefined;
      projects.push({
        name: `project/${file}`,
        directory,
        authoredOptions,
        config: {
          ...inherited,
          compilerOptions: {
            noEmit: true,
            plugins,
          },
        },
      });
      strict.push({
        name: `strict/${file}`,
        directory,
        authoredOptions,
        config: {
          ...inherited,
          compilerOptions: { ...strictOptions, plugins },
        },
      });
    }
    for (const project of [...projects, ...strict]) {
      if (
        !project.directory.split(/[/\\]/u).includes('tests') ||
        project.config.extends !== './tsconfig.json'
      )
        continue;
      const prefix = `${resolve(project.directory)}${sep}`;
      if (
        ![...fixtures.keys()].some(path => path.startsWith(prefix)) &&
        files.groups
          .get(project.directory)
          ?.some(file => jsxDirective(file) !== undefined) !== true
      )
        continue;
      const programs = fixturePrograms(api, project, fixtures);
      if (programs !== undefined) project.programs = programs;
    }

    const node = realpathSync(
      'packages/server/bff-effect/node_modules/@types/node/index.d.ts',
    );
    const rstest = realpathSync('node_modules/@rstest/core/globals.d.ts');
    const sweeps: Project[] = [];
    for (const [owner, roots] of files.groups) {
      const paths = fixtures.get(resolve(owner))?.paths;
      const jsx = owner.includes('solid')
        ? {
            jsx: 'preserve',
            jsxImportSource: '@solidjs/web',
            customConditions: ['solid', 'browser'],
          }
        : owner.includes('octane')
          ? { jsx: 'preserve', jsxImportSource: 'octane' }
          : { jsx: 'react-jsx' };
      const compilerOptions = {
        ...template.compilerOptions,
        ...strictOptions,
        ...jsx,
        ...(paths === undefined ? {} : { paths }),
        rootDir: '.',
        types: [],
        experimentalDecorators: true,
        plugins,
      };
      const test = roots.some(file =>
        /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\./u.test(file),
      );
      const ambient = [node, ...(test ? [rstest] : [])];
      const config = {
        compilerOptions,
        files: [...ambient, ...roots],
        include: [],
      };
      const sweep: Project = {
        name: `sweep/${owner}`,
        directory: '.',
        config,
        roots,
      };
      const patched = patchedLibraries.flatMap(library => {
        const inside = roots.filter(file =>
          file.startsWith(`${library.folder}/`),
        );
        return inside.length > 0 ? [{ library, inside }] : [];
      });
      if (patched.length > 0) {
        const separate = new Set(patched.flatMap(({ inside }) => inside));
        const base = { ...config, files: ambient };
        sweep.programs = [
          {
            ...config,
            files: [...ambient, ...roots.filter(file => !separate.has(file))],
          },
          ...patched.map(({ library, inside }) =>
            patchedLibraryProgram(api, base, inside, library),
          ),
        ];
      }
      if (basename(owner) === 'tests') {
        const groups = Map.groupBy(roots, file =>
          jsxDirective(file, jsx.jsxImportSource),
        );
        if (groups.size > 1)
          sweep.programs = [...groups.values()].map(files => ({
            ...config,
            files: [...ambient, ...files],
          }));
      }
      sweeps.push(sweep);
    }
    return { projects, strict, sweeps };
  } finally {
    api.close();
  }
}
