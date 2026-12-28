import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { API } from 'tsrs/sync';
import template from '../../packages/toolkit/ultramodern-create/templates/tsconfig.base.json' with {
  type: 'json',
};

export type Project = {
  name: string;
  directory: string;
  config: object;
  roots?: string[];
};

// The config and source inventories are independent. In particular a JS file
// can be listed by a project without ever receiving a semantic diagnostic.
export function inventory(tracked: string[]) {
  const configs = tracked.filter(f => /(^|\/)tsconfig[^/]*\.json$/iu.test(f));
  const octane = tracked.filter(f => f.endsWith('.tsrx'));
  const sources = tracked.filter(f => /\.[cm]?[jt]sx?$/iu.test(f));
  if (!configs.length || !sources.length || !octane.length)
    throw new Error('Empty typecheck inventory');
  // Avoid sharing ambient declarations between unrelated packages/fixtures.
  const boundaries = new Set(
    [...configs, ...tracked.filter(f => f.endsWith('/package.json'))].map(f =>
      dirname(f),
    ),
  );
  function owner(file: string) {
    let folder = dirname(file);
    while (folder !== '.' && !boundaries.has(folder) && dirname(folder) !== '.')
      folder = dirname(folder);
    return folder;
  }
  return { configs, octane, sources, groups: Map.groupBy(sources, owner) };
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

function expandedPlugins() {
  const plugin = template.compilerOptions.plugins[0];
  if (plugin?.diagnosticSeverity.floatingEffect !== 'error')
    throw new Error('Missing strict Effect policy');
  const diagnosticSeverity: Record<string, string> = {
    ...plugin.diagnosticSeverity,
  };
  const schema = JSON.parse(
    readFileSync('node_modules/@effect/tsgo/schema.json', 'utf8'),
  );
  const rules: Record<string, { default: string }> =
    schema.definitions.effectLanguageServicePluginDiagnosticSeverityDefinition
      .properties;
  for (const [rule, severity] of Object.entries(rules)) {
    if (rule === 'preferSchemaOverJson') continue; // replaced by globalJson and globalJsonInEffect
    // Also request diagnostics disabled by default, without replacing an
    // explicit project severity or making suggestions fail the compiler.
    diagnosticSeverity[rule] ??=
      severity.default === 'off' ? 'message' : severity.default;
  }
  return [{ ...plugin, diagnosticSeverity }];
}

export function plan(files: ReturnType<typeof inventory>, executable: string) {
  const projects: Project[] = [];
  const strict: Project[] = [];
  const plugins = expandedPlugins();
  const api = new API({ tsserverPath: executable, cwd: process.cwd() });
  try {
    for (const file of files.configs) {
      const { config, error } = api.readConfigFile(resolve(file));
      if (error || !config || typeof config !== 'object')
        throw new Error(`Cannot read ${file}: ${JSON.stringify(error)}`);
      // TypeScript does not inherit references through extends. Keep the
      // overlay next to the authored config so relative paths retain meaning.
      const inherited = {
        extends: `./${basename(file)}`,
        ...('references' in config ? { references: config.references } : {}),
      };
      const directory = dirname(file);
      projects.push({
        name: `project/${file}`,
        directory,
        config: {
          ...inherited,
          compilerOptions: {
            noEmit: true,
            plugins: template.compilerOptions.plugins,
          },
        },
      });
      strict.push({
        name: `strict/${file}`,
        directory,
        config: {
          ...inherited,
          compilerOptions: { ...strictOptions, plugins },
        },
      });
    }
  } finally {
    api.close();
  }

  const node = realpathSync(
    'packages/server/bff-effect/node_modules/@types/node/index.d.ts',
  );
  const rstest = realpathSync('node_modules/@rstest/core/globals.d.ts');
  const sweeps: Project[] = [];
  for (const [owner, roots] of files.groups) {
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
      rootDir: '.',
      types: [],
      experimentalDecorators: true,
      plugins,
    };
    const test = roots.some(file =>
      /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\./u.test(file),
    );
    const config = {
      compilerOptions,
      files: [node, ...(test ? [rstest] : []), ...roots],
      include: [],
    };
    sweeps.push({ name: `sweep/${owner}`, directory: '.', config, roots });
  }
  return { projects, strict, sweeps };
}
