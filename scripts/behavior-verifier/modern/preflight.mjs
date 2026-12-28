import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { types as t, traverse } from '@babel/core';
import { validateBinding } from './adapter.mjs';
import { runnerExcludes } from './integration-scan.mjs';
import { rstestCli } from './runner.mjs';
import { appendConfig, inspectTest, member, parse } from './static-rules.mjs';
import { isOutputDir, repo, sharedScripts } from './workspace.mjs';

export {
  formatIntegrationScan,
  scanIntegrationCompatibility,
} from './integration-scan.mjs';

/**
 * @import { NodePath } from '@babel/core'
 * @typedef {NodePath<t.CallExpression> | NodePath<t.OptionalCallExpression>} CallPath
 * @typedef {{ repoRoot: string, testFile: string, testNamePattern: string }} ListRequest
 * @typedef {{ line?: number, variant?: string }} Detail
 * @typedef {Detail & { code: string, message: string }} Check
 * @typedef {{ info: ReturnType<typeof testInfo>, violations: ReturnType<typeof inspectTest> }} Inspection
 */
/** @param {string} file */
const read = file => readFileSync(file, 'utf8');
/** @param {string} file */
const stat = file => statSync(file, { throwIfNoEntry: false });
/**
 * @param {string} dir
 * @param {string} file
 */
const inside = (dir, file) => file === dir || file.startsWith(dir + path.sep);

// Only claim a full title when every enclosing suite has a literal title.
// Collection helpers and parameterized titles are resolved by the runner.
/** @param {CallPath} p */
function registration(p) {
  /** @type {t.Node} */
  let fn = p.node.callee;
  let each = false;
  while (
    t.isMemberExpression(fn) ||
    t.isOptionalMemberExpression(fn) ||
    t.isCallExpression(fn) ||
    t.isOptionalCallExpression(fn) ||
    t.isTaggedTemplateExpression(fn)
  ) {
    if (t.isMemberExpression(fn) || t.isOptionalMemberExpression(fn)) {
      each ||= member(fn) === 'each';
      fn = fn.object;
    } else fn = t.isTaggedTemplateExpression(fn) ? fn.tag : fn.callee;
  }
  if (!t.isIdentifier(fn)) return;
  const binding = p.scope.getBinding(fn.name)?.path.node;
  const name = t.isImportSpecifier(binding)
    ? t.isIdentifier(binding.imported)
      ? binding.imported.name
      : binding.imported.value
    : fn.name;
  if (!['test', 'it', 'describe'].includes(name)) return;
  const arg = p.node.arguments[0];
  let title;
  if (!each && arg?.type === 'StringLiteral') title = arg.value;
  if (!each && arg?.type === 'TemplateLiteral' && arg.expressions.length === 0)
    title = arg.quasis[0]?.value.cooked ?? undefined;
  return { name, title };
}

/** @param {t.File} ast */
function testInfo(ast) {
  /** @type {string[][]} */
  const titles = [];
  /** @type {string[]} */
  const imports = [];
  let dynamic = false;
  /** @param {NodePath | NodePath<null> | undefined} p */
  function addImport(p) {
    if (p?.node == null) return;
    const spec = p.evaluate().value;
    if (typeof spec === 'string' && /^\.\.?\//.test(spec)) imports.push(spec);
  }
  traverse(ast, {
    'ImportDeclaration|ExportAllDeclaration|ExportNamedDeclaration'(p) {
      addImport(p.get('source'));
      if (p.isImportDeclaration() && p.node.specifiers.length === 0)
        dynamic = true;
    },
    ImportExpression(p) {
      addImport(p.get('source'));
    },
    TSExternalModuleReference(p) {
      addImport(p.get('expression'));
    },
    'CallExpression|OptionalCallExpression'(p) {
      const fn = p.node.callee;
      if (t.isIdentifier(fn, { name: 'require' }) || fn.type === 'Import')
        addImport(p.get('arguments')[0]);
      const test = registration(p);
      if (test === undefined) {
        // An imported function invoked at collection time may register cases.
        const owner = p.getFunctionParent();
        const ref =
          t.isMemberExpression(fn) || t.isOptionalMemberExpression(fn)
            ? fn.object
            : fn;
        if (!t.isIdentifier(ref)) return;
        const binding = p.scope.getBinding(ref.name)?.path;
        const init = t.isVariableDeclarator(binding?.node)
          ? binding.node.init
          : undefined;
        const arg =
          (t.isCallExpression(init) || t.isOptionalCallExpression(init)) &&
          t.isIdentifier(init.callee, { name: 'require' })
            ? init.arguments[0]
            : undefined;
        const from = t.isImportDeclaration(binding?.parent)
          ? binding.parent.source.value
          : t.isStringLiteral(arg)
            ? arg.value
            : undefined;
        if (
          (owner === null ||
            (owner.parentPath.isCallExpression() &&
              registration(owner.parentPath)?.name === 'describe')) &&
          typeof from === 'string' &&
          !/^(?:node:|path$|fs$|@rstest\/core$)/.test(from)
        )
          dynamic = true;
        return;
      }
      if (test.title === undefined) {
        dynamic = true;
        return;
      }
      if (test.name === 'describe') {
        // describe('suite', importedRegistrar) has no lexical test calls.
        if (
          !t.isArrowFunctionExpression(p.node.arguments[1]) &&
          !t.isFunctionExpression(p.node.arguments[1])
        )
          dynamic = true;
        return;
      }
      const parts = [test.title];
      for (
        let fn = p.getFunctionParent();
        fn !== null;
        fn = fn.getFunctionParent()
      ) {
        const suite = fn.parentPath.isCallExpression()
          ? registration(fn.parentPath)
          : undefined;
        if (suite?.name !== 'describe' || suite.title === undefined) {
          dynamic = true;
          return;
        }
        parts.unshift(suite.title);
      }
      titles.push(parts);
    },
  });
  return { titles, dynamic, imports };
}

const extensions = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.json',
];
/** @param {string} base */
function resolveImport(base) {
  const stems = [base, path.join(base, 'index')];
  if (/\.[cm]?jsx?$/.test(base)) stems.push(base.replace(/\.[cm]?jsx?$/, ''));
  return stems
    .flatMap(s => [s, ...extensions.map(ext => s + ext)])
    .find(f => stat(f)?.isFile() === true);
}

// Mirror prepare(): the app, tests/utils and shared helpers are copied, not
// sibling fixtures/* apps. The bound test itself gets an explicit fallback copy.
/**
 * @param {string} file
 * @param {string} app
 * @param {string} fixture
 */
function wouldCopy(file, app, fixture) {
  const inApp = inside(app, file);
  const segments = path.relative(inApp ? app : fixture, file).split(path.sep);
  const [first = ''] = segments;
  if (!inApp && first === 'fixtures') return false;
  // createIsolatedTestApp filters only the app's top level. The explicit
  // shared/test helper copies, in contrast, apply their filter recursively.
  if (inApp && !['test', 'tests'].includes(first)) {
    return first !== 'node_modules' && !isOutputDir(path.join(app, first));
  }
  let dir = inApp ? app : fixture;
  for (const part of segments.slice(0, -1)) {
    dir = path.join(dir, part);
    if (part === 'node_modules' || isOutputDir(dir)) return false;
  }
  return true;
}

/**
 * @param {string} root
 * @param {string} fixture
 * @param {string} app
 * @param {string} test
 * @param {Inspection['info']} info
 * @param {(file:string) => Inspection} inspect
 * @param {(code:string, message:string) => void} fail
 */
function checkIsolation(root, fixture, app, test, info, inspect, fail) {
  const utils = path.join(root, 'tests/utils');
  const seen = new Set([test]);
  /** @param {string} file @param {string[]} imports */
  function visit(file, imports) {
    for (const spec of imports) {
      const base = path.resolve(path.dirname(file), spec);
      /** @param {string} message */
      const error = message =>
        fail(
          'PREFLIGHT_ISOLATION',
          `${path.relative(root, file)}: ${spec} (${message})`,
        );
      if (
        sharedScripts.some(script => base === path.join(root, script)) &&
        stat(base)?.isFile() === true
      )
        continue;
      if (!inside(fixture, base) && !inside(utils, base)) {
        error('outside fixtureRoot');
        continue;
      }
      const helper = resolveImport(base);
      if (helper === undefined) {
        error('not found');
        continue;
      }
      // Canonicalize both ends: macOS tmpdir can itself be a symlink.
      const real = realpathSync(helper);
      const shared = inside(utils, helper);
      if (
        !inside(realpathSync(shared ? utils : fixture), real) ||
        (!shared && helper !== test && !wouldCopy(helper, app, fixture))
      ) {
        error('not copied by prepare');
        continue;
      }
      if (seen.has(helper) || shared || !/\.[cm]?[jt]sx?$/.test(helper))
        continue;
      seen.add(helper);
      visit(helper, inspect(helper).info.imports);
    }
  }
  visit(test, info.imports);
}

/** @param {ListRequest} request */
function listMatchingTests({ repoRoot, testFile, testNamePattern }) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'behavior-list-'));
  try {
    const json = path.join(tmp, 'items.json');
    const cwd = path.join(repoRoot, 'tests');
    execFileSync(
      process.execPath,
      [
        rstestCli,
        'list',
        path.relative(cwd, path.resolve(repoRoot, testFile)),
        '--testNamePattern',
        testNamePattern,
        '--json',
        json,
      ],
      { cwd, timeout: 30_000, stdio: 'pipe' },
    );
    const target = realpathSync(path.resolve(repoRoot, testFile));
    /** @type {unknown} */
    const items = JSON.parse(read(json));
    if (!Array.isArray(items)) throw new Error('Expected a list of tests');
    return items.filter(
      /** @param {unknown} item */
      item => {
        if (typeof item !== 'object' || item === null || !('type' in item))
          throw new Error('Invalid test item');
        if (item.type !== 'case') return false;
        if (!('file' in item) || typeof item.file !== 'string')
          throw new Error('Invalid test file');
        return realpathSync(path.resolve(cwd, item.file)) === target;
      },
    ).length;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * @param {readonly {title:string}[]} selectedEntries
 * @param {Record<string, unknown>} bindings
 * @param {{repoRoot?:string, listTests?:(request:ListRequest)=>unknown}} options
 */
export async function preflightBindings(
  selectedEntries,
  bindings,
  { repoRoot = repo, listTests = listMatchingTests } = {},
) {
  const root = path.resolve(repoRoot);
  const failures = [];
  /** @type {Map<string, Inspection>} */
  const cache = new Map();
  /** @type {ReturnType<typeof runnerExcludes> | undefined} */
  let excluded;
  /** @param {string} file */
  function inspect(file) {
    const cached = cache.get(file);
    if (cached !== undefined) return cached;
    const ast = parse(read(file));
    if (ast == null) throw new Error('Expected parsed test file');
    const result = {
      violations: inspectTest(file, ast, root),
      info: testInfo(ast),
    };
    cache.set(file, result);
    return result;
  }
  for (const { title: behavior } of selectedEntries) {
    const binding = bindings[behavior];
    const input =
      typeof binding === 'object' && binding !== null && 'modern' in binding
        ? binding.modern
        : undefined;
    const testFile =
      typeof input === 'object' &&
      input !== null &&
      'testFile' in input &&
      typeof input.testFile === 'string'
        ? input.testFile
        : null;
    /** @type {Check[]} */
    const checks = [];
    /** @param {string} code @param {string} message @param {Detail} [extra] */
    const fail = (code, message, extra) =>
      checks.push({ code, message, ...extra });
    /** @template T
     * @param {string} code @param {() => T} fn @param {Detail} [extra] */
    const attempt = (code, fn, extra) => {
      try {
        return fn();
      } catch (error) {
        fail(
          code,
          error instanceof Error ? error.message : String(error),
          extra,
        );
        return undefined;
      }
    };
    const validated = attempt('PREFLIGHT_SCHEMA', () => {
      validateBinding(binding);
      return binding;
    });
    if (validated !== undefined) {
      const { modern, control, matrix = [] } = validated;
      const { testFile } = modern;
      const test = path.resolve(root, testFile);
      const app = path.resolve(root, modern.appDir);
      const fixture = path.resolve(root, modern.fixtureRoot ?? modern.appDir);
      const config = path.join(app, modern.configFile ?? 'modern.config.ts');
      /** @param {string} file @param {boolean} [dir] */
      const pathCheck = (file, dir = false) => {
        if ((dir ? stat(file)?.isDirectory() : stat(file)?.isFile()) === true)
          return true;
        fail(
          'PREFLIGHT_PATH',
          `Expected ${dir ? 'directory' : 'file'}: ${path.relative(root, file)}`,
        );
        return false;
      };
      pathCheck(app, true);
      if (fixture !== app) pathCheck(fixture, true);
      const contained =
        fixture.startsWith(path.join(root, 'tests') + path.sep) &&
        inside(fixture, app) &&
        inside(fixture, test);
      if (!contained)
        fail(
          'PREFLIGHT_ISOLATION',
          'Expected app and test inside a fixture under tests/',
        );
      attempt('PREFLIGHT_RUNNER_CONFIG', () => {
        excluded ??= runnerExcludes(root);
        const pattern = excluded(test);
        if (typeof pattern === 'string' && pattern.length > 0)
          fail(
            'PREFLIGHT_RUNNER_EXCLUDED',
            `Framework runner excludes ${pattern}`,
          );
      });
      const parsed = pathCheck(test)
        ? attempt('PREFLIGHT_PARSE', () => inspect(test))
        : undefined;
      if (parsed !== undefined) {
        for (const { code, rule, line } of parsed.violations)
          fail(code, rule, { line });
        if (contained)
          attempt('PREFLIGHT_ISOLATION', () =>
            checkIsolation(
              root,
              fixture,
              app,
              test,
              parsed.info,
              inspect,
              fail,
            ),
          );
      }
      if (modern.configFile !== undefined || matrix.length > 0)
        pathCheck(config);
      if (control.type === 'configReplace' || control.type === 'removeFile') {
        const target =
          control.file !== undefined ? path.join(app, control.file) : config;
        if (pathCheck(target) && control.type === 'configReplace')
          attempt('PREFLIGHT_CONTROL', () => {
            const count = read(target).split(control.from).length - 1;
            if (count !== 1)
              fail(
                'PREFLIGHT_CONTROL',
                `Expected control.from exactly once in ${path.relative(root, target)}, found ${count}`,
              );
          });
      }
      for (const entry of matrix)
        attempt(
          'PREFLIGHT_MATRIX',
          () => appendConfig(read(config), entry.configAppend),
          { variant: entry.name },
        );
      const { testNamePattern } = modern;
      if (
        parsed !== undefined &&
        testNamePattern !== undefined &&
        checks.length === 0
      ) {
        const regex = new RegExp(testNamePattern);
        const separator = testNamePattern.includes('>') ? ' > ' : ' ';
        if (
          !parsed.info.titles.some(parts => regex.test(parts.join(separator)))
        ) {
          try {
            // listTests returns filtered cases (or their count). An empty
            // array is truthy but is never evidence of a matching test.
            const matches = parsed.info.dynamic
              ? await listTests({ repoRoot: root, testFile, testNamePattern })
              : 0;
            const count = Array.isArray(matches) ? matches.length : matches;
            if (
              typeof count !== 'number' ||
              !Number.isSafeInteger(count) ||
              count < 0
            )
              throw new Error('Expected a count or list of matching tests');
            if (count === 0)
              fail(
                'PREFLIGHT_NO_MATCHING_TEST',
                `No test matches ${testNamePattern}`,
              );
          } catch (error) {
            fail(
              'PREFLIGHT_LIST_FAILED',
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      }
    }
    if (checks.length > 0) failures.push({ behavior, testFile, checks });
  }
  return {
    ok: failures.length === 0,
    checked: selectedEntries.length,
    failures,
  };
}

/** @param {Awaited<ReturnType<typeof preflightBindings>>} result */
export function formatPreflight(result) {
  return [
    `Gate 0 ${result.ok ? 'PASS' : 'FAIL'}: ${result.checked} bindings checked, ${result.failures.length} failed`,
    ...result.failures.flatMap(f => [
      `${f.behavior} (${f.testFile})`,
      ...f.checks.map(
        c =>
          `  ${c.code}: ${c.message}${c.variant !== undefined ? ` [${c.variant}]` : ''}${c.line !== undefined ? ` (line ${c.line})` : ''}`,
      ),
    ]),
  ].join('\n');
}
