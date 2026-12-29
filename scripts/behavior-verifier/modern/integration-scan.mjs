import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { traverse } from '@babel/core';
import {
  effectiveProperty,
  inspectTest,
  member,
  parse,
} from './static-rules.mjs';
import { loadSuite } from './suite-paths.mjs';

/** @import { types as t, NodePath, Scope } from '@babel/core' */
/** @typedef {(code: string, node: t.Node, message?: string) => void} Report */
/** @typedef {{code: string, file: string, line?: number | undefined, message?: string}} Finding */
/** @typedef {{directory: string, apps: string[], supportedEdge: Finding[], redlineE2eFix: Finding[]}} Directory */
/** @typedef {'supportedEdge' | 'redlineE2eFix'} Category */
/** @typedef {ReturnType<Scope['getBinding']> | string} Browser */

/** @param {string} name */
const output = name =>
  name.startsWith('dist') ||
  ['node_modules', '.output', '.vercel'].includes(name);
/** @param {string} dir */
const entries = dir =>
  readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
const configFile = /^modern.*\.config\.(?:\w+\.)?[cm]?[jt]sx?$/;
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** @param {string} dir @param {string[]} files @param {Set<string>} apps */
function inventory(dir, files, apps) {
  for (const e of entries(dir)) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (output(e.name) || e.name.startsWith('.isolated-')) continue;
      if (path.basename(dir) === 'fixtures') apps.add(file);
      inventory(file, files, apps);
    } else if (
      e.isFile() &&
      (configFile.test(e.name) || testFile.test(e.name))
    ) {
      files.push(file);
      if (configFile.test(e.name)) apps.add(dir);
    }
  }
}

/** @param {t.File} ast @param {Report} add */
function configEdges(ast, add) {
  traverse(ast, {
    ExportDefaultDeclaration({ node }) {
      /** @type {t.Node} */
      let body = node.declaration;
      while (body.type === 'CallExpression') {
        /** @type {t.Node | undefined} */
        const first = body.arguments[0];
        if (first === undefined) {
          add('ZERO_ARG_CONFIG', body);
          return;
        }
        body = first;
      }
      if (
        [
          'FunctionDeclaration',
          'FunctionExpression',
          'ArrowFunctionExpression',
        ].includes(body.type)
      )
        add('FUNCTION_CONFIG', body);
    },
    'ObjectProperty|ObjectMethod'(p) {
      const { key: property } = p.node;
      const key =
        property.type === 'Identifier'
          ? property.name
          : property.type === 'StringLiteral'
            ? property.value
            : undefined;
      if (key === undefined) return;
      const parent = p.parentPath.parentPath?.node;
      if (['distPath', 'tempDir'].includes(key)) add(key, p.node);
      if (
        ['rspack', 'bundlerChain'].includes(key) &&
        parent?.type === 'ObjectProperty' &&
        parent.key.type === 'Identifier' &&
        parent.key.name === 'tools'
      )
        add(`tools.${key}`, p.node);
    },
  });
}

// Resolve the simple literal paths actually passed to the lifecycle helpers.
// Multiple configs in the same directory, or many unrelated tests sharing one
// fixtureRoot, do not by themselves constitute a cross-project test.
/** @param {NodePath | NodePath<null> | undefined} p @param {string} dir @returns {string | undefined} */
function appArgument(p, dir, depth = 0) {
  if (p?.node == null || depth > 5) return;
  if (p.isIdentifier()) {
    if (p.node.name === '__dirname') return dir;
    const binding = p.scope.getBinding(p.node.name);
    if (binding?.constant === true && binding.path.isVariableDeclarator())
      return appArgument(binding.path.get('init'), dir, depth + 1);
    return;
  }
  if (!p.isCallExpression()) return;
  if (p.node.callee.type === 'Identifier') {
    const binding = p.scope.getBinding(p.node.callee.name)?.path;
    if (
      binding?.isImportSpecifier() !== true ||
      binding.node.importKind === 'type' ||
      binding.node.imported.type !== 'Identifier' ||
      binding.node.imported.name !== 'resolveTestApp' ||
      binding.parent.type !== 'ImportDeclaration' ||
      binding.parent.importKind === 'type'
    )
      return;
    const source = binding.parent.source.value;
    const owner = path.resolve(dir, source.replace(/\.js$/u, ''));
    const tests = path.resolve(owner, '../..');
    const [base, fixture] = p.node.arguments;
    if (
      !source.startsWith('.') ||
      path.basename(tests) !== 'tests' ||
      owner !== path.join(tests, 'utils', 'modernTestUtils') ||
      !dir.startsWith(path.join(tests, 'integration') + path.sep) ||
      path.basename(dir) !== 'tests' ||
      base?.type !== 'Identifier' ||
      base.name !== '__dirname' ||
      p.scope.hasBinding('__dirname') ||
      p.node.arguments.length > 2
    )
      return;
    const suite = path.dirname(dir);
    if (fixture === undefined) return suite;
    if (
      fixture.type === 'StringLiteral' &&
      /^[a-zA-Z0-9][\w-]*$/u.test(fixture.value)
    )
      return path.join(suite, 'fixtures', fixture.value);
    return;
  }
  const method = member(p.node.callee);
  if (method !== 'join' && method !== 'resolve') return;
  const [base, ...rest] = p.get('arguments');
  const root = appArgument(base, dir, depth + 1);
  if (
    root === undefined ||
    root === '' ||
    !rest.every(arg => arg.isStringLiteral())
  )
    return;
  return path[method](root, ...rest.map(arg => arg.node.value));
}

const incidentalCalls = new Set([
  'path',
  'console',
  'logger',
  'expect',
  'assert',
  'JSON',
  'describe',
  'test',
  'it',
]);

/** @param {string} file @param {string} app */
export function referencesApp(file, app) {
  let found = false;
  const dir = path.dirname(file);
  traverse(parse(readFileSync(file, 'utf8')), {
    'CallExpression|OptionalCallExpression'(p) {
      /** @type {t.Node} */
      let callee = p.node.callee;
      for (;;) {
        if (
          callee.type === 'MemberExpression' ||
          callee.type === 'OptionalMemberExpression'
        )
          callee = callee.object;
        else if (
          callee.type === 'CallExpression' ||
          callee.type === 'OptionalCallExpression' ||
          callee.type === 'NewExpression'
        )
          callee = callee.callee;
        else break;
      }
      if (callee.type === 'Identifier' && incidentalCalls.has(callee.name))
        return;
      if (
        p.get('arguments').some(arg => {
          if (appArgument(arg, dir) === app) return true;
          return (
            arg.resolve().isObjectExpression() &&
            effectiveProperty(arg, 'cwd', value => appArgument(value, dir)) ===
              app
          );
        })
      ) {
        found = true;
        p.stop();
      }
    },
  });
  return found;
}

/** @param {t.File} ast @param {string} file @param {Set<string>} apps @param {Report} edge @param {Report} redline */
function testPatterns(ast, file, apps, edge, redline) {
  /** @type {[Browser, t.Node][]} */
  const launched = [];
  /** @type {Set<Browser>} */
  const closed = new Set();
  /** @type {Map<t.Node, Set<string>>} */
  const used = new Map();
  traverse(ast, {
    ImportDeclaration({ node }) {
      const spec = node.source.value;
      if (!spec.startsWith('.')) return;
      const target = path.resolve(path.dirname(file), spec);
      if (
        [...apps].some(
          app =>
            file.startsWith(app + path.sep) &&
            !target.startsWith(app + path.sep) &&
            !target.includes(`${path.sep}tests${path.sep}utils${path.sep}`),
        )
      )
        edge('SHARED_FIXTURE_HELPER', node);
    },
    'CallExpression|OptionalCallExpression'(p) {
      const { callee } = p.node;
      const method = member(callee);
      /** @param {t.Node | undefined} id @returns {Browser} */
      const binding = id =>
        id?.type === 'Identifier'
          ? (p.scope.getBinding(id.name) ?? id.name)
          : undefined;
      const object =
        callee.type === 'MemberExpression' ||
        callee.type === 'OptionalMemberExpression'
          ? callee.object
          : undefined;
      const name = callee.type === 'Identifier' ? callee.name : undefined;
      const receiver = object?.type === 'Identifier' ? object.name : name;
      const parent =
        receiver === undefined
          ? undefined
          : p.scope.getBinding(receiver)?.path.parent;
      const puppeteer =
        parent?.type === 'ImportDeclaration' &&
        parent.source.value === 'puppeteer';
      if (
        (method === 'launch' && (puppeteer || receiver === 'puppeteer')) ||
        (puppeteer && name === 'launch')
      ) {
        const assignment = p.findParent(
          parent => !parent.isAwaitExpression() && !parent.isTSAsExpression(),
        );
        const target = assignment?.node;
        launched.push([
          binding(
            target?.type === 'VariableDeclarator'
              ? target.id
              : target?.type === 'AssignmentExpression'
                ? target.left
                : undefined,
          ),
          p.node,
        ]);
      }
      if (method === 'close') closed.add(binding(object));
      if (
        name !== undefined &&
        ['launchApp', 'modernServe', 'modernBuild'].includes(name)
      ) {
        const app = appArgument(p.get('arguments')[0], path.dirname(file));
        if (app !== undefined && apps.has(app)) {
          const owner = p.getFunctionParent()?.node ?? ast.program;
          const projects = used.get(owner);
          if (projects === undefined) used.set(owner, new Set([app]));
          else projects.add(app);
        }
      }
    },
  });
  for (const [browser, node] of launched)
    if (browser === undefined || !closed.has(browser))
      redline('BROWSER_NOT_CLOSED', node);
  for (const [node, projects] of used)
    if (projects.size > 1)
      redline(
        'MULTI_APP',
        node,
        [...projects].map(app => path.basename(app)).join(', '),
      );
}

// The framework runner intentionally excludes separate runner projects. A
// syntactically valid test there is still not a bindable E2E target.
/** @param {string} repoRoot @returns {(file: string) => string | undefined} */
export function runnerExcludes(repoRoot) {
  const config = path.join(repoRoot, 'tests/rstest.config.mts');
  if (!existsSync(config)) return () => undefined;
  const ast = parse(readFileSync(config, 'utf8'));
  /** @type {string[]} */
  const patterns = [];
  traverse(ast, {
    ObjectProperty(property) {
      const { key } = property.node;
      if (
        !(key.type === 'Identifier' && key.name === 'exclude') &&
        !(key.type === 'StringLiteral' && key.value === 'exclude')
      )
        return;
      // resolveFrameworkFiles returns the common exclusions by shorthand.
      // Only unconditional literals apply across all suites and platforms.
      const value = property.get('value').resolve();
      if (!value.isArrayExpression()) return;
      for (const entry of value.node.elements)
        if (entry?.type === 'StringLiteral') patterns.push(entry.value);
    },
  });
  return file =>
    patterns.find(pattern =>
      path.matchesGlob(path.relative(path.dirname(config), file), pattern),
    );
}

/** @param {string} repoRoot @param {{suite?: string, cwd?: string}} [options] */
export function scanIntegrationCompatibility(repoRoot, options = {}) {
  const { behaviors, bindings } = loadSuite({ ...options, repoRoot });
  const root = path.resolve(repoRoot, 'tests/integration');
  /** @param {string} file */
  const relative = file => path.relative(root, file);
  const excluded = runnerExcludes(repoRoot);
  const coverage = Object.entries(bindings).map(([behavior, { modern }]) => ({
    behavior,
    app: relative(path.resolve(repoRoot, modern.appDir)),
  }));
  const unboundBehaviors = [...behaviors.keys()].filter(
    title => !Object.hasOwn(bindings, title),
  );
  /** @type {{emptyShellDirs: string[], ready: Directory[], supportedEdge: Directory[], redlineE2eFix: Directory[], boundCoverage: {bound: Record<string, typeof coverage>, unbound: string[], behaviors: number, unboundBehaviors: string[]}, summary: {directories: number, active: number, configs: number, tests: number}}} */
  const result = {
    emptyShellDirs: [],
    ready: [],
    supportedEdge: [],
    redlineE2eFix: [],
    boundCoverage: {
      bound: {},
      unbound: [],
      behaviors: coverage.length,
      unboundBehaviors,
    },
    summary: { directories: 0, active: 0, configs: 0, tests: 0 },
  };
  for (const e of entries(root).filter(e => e.isDirectory())) {
    const dir = path.join(root, e.name);
    result.summary.directories++;
    if (entries(dir).every(item => item.isDirectory() && output(item.name))) {
      result.emptyShellDirs.push(e.name);
      continue;
    }
    result.summary.active++;
    /** @type {Set<string>} */
    const apps = new Set();
    /** @type {string[]} */
    const files = [];
    inventory(dir, files, apps);
    /** @type {Directory} */
    const item = {
      directory: e.name,
      apps: [...apps].map(relative).sort(),
      supportedEdge: [],
      redlineE2eFix: [],
    };
    for (const app of apps) {
      if (app !== dir && !existsSync(path.join(app, 'node_modules')))
        item.supportedEdge.push({
          code: 'MISSING_SUBFIXTURE_MODULES',
          file: relative(app),
        });
      const parent = path.dirname(app);
      const hostRoot =
        path.basename(parent) === 'fixtures' ? path.dirname(parent) : parent;
      if (
        app !== dir &&
        files.some(
          f =>
            testFile.test(f) &&
            [
              hostRoot,
              path.join(hostRoot, 'test'),
              path.join(hostRoot, 'tests'),
            ].includes(path.dirname(f)),
        )
      )
        item.supportedEdge.push({
          code: 'SHARED_FIXTURE_ROOT',
          file: relative(app),
        });
    }
    for (const file of files) {
      const test = testFile.test(file);
      result.summary[test ? 'tests' : 'configs']++;
      /** @type {(group: Category) => Report} */
      const add = group => (code, node, message) =>
        item[group].push({
          code,
          file: relative(file),
          line: node.loc?.start.line,
          ...(message !== undefined && message !== '' && { message }),
        });
      const edge = add('supportedEdge');
      const redline = add('redlineE2eFix');
      try {
        const ast = parse(readFileSync(file, 'utf8'));
        for (const { code, rule, line } of inspectTest(file, ast, repoRoot))
          if (code === 'INTERNAL_COUPLING' || code === 'FORBIDDEN_TEST_PATTERN')
            item.redlineE2eFix.push({
              code,
              file: relative(file),
              line,
              message: rule,
            });
        if (test) {
          const pattern = excluded(file);
          if (pattern !== undefined && pattern !== '')
            redline(
              'RUNNER_EXCLUDED',
              ast.program,
              `Not a framework E2E: ${pattern}`,
            );
          testPatterns(ast, file, apps, edge, redline);
        } else configEdges(ast, edge);
      } catch (error) {
        item.redlineE2eFix.push({
          code: 'SCAN_FAILED',
          file: relative(file),
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const bound = coverage.filter(c => c.app.split(path.sep)[0] === e.name);
    if (bound.length > 0) result.boundCoverage.bound[e.name] = bound;
    else result.boundCoverage.unbound.push(e.name);
    const group =
      item.redlineE2eFix.length > 0
        ? 'redlineE2eFix'
        : item.supportedEdge.length > 0
          ? 'supportedEdge'
          : 'ready';
    result[group].push(item);
  }
  return result;
}

/** @param {ReturnType<typeof scanIntegrationCompatibility>} r */
export function formatIntegrationScan(r) {
  const { directories, active, configs, tests } = r.summary;
  const { bound, unbound, behaviors } = r.boundCoverage;
  /** @type {(Category | "ready")[]} */
  const groups = ['ready', 'supportedEdge', 'redlineE2eFix'];
  const lines = [
    `Integration scan: ${directories} directories, ${active} active, ${r.emptyShellDirs.length} empty shells`,
    `${configs} configs, ${tests} test files. ${Object.keys(bound).length} bound directories (${behaviors} behaviors), ${unbound.length} unbound.`,
    `Bound: ${
      Object.entries(bound)
        .map(([dir, cases]) => `${dir} (${cases.length})`)
        .join(', ') || 'none'
    }`,
    ...(r.boundCoverage.unboundBehaviors.length > 0
      ? [`Unbound behaviors: ${r.boundCoverage.unboundBehaviors.join(', ')}`]
      : []),
    `Empty shells: ${r.emptyShellDirs.join(', ') || 'none'}`,
    '',
    '| Classification | Directories | Findings |',
    '| --- | --- | --- |',
  ];
  for (const group of groups) {
    /** @type {Map<string, string[]>} */
    const byReason = new Map();
    for (const item of r[group]) {
      const reasons =
        [
          ...new Set(
            (group === 'ready' ? [] : item[group]).map(f =>
              f.message !== undefined &&
              f.message !== '' &&
              f.code === 'INTERNAL_COUPLING'
                ? f.message
                : f.code,
            ),
          ),
        ]
          .sort()
          .join(', ') || '—';
      const directories = byReason.get(reasons);
      if (directories === undefined) byReason.set(reasons, [item.directory]);
      else directories.push(item.directory);
    }
    for (const [reasons, dirs] of byReason)
      lines.push(
        `| ${group} (${r[group].length}) | ${dirs.join(', ')} | ${reasons} |`,
      );
  }
  return lines.join('\n');
}
