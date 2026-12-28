import { posix } from 'node:path';
import { parseSync, types } from '@babel/core';
import { defaultRules, matches } from './rules.mjs';

/** @typedef {import('@babel/core').types.Node} Node */
/** @typedef {import('@babel/core').types.Comment} Comment */
/** @typedef {import('./git.mjs').HunkRanges} Hunks */

/** @param {string} code @param {string} path */
function parse(code, path) {
  const ast = parseSync(code, {
    filename: path,
    babelrc: false,
    configFile: false,
    sourceType: 'unambiguous',
    parserOpts: {
      plugins:
        /\.[jt]sx?$/.test(path) && !path.endsWith('.ts')
          ? ['decorators-legacy', 'typescript', 'jsx']
          : ['decorators-legacy', 'typescript'],
    },
  });
  if (ast === null) throw new Error(`Babel ignored ${path}`);
  return ast;
}
/** @param {Node | Comment} node */
function location(node) {
  if (node.loc == null) throw new Error(`Missing location for ${node.type}`);
  return node.loc;
}
/** @param {Hunks['after']} ranges @param {number} start */
const touches = (ranges, start, end = start) =>
  ranges.some(([a, b]) => a <= end && start <= b);

/** @param {string} text */
export function prebundled(text) {
  /** @type {Set<string>} */
  const names = new Set();
  types.traverseFast(parse(text, 'constant.ts'), n => {
    if (
      n.type !== 'ObjectProperty' ||
      identifier(n.key) !== 'dependencies' ||
      n.value.type !== 'ArrayExpression'
    )
      return;
    for (const item of n.value.elements) {
      const entry =
        item?.type === 'ObjectExpression'
          ? item.properties.find(
              p => 'key' in p && identifier(p.key) === 'name',
            )
          : undefined;
      const value = entry?.type === 'ObjectProperty' ? entry.value : item;
      if (value != null && 'value' in value && typeof value.value === 'string')
        names.add(value.value);
    }
  });
  return names;
}

/** @param {Node | null | undefined} n */
const identifier = n => (n?.type === 'Identifier' ? n.name : undefined);
/** @param {Node | null | undefined} n */
const literal = n => (n?.type === 'StringLiteral' ? n.value : undefined);
/** @param {Node | null | undefined} n */
const required = n =>
  n?.type === 'CallExpression' && identifier(n.callee) === 'require'
    ? literal(n.arguments[0])
    : undefined;
/** @param {Node} n */
const member = n =>
  n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression';
/** @param {Node} n */
const property = n =>
  !member(n)
    ? undefined
    : n.computed
      ? literal(n.property)
      : identifier(n.property);
// Keep blob line numbers for literal commands in executable positions.
/** @param {string} text @param {string} path */
export function commandLiterals(text, path, config = defaultRules) {
  /** @type {{cmd:string,line:number}[]} */
  const result = [];
  if (matches(path, config.paths.packageFiles)) {
    try {
      JSON.parse(text);
    } catch {
      return result;
    }
    const statement = parse(`(${text})`, 'manifest.js').program.body[0];
    if (
      statement?.type !== 'ExpressionStatement' ||
      statement.expression.type !== 'ObjectExpression'
    )
      return result;
    const scripts = statement.expression.properties.find(
      p => p.type === 'ObjectProperty' && literal(p.key) === 'scripts',
    );
    if (
      scripts?.type !== 'ObjectProperty' ||
      scripts.value.type !== 'ObjectExpression'
    )
      return result;
    for (const p of scripts.value.properties) {
      if (p.type !== 'ObjectProperty') continue;
      const cmd = literal(p.value);
      if (cmd !== undefined && cmd !== '')
        result.push({ cmd, line: location(p.value).start.line });
    }
  } else {
    types.traverseFast(parse(text, path), n => {
      let value;
      if (n.type === 'CallExpression') {
        const name = identifier(n.callee) ?? property(n.callee);
        if (
          name !== undefined &&
          config.detectors.commandRunners.includes(name)
        )
          value = n.arguments[0];
      }
      if (
        n.type === 'TaggedTemplateExpression' &&
        n.tag.type === 'Identifier' &&
        config.detectors.commandTags.includes(n.tag.name)
      )
        value = n.quasi;
      if (value === undefined) return;
      const cmd =
        value.type === 'TemplateLiteral' && value.expressions.length === 0
          ? value.quasis[0]?.value.cooked
          : literal(value);
      if (cmd != null && cmd !== '')
        result.push({ cmd, line: location(value).start.line });
    });
  }
  return result;
}
/** @param {string} text @param {string} path @param {Hunks['after']} ranges */
export function inspectCode(text, path, ranges, config = defaultRules) {
  const detectors = config.detectors;
  /** @param {string | undefined} name */
  const fsModule = name =>
    name !== undefined && detectors.fsModules.includes(name);
  /** @param {string | undefined} name */
  const childModule = name =>
    name !== undefined && detectors.childModules.includes(name);
  /** @param {string | undefined} name */
  const writeOp = name =>
    name !== undefined &&
    detectors.fsWritePrefixes.some(prefix => name.startsWith(prefix));
  const dangerComment = new RegExp(detectors.dangerCommentsRegex);
  const ast = parse(text, path);
  /** @type {Set<number>} */
  const assertions = new Set();
  /** @type {string[]} */
  const skips = [];
  /** @type {(string | undefined)[]} */
  const dangers = [];
  /** @type {string[]} */
  const imports = [];
  const symbols = [],
    typeSymbols = [];
  /** @type {Set<string | undefined>} */
  const fsNames = new Set(detectors.fsModules);
  /** @type {Set<string | undefined>} */
  const methods = new Set();
  /** @type {Set<string | undefined>} */
  const childNames = new Set();
  /** @type {Set<string | undefined>} */
  const childCalls = new Set();
  /** @type {string[]} */
  const assertionCalls = [];
  /** @param {Node | Comment} n */
  const changed = n =>
    touches(ranges, location(n).start.line, location(n).end.line);
  types.traverseFast(ast, n => {
    const source =
      'source' in n
        ? literal(n.source)
        : n.type === 'VariableDeclarator'
          ? required(n.init)
          : undefined;
    const child = childModule(source),
      fs = fsModule(source);
    if (!child && !fs) return;
    if ('specifiers' in n && n.specifiers != null)
      for (const s of n.specifiers) {
        if (!('local' in s))
          throw new TypeError(
            "Cannot read properties of undefined (reading 'name')",
          );
        const local = identifier(s.local);
        if (child)
          (s.type === 'ImportSpecifier' ? childCalls : childNames).add(local);
        if (!fs) continue;
        if (
          s.type !== 'ImportSpecifier' ||
          identifier(s.imported) === 'promises'
        )
          fsNames.add(local);
        if (s.type === 'ImportSpecifier' && writeOp(identifier(s.imported)))
          methods.add(local);
      }
    if (n.type !== 'VariableDeclarator') return;
    if (n.id.type === 'Identifier') {
      if (child) childNames.add(n.id.name);
      if (fs) fsNames.add(n.id.name);
    }
    if (n.id.type === 'ObjectPattern')
      for (const p of n.id.properties) {
        if (p.type !== 'ObjectProperty') {
          if (child)
            throw new TypeError(
              "Cannot read properties of undefined (reading 'name')",
            );
          continue;
        }
        if (child) childCalls.add(identifier(p.value));
        if (fs && writeOp(identifier(p.key))) methods.add(identifier(p.value));
      }
  });
  /** @param {Node} n @returns {boolean} */
  function fromFs(n) {
    return (
      fsNames.has(identifier(n)) ||
      fsModule(required(n)) ||
      (member(n) && property(n) === 'promises' && fromFs(n.object))
    );
  }
  types.traverseFast(ast, n => {
    if (
      n.type === 'ImportDeclaration' &&
      n.importKind !== 'type' &&
      (n.specifiers.length === 0 ||
        n.specifiers.some(
          s => s.type !== 'ImportSpecifier' || s.importKind !== 'type',
        ))
    )
      imports.push(n.source.value);
    const module = required(n);
    if (module !== undefined && module !== '') imports.push(module);
    if (!changed(n)) return;
    if (
      n.type === 'CallExpression' &&
      identifier(n.callee) === detectors.assertionCall &&
      touches(ranges, location(n.callee).start.line)
    ) {
      assertions.add(location(n.callee).start.line);
      assertionCalls.push(
        text
          .slice(location(n).start.index, location(n).end.index)
          .replace(/\s+/g, ''),
      );
    }
    if (member(n)) {
      const key = property(n);
      if (
        key !== undefined &&
        detectors.skipMarkers.includes(key) &&
        changed(n.property)
      )
        skips.push(key);
      if (writeOp(key) && fromFs(n.object)) dangers.push(`fs.${key}`);
    }
    if (detectors.dangerNodeTypes.includes(n.type))
      dangers.push(n.type === 'TSAnyKeyword' ? 'any' : n.type);
    if (n.type === 'StringLiteral' && childModule(n.value))
      dangers.push('child_process');
    if (
      n.type === 'CallExpression' ||
      n.type === 'NewExpression' ||
      n.type === 'OptionalCallExpression'
    ) {
      const name = identifier(n.callee) ?? property(n.callee);
      if (
        (name !== undefined && detectors.dangerCalls.includes(name)) ||
        methods.has(name)
      )
        dangers.push(name);
      const object = member(n.callee) ? n.callee.object : undefined;
      if (
        childNames.has(identifier(object)) ||
        childModule(required(object)) ||
        childCalls.has(name)
      )
        dangers.push(`child_process.${name}`);
    }
  });
  for (const c of ast.comments ?? [])
    if (changed(c) && dangerComment.test(c.value)) dangers.push(c.value.trim());
  for (const top of ast.program.body) {
    const n = 'declaration' in top ? (top.declaration ?? top) : top;
    for (const sym of n.type === 'VariableDeclaration' ? n.declarations : [n]) {
      if (!('id' in sym) || sym.id?.type !== 'Identifier' || !changed(sym))
        continue;
      const symbol = { name: sym.id.name, line: location(sym.id).start.line };
      if (
        ('declare' in n && n.declare === true) ||
        types.isTSTypeAliasDeclaration(sym) ||
        types.isTSInterfaceDeclaration(sym) ||
        types.isTSDeclareFunction(sym)
      )
        typeSymbols.push({ ...symbol, typeOnly: true });
      else symbols.push(symbol);
    }
  }
  return {
    assertions: assertions.size,
    assertionCalls,
    skips,
    dangers,
    imports,
    symbols: [...symbols, ...typeSymbols],
  };
}

/** @template T @param {T[]} before @param {T[]} after @param {(value:T)=>unknown} [key] */
export function introduced(before, after, key = value => value) {
  /** @type {Map<unknown, number>} */
  const counts = new Map();
  for (const item of before) {
    const v = key(item);
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return after.filter(item => {
    const v = key(item);
    const n = counts.get(v) ?? 0;
    counts.set(v, n - 1);
    return n <= 0;
  });
}

/** @param {import('./git.mjs').Manifest} manifest @param {string} rel */
export function publicEntries(manifest, rel) {
  /** @param {unknown} target @returns {boolean} */
  const matches = target => {
    if (typeof target === 'string')
      return posix.matchesGlob(rel, target.replace(/^\.\//, ''));
    return Object.values(target ?? {}).some(matches);
  };
  const entries = [];
  const { exports: targets, main } = manifest;
  const exp = targets ?? {};
  if (Object.keys(exp).some(k => k.startsWith('.'))) {
    for (const [key, value] of Object.entries(exp))
      if (matches(value)) entries.push(key);
  } else if (matches(exp)) entries.push('.');
  if (matches(main)) entries.push('.');
  return [...new Set(entries)];
}

// Mark executable/ambiguous lines in the entire blob, not just in the patch.
// Markdown inline code and balanced fences are display text. A multiline JS
// construct stays active across hunk boundaries.
/** @param {string} text @param {string[]} keywords */
function activeLines(text, keywords) {
  let fence = '',
    braces = 0,
    tag = false,
    quote = '',
    executableFence = false,
    esm = false,
    front = false;
  return text.split('\n').map((raw, i) => {
    const line = raw.trim();
    if (i === 0 && line === '---') front = true;
    if (front) {
      if (i > 0 && line === '---') front = false;
      return true;
    }
    if (fence !== '') {
      if (line.startsWith(fence) && [...line].every(c => c === fence[0]))
        fence = '';
      return executableFence;
    }
    if (braces === 0 && !tag && !esm) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
      if (open?.[1] !== undefined) {
        fence = open[1];
        executableFence = (raw.slice(open[0].length).match(/\w+/g) ?? []).some(
          word => keywords.includes(word),
        );
        return executableFence;
      }
    }
    const code = raw.replace(/(`+)(.*?)\1/g, '').replace(/\\[{}<>]/g, '');
    const wasActive = braces > 0 || tag || esm;
    if (/^\s*(?:import|export)\b/.test(code)) esm = true;
    const jsx = /<\/?[A-Za-z][\w.:-]*\b|<>|<\/>/.test(code);
    for (let j = 0; j < code.length; j++) {
      const c = code.charAt(j);
      if (quote !== '') {
        if (c === '\\') j++;
        else if (c === quote) quote = '';
        continue;
      }
      if ((tag || braces > 0 || esm) && ['"', "'", '`'].includes(c)) {
        quote = c;
        continue;
      }
      if (c === '<' && /^<\/?(?:[A-Za-z]|>)/.test(code.slice(j))) tag = true;
      if (c === '>' && braces === 0) tag = false;
      if (c === '{' || (esm && (c === '(' || c === '['))) braces++;
      if (c === '}' || (esm && (c === ')' || c === ']')))
        braces = Math.max(0, braces - 1);
    }
    const active = wasActive || esm || jsx || /[{}]/.test(code);
    if (
      esm &&
      braces === 0 &&
      (/;\s*$/.test(code) || /^\s*$/.test(code) || /['"]\s*$/.test(code))
    )
      esm = false;
    return active;
  });
}
/** @param {string} before @param {string} after @param {Hunks} ranges */
export function proseOnly(before, after, ranges, config = defaultRules) {
  const unchanged = [];
  for (const { text, linesChanged } of [
    { text: before, linesChanged: ranges.before },
    { text: after, linesChanged: ranges.after },
  ]) {
    const rest = [],
      lines = text.split('\n');
    for (const [i, active] of activeLines(
      text,
      config.detectors.mdxFenceKeywords,
    ).entries()) {
      if (touches(linesChanged, i + 1)) {
        if (active) return false;
      } else if (active) rest.push(lines[i]);
    }
    unchanged.push(rest);
  }
  return JSON.stringify(unchanged[0]) === JSON.stringify(unchanged[1]);
}

// Babel's syntax fields preserve literal values and omit comments, locations and raw formatting.
/** @param {Node} node */
function fingerprint(node) {
  return JSON.stringify(node, (_key, value) => {
    const fields = types.NODE_FIELDS[value?.type];
    if (fields === undefined) return value;
    return Object.fromEntries(
      ['type', ...Object.keys(fields)].map(key => [key, value[key]]),
    );
  });
}

// Retain the full span so whole-file counts and hunk evidence share one parse.
/** @param {string} text @param {string} path @param {Pick<import('./rules.mjs').PrimitiveRule, 'nodeTypes'|'calls'|'imports'|'commentsRegex'>} rule */
export function astMatches(text, path, rule) {
  const ast = parse(text, path);
  /** @type {{start:number,end:number,symbol:string,fingerprint:string}[]} */
  const hits = [];
  /** @param {Node} node @param {string} symbol @param {Node} [syntax] */
  function record(node, symbol, syntax = node) {
    hits.push({
      start: location(node).start.line,
      end: location(node).end.line,
      symbol,
      fingerprint: fingerprint(syntax),
    });
  }
  /** @param {Node} node @returns {string | undefined} */
  function calleeName(node) {
    if (node.type === 'Identifier') return node.name;
    if (!member(node)) return undefined;
    const parent = calleeName(node.object);
    const key = property(node);
    return parent !== undefined &&
      parent !== '' &&
      key !== undefined &&
      key !== ''
      ? `${parent}.${key}`
      : key;
  }
  types.traverseFast(ast, node => {
    if (rule.nodeTypes?.includes(node.type) === true) record(node, node.type);
    if (
      node.type === 'CallExpression' ||
      node.type === 'OptionalCallExpression'
    ) {
      const full = calleeName(node.callee);
      const name = identifier(node.callee) ?? property(node.callee);
      const hit = rule.calls?.find(call => call === full || call === name);
      if (hit !== undefined && hit !== '') record(node.callee, hit, node);
    }
    const source =
      'source' in node
        ? node.source
        : node.type === 'CallExpression' &&
            ((required(node) ?? '') !== '' || node.callee.type === 'Import')
          ? node.arguments[0]
          : undefined;
    if (
      source?.type === 'StringLiteral' &&
      source.value !== '' &&
      rule.imports !== undefined &&
      matches(source.value, rule.imports)
    )
      record(source, source.value);
  });
  if (rule.commentsRegex !== undefined) {
    const pattern = new RegExp(rule.commentsRegex, 'g');
    for (const comment of ast.comments ?? []) {
      for (const hit of comment.value.matchAll(pattern)) {
        const start =
          location(comment).start.line +
          comment.value.slice(0, hit.index).split('\n').length -
          1;
        const end = start + hit[0].split('\n').length - 1;
        hits.push({ start, end, symbol: hit[0], fingerprint: hit[0] });
      }
    }
  }
  return hits;
}
