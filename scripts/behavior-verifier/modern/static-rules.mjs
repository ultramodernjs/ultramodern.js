import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, traverse } from '@babel/core';

/** @import { NodePath, types as t } from '@babel/core' */
/** @typedef {t.CallExpression | t.OptionalCallExpression} Call */
/** @typedef {t.MemberExpression | t.OptionalMemberExpression} Member */

/** @param {string} source */
export function parse(source) {
  const ast = parseSync(source, {
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: ['typescript', 'jsx'] },
  });
  assert(ast !== null, 'Expected a parsed file');
  return ast;
}

const repo = fileURLToPath(new URL('../../../', import.meta.url));
/** @param {t.Node | null | undefined} node */
export function member(node) {
  if (
    node?.type !== 'MemberExpression' &&
    node?.type !== 'OptionalMemberExpression'
  )
    return;
  const { property } = node;
  if (!node.computed && property.type === 'Identifier') return property.name;
  if (node.computed && property.type === 'StringLiteral') return property.value;
  return undefined;
}

/** @param {t.Node} node */
function callName(node) {
  return node.type === 'Identifier' ? node.name : member(node);
}

/** @param {NodePath} p @param {t.Node} node */
function callRoot(p, node) {
  while (true) {
    switch (node.type) {
      case 'MemberExpression':
      case 'OptionalMemberExpression':
        node = node.object;
        break;
      case 'CallExpression':
      case 'OptionalCallExpression':
      case 'NewExpression':
        node = node.callee;
        break;
      case 'TaggedTemplateExpression':
        node = node.tag;
        break;
      default: {
        if (node.type !== 'Identifier') return { name: '' };
        const binding = p.scope.getBinding(node.name)?.path;
        const imported =
          binding !== undefined && binding.isImportSpecifier()
            ? binding.node.imported
            : undefined;
        return {
          name: imported?.type === 'Identifier' ? imported.name : node.name,
          importSource:
            binding?.parent.type === 'ImportDeclaration'
              ? binding.parent.source.value
              : undefined,
        };
      }
    }
  }
}

// A spread without the key preserves the previous value. An unknown spread
// can override it, so only a later explicit property can restore certainty.
/**
 * @param {NodePath | undefined} arg
 * @param {string} key
 * @param {(value: NodePath<t.ObjectProperty['value']>) => unknown} readValue
 * @param {unknown} [previous]
 * @returns {unknown}
 */
export function effectiveProperty(arg, key, readValue, previous, depth = 0) {
  if (arg?.node == null || depth > 10) return;
  const resolved = arg.resolve();
  const { confident, value } = resolved.evaluate();
  if (confident) {
    return value !== null &&
      typeof value === 'object' &&
      Object.hasOwn(value, key)
      ? value[key]
      : previous;
  }
  if (!resolved.isObjectExpression()) return;
  let result = previous;
  for (const prop of resolved.get('properties')) {
    if (prop.isSpreadElement()) {
      result = effectiveProperty(
        prop.get('argument'),
        key,
        readValue,
        result,
        depth + 1,
      );
    } else if (prop.node.computed) {
      result = undefined;
    } else if (propKey(prop.node) === key) {
      result = prop.isObjectProperty()
        ? readValue(prop.get('value'))
        : undefined;
    }
  }
  return result;
}

/** @param {NodePath | undefined} arg @returns {unknown} */
function listenPort(arg) {
  const value = arg?.evaluate().value;
  if (typeof value === 'number' || typeof value === 'string') return value;
  let port = effectiveProperty(arg, 'port', p => p.evaluate().value);
  if (
    arg === undefined ||
    !arg.isIdentifier() ||
    !arg.resolve().isObjectExpression()
  )
    return port;

  // A constant binding can still have mutable properties. Only follow direct
  // assignments in the same statement list, stopping at this listen call.
  const binding = arg.scope.getBinding(arg.node.name);
  if (
    binding === undefined ||
    !binding.path.isVariableDeclarator() ||
    !binding.path.get('init').isObjectExpression()
  )
    return;
  const call = arg.getStatementParent();
  for (const ref of binding.referencePaths) {
    if (ref === arg) continue;
    if (ref.getFunctionParent() !== arg.getFunctionParent()) return;
    if (ref.node.start == null || arg.node.start == null) return;
    if (ref.node.start > arg.node.start) continue;
    const property = ref.parentPath;
    if (
      property == null ||
      !property.isMemberExpression() ||
      property.node.object !== ref.node
    )
      return;
    const key = member(property.node);
    if (key !== undefined && key !== 'port') continue;
    const assignment = property.parentPath;
    if (
      key !== 'port' ||
      assignment == null ||
      !assignment.isAssignmentExpression({
        left: property.node,
        operator: '=',
      }) ||
      call == null ||
      typeof call.key !== 'number' ||
      assignment.parentPath == null ||
      !assignment.parentPath.isExpressionStatement() ||
      typeof assignment.parentPath.key !== 'number' ||
      assignment.parentPath.parentPath !== call.parentPath ||
      assignment.parentPath.key >= call.key
    )
      return;
    port = assignment.get('right').evaluate().value;
  }
  return port;
}

/** @param {string} testFile @param {string | t.File | t.Program} source @param {string} [root] */
export function inspectTest(testFile, source, root = repo) {
  const packages = path.join(root, 'packages') + path.sep;
  /** @type {{line:number, code:string, rule:string}[]} */
  const violations = [];
  /** @param {t.Node} node @param {string} code @param {string} rule */
  function report(node, code, rule) {
    assert(node.loc != null, 'Missing source location');
    violations.push({ line: node.loc.start.line, code, rule });
  }
  /** @param {NodePath | undefined} source */
  function checkImport(source) {
    if (source?.node == null) return;
    const value = source.evaluate().value;
    if (typeof value !== 'string') return;
    const resolved = path.resolve(root, path.dirname(testFile), value);
    if (/^\.\.?\//.test(value) && resolved.startsWith(packages)) {
      report(
        source.node,
        'INTERNAL_COUPLING',
        'package internal relative import',
      );
    } else if (
      /(?:^|\/)packages\/.+\/src(?:\/|$)/.test(resolved) ||
      /^(?![./])(?:@[^/]+\/)?[^/]+\/src(?:\/|$)/.test(value)
    ) {
      report(source.node, 'INTERNAL_COUPLING', 'package source import');
    }
  }

  /** @type {Map<t.Node, {launch?:Call, writes?:boolean}>} */
  const suites = new Map();
  /** @type {WeakMap<t.Node, string>} */
  const roles = new WeakMap();
  /** @param {NodePath<Call>} p @param {string} name @param {string | undefined} importSource */
  function checkRace(p, name, importSource) {
    const { callee } = p.node;
    const method = member(callee);
    const fn = method ?? name;
    const race = /** @param {string} rule */ rule =>
      report(p.node, 'RACE_ANTI_PATTERN', rule);
    if (
      ['sleep', 'setTimeout'].includes(fn) &&
      (callee.type === 'Identifier' ||
        ((callee.type === 'MemberExpression' ||
          callee.type === 'OptionalMemberExpression') &&
          callee.object.type === 'Identifier' &&
          ['globalThis', 'window', 'global', 'timers'].includes(
            callee.object.name,
          )) ||
        /^(?:node:)?timers(?:\/promises)?$/.test(importSource ?? ''))
    )
      race('fixed timing wait');

    const launch = ['launchApp', 'modernServe'].includes(fn);
    if (launch || method === 'listen') {
      const arg = p.get('arguments')[launch ? 1 : 0];
      const port = launch ? arg?.evaluate().value : listenPort(arg);
      if (
        (typeof port === 'number' && Number.isInteger(port) && port > 0) ||
        (typeof port === 'string' && /^[1-9]\d*$/.test(port))
      )
        race('hardcoded port');
    }

    if (['describe', 'beforeAll', 'test', 'it'].includes(name))
      roles.set(p.node, name);
    const server =
      launch || method === 'listen' || fn === 'runModernCommandDev';
    if (
      !server &&
      ![
        'copyFile',
        'copyFileSync',
        'cp',
        'cpSync',
        'writeFile',
        'writeFileSync',
        'outputFile',
        'outputJSON',
        'appendFile',
        'appendFileSync',
        'rename',
        'renameSync',
      ].includes(fn)
    )
      return;
    const owner = p.findParent(q => roles.has(q.node));
    if (owner == null) return;
    const role = roles.get(owner.node) ?? '';
    if (server ? role !== 'beforeAll' : !['test', 'it'].includes(role)) return;
    for (const ancestor of owner.getAncestry()) {
      const suite = ancestor.node;
      if (roles.get(suite) !== 'describe' && !ancestor.isProgram()) continue;
      const state = suites.get(suite) ?? {};
      suites.set(suite, state);
      if (server) {
        state.launch ??= p.node;
        break;
      }
      // Tests inherit beforeAll hooks from every enclosing suite.
      state.writes = true;
    }
  }

  /** @param {NodePath<Call>} p */
  function checkCall(p) {
    const { callee } = p.node;
    const { name, importSource } = callRoot(p, callee);
    checkRace(p, name, importSource);
    const source = p.get('arguments')[0];
    if (
      member(callee) === 'mock' &&
      ['rs', 'rstest', 'jest', 'vi'].includes(name)
    ) {
      const spec = source?.evaluate().value;
      if (typeof spec === 'string' && /^(?:@modern-js\/|\.\.?\/)/.test(spec)) {
        report(p.node, 'INTERNAL_COUPLING', 'internal mock');
      }
    }
    if (callee.type === 'Identifier' && callee.name === 'require')
      checkImport(source);
  }

  /** @param {NodePath<Member>} p */
  function checkMember(p) {
    const modifier = member(p.node);
    if (modifier === undefined || !['skip', 'only', 'todo'].includes(modifier))
      return;
    if (['test', 'it', 'describe'].includes(callRoot(p, p.node.object).name))
      report(p.node, 'FORBIDDEN_TEST_PATTERN', modifier);
  }

  traverse(typeof source === 'string' ? parse(source) : source, {
    CallExpression: checkCall,
    OptionalCallExpression: checkCall,
    MemberExpression: checkMember,
    OptionalMemberExpression: checkMember,
    ImportExpression(p) {
      checkImport(p.get('source'));
    },
    ImportDeclaration(p) {
      checkImport(p.get('source'));
    },
    ExportAllDeclaration(p) {
      checkImport(p.get('source'));
    },
    ExportNamedDeclaration(p) {
      const source = p.get('source');
      if (source.node != null) checkImport(source);
    },
    TSExternalModuleReference(p) {
      checkImport(p.get('expression'));
    },
    TSImportType(p) {
      checkImport(p.get('source'));
    },
    StringLiteral: checkTemporary,
    TemplateElement: checkTemporary,
  });
  /** @param {NodePath<t.StringLiteral | t.TemplateElement>} p */
  function checkTemporary(p) {
    const value =
      p.node.type === 'TemplateElement' ? p.node.value.cooked : p.node.value;
    if (
      typeof value !== 'string' ||
      !/(?:^|[/\\])\.modern-js(?:[/\\]|$)/.test(value)
    )
      return;
    // Allow removal, including paths constructed with path.join/resolve.
    const operation = p.findParent(
      ({ node }) =>
        node.type === 'CallExpression' &&
        !['join', 'resolve'].includes(callName(node.callee) ?? ''),
    );
    const fn =
      operation != null && operation.isCallExpression()
        ? callName(operation.node.callee)
        : undefined;
    if (!['rm', 'rmSync'].includes(fn ?? '')) {
      report(p.node, 'INTERNAL_COUPLING', 'temporary directory');
    }
  }
  for (const { launch, writes } of suites.values())
    if (launch !== undefined && writes === true)
      report(launch, 'RACE_ANTI_PATTERN', 'stateful beforeAll server');
  return violations;
}

/** @param {t.ObjectExpression['properties'][number]} prop */
function propKey(prop) {
  if (prop.type === 'SpreadElement' || prop.computed) return;
  return prop.key.type === 'Identifier'
    ? prop.key.name
    : prop.key.type === 'StringLiteral'
      ? prop.key.value
      : undefined;
}

// Read literal tempDir settings without executing fixture configuration.
/** @param {string} source @param {string} app */
export function configuredTempDirs(source, app) {
  /** @type {Set<string>} */
  const dirs = new Set();
  traverse(parse(source), {
    ObjectProperty({ node }) {
      if (propKey(node) !== 'tempDir') return;
      const value = node.value;
      if (value.type === 'StringLiteral')
        dirs.add(path.resolve(app, value.value));
      else if (
        value.type === 'CallExpression' &&
        ['join', 'resolve'].includes(member(value.callee) ?? '')
      ) {
        const args = value.arguments.map(arg =>
          arg.type === 'StringLiteral'
            ? arg.value
            : arg.type === 'Identifier' && arg.name === '__dirname'
              ? app
              : undefined,
        );
        if (args.every(arg => arg !== undefined)) {
          const dir =
            member(value.callee) === 'join'
              ? path.join(...args)
              : path.resolve(app, ...args);
          dirs.add(path.resolve(app, dir));
        }
      }
    },
  });
  return dirs;
}

/** @param {t.Node | null | undefined} node @returns {t.ObjectExpression | t.CallExpression} */
function configTarget(node) {
  switch (node?.type) {
    case 'ObjectExpression':
      return node;
    case 'CallExpression':
      return node.arguments.length > 0 ? configTarget(node.arguments[0]) : node;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      if (node.body.type !== 'BlockStatement') return configTarget(node.body);
      /** @type {t.ReturnStatement[]} */
      const returns = [];
      traverse(node.body, {
        noScope: true,
        Function(p) {
          p.skip();
        },
        ReturnStatement(p) {
          returns.push(p.node);
        },
      });
      if (
        returns[0] !== undefined &&
        returns.length === 1 &&
        node.body.body.includes(returns[0])
      )
        return configTarget(returns[0].argument);
      break;
    }
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return configTarget(node.expression);
  }
  throw new Error(
    `Cannot merge config: expected an exported config object, config call, or function with one top-level object return (got ${node?.type ?? 'no default export'})`,
  );
}

/** @param {number | null | undefined} offset */
function position(offset) {
  assert(typeof offset === 'number', 'Missing source offset');
  return offset;
}

/** @param {string} source @param {string} fragment */
export function appendConfig(source, fragment) {
  const declaration = parse(source).program.body.find(
    n => n.type === 'ExportDefaultDeclaration',
  )?.declaration;
  const root = configTarget(declaration);
  const patchSource = `({${fragment}})`;
  const statement = parse(patchSource).program.body[0];
  const patch =
    statement?.type === 'ExpressionStatement'
      ? statement.expression
      : undefined;
  assert.equal(
    patch?.type,
    'ObjectExpression',
    'Expected a config property fragment',
  );
  /** @type {{start:number,end:number,text:string}[]} */
  const edits = [];
  /** @param {t.ObjectExpression} target @param {t.ObjectExpression} addition */
  function merge(target, addition) {
    /** @type {Map<string,t.ObjectExpression['properties'][number]>} */
    const existing = new Map();
    for (const prop of target.properties) {
      const key = propKey(prop);
      if (key !== undefined) existing.set(key, prop);
    }
    const added = [];
    for (const prop of addition.properties) {
      const key = propKey(prop);
      const match = key !== undefined ? existing.get(key) : undefined;
      if (
        match?.type === 'ObjectProperty' &&
        prop.type === 'ObjectProperty' &&
        match.value.type === 'ObjectExpression' &&
        prop.value.type === 'ObjectExpression'
      ) {
        merge(match.value, prop.value);
      } else if (
        match?.type === 'ObjectProperty' &&
        !match.shorthand &&
        prop.type === 'ObjectProperty'
      ) {
        const { parenStart } = prop.value.extra ?? {};
        edits.push({
          start: position(match.value.start),
          end: position(match.value.end),
          text: patchSource.slice(
            typeof parenStart === 'number'
              ? parenStart
              : position(prop.value.start),
            position(prop.end),
          ),
        });
      } else if (match !== undefined) {
        edits.push({
          start: position(match.start),
          end: position(match.end),
          text: patchSource.slice(position(prop.start), position(prop.end)),
        });
      } else {
        added.push(patchSource.slice(position(prop.start), position(prop.end)));
      }
    }
    if (added.length === 0) return;
    const last = target.properties.at(-1);
    const end = position(target.end) - 1;
    const suffix =
      last === undefined
        ? ''
        : source
            .slice(position(last.end), end)
            .replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    const comma = last !== undefined && !suffix.includes(',') ? ',' : '';
    edits.push({ start: end, end, text: `${comma}\n${added.join(',\n')}\n` });
  }
  if (root.type === 'CallExpression') {
    const end = position(root.end) - 1;
    edits.push({ start: end, end, text: `{${fragment}\n}` });
  } else merge(root, patch);
  let result = source;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + text + result.slice(end);
  }
  parse(result);
  return result;
}
