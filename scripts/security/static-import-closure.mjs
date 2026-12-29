/**
 * Static import closure of a repository script, for jobs that run scripts
 * from a bare checkout (no dependency install).
 *
 * Followed edges: `import ... from`, `import '...'`, `export ... from`,
 * `require('...')`, and a dynamic `import('...')` outside any block that
 * is not an arrow function body: at module scope it starts loading as soon
 * as the module runs. A dynamic `import()` inside a function or block is a
 * lazy boundary and is not followed. This module has no package dependencies.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';

const identifierStart = /[A-Za-z_$]/u;
const identifierPart = /[\w$]/u;
// After these tokens a `/` starts a regular expression, not a division.
const regexPrecedingKeywords = new Set([
  'await',
  'case',
  'delete',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

/**
 * @param {string} source
 * @param {number} start
 */
const skipQuoted = (source, start) => {
  const quote = source[start];
  let index = start + 1;
  let value = '';
  while (index < source.length && source[index] !== quote) {
    if (source[index] === '\\') {
      index += 1;
    }
    value += source[index];
    index += 1;
  }
  return { end: index + 1, value };
};

/**
 * @param {string} source
 * @param {number} start
 */
const skipRegex = (source, start) => {
  let index = start + 1;
  let inClass = false;
  while (index < source.length && source[index] !== '\n') {
    const character = source[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === '[') {
      inClass = true;
    } else if (character === ']') {
      inClass = false;
    } else if (character === '/' && !inClass) {
      index += 1;
      break;
    }
    index += 1;
  }
  while (index < source.length && identifierPart.test(source.charAt(index))) {
    index += 1;
  }
  return index;
};

/**
 * @typedef {{ type: 'identifier', value: string, depth: number }
 *   | { type: 'string' | 'punct', value: string }
 *   | { type: 'template' | 'regex' | 'number' }} Token
 * @typedef {{ kind: 'import' | 'require', specifier: string }} StaticSpecifier
 * @typedef {{ specifier: string, target: string | undefined }} EagerEdge
 */

/**
 * Tokenizes JavaScript into identifiers, string literals and punctuators,
 * dropping comments, template text and regular expressions.
 * @param {string} source
 */
export function tokenize(source) {
  /** @type {Token[]} */
  const tokens = [];
  // Brace depths at which an open template literal resumes.
  /** @type {number[]} */
  const templateResumeDepths = [];
  let braceDepth = 0;
  let index = 0;

  /** @param {number} start */
  const scanTemplate = start => {
    let cursor = start;
    while (cursor < source.length) {
      if (source[cursor] === '\\') {
        cursor += 2;
        continue;
      }
      if (source[cursor] === '`') {
        tokens.push({ type: 'template' });
        return cursor + 1;
      }
      if (source[cursor] === '$' && source[cursor + 1] === '{') {
        templateResumeDepths.push(braceDepth);
        braceDepth += 1;
        tokens.push({ type: 'punct', value: '(' });
        return cursor + 2;
      }
      cursor += 1;
    }
    return cursor;
  };

  const regexAllowed = () => {
    const previous = tokens.at(-1);
    if (previous === undefined) {
      return true;
    }
    if (previous.type === 'identifier') {
      return regexPrecedingKeywords.has(previous.value);
    }
    if (previous.type === 'punct') {
      return ![')', ']', '}'].includes(previous.value);
    }
    return false;
  };

  while (index < source.length) {
    const character = source.charAt(index);
    const next = source[index + 1];

    if (/\s/u.test(character)) {
      index += 1;
    } else if (character === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') {
        index += 1;
      }
    } else if (character === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
    } else if (character === "'" || character === '"') {
      const { end, value } = skipQuoted(source, index);
      tokens.push({ type: 'string', value });
      index = end;
    } else if (character === '`') {
      index = scanTemplate(index + 1);
    } else if (character === '/' && regexAllowed()) {
      index = skipRegex(source, index);
      tokens.push({ type: 'regex' });
    } else if (identifierStart.test(character)) {
      let end = index + 1;
      while (end < source.length && identifierPart.test(source.charAt(end))) {
        end += 1;
      }
      tokens.push({
        type: 'identifier',
        value: source.slice(index, end),
        depth: braceDepth,
      });
      index = end;
    } else if (character === '{') {
      braceDepth += 1;
      tokens.push({ type: 'punct', value: character });
      index += 1;
    } else if (character === '}') {
      braceDepth -= 1;
      if (templateResumeDepths.at(-1) === braceDepth) {
        templateResumeDepths.pop();
        tokens.push({ type: 'punct', value: ')' });
        index = scanTemplate(index + 1);
      } else {
        tokens.push({ type: 'punct', value: character });
        index += 1;
      }
    } else if (/[0-9]/u.test(character)) {
      let end = index + 1;
      while (end < source.length && /[\w.]/u.test(source.charAt(end))) {
        end += 1;
      }
      tokens.push({ type: 'number' });
      index = end;
    } else {
      tokens.push({ type: 'punct', value: character });
      index += 1;
    }
  }
  return tokens;
}

/**
 * @param {Token | undefined} token
 * @param {string} value
 */
const isIdentifier = (token, value) =>
  token?.type === 'identifier' && token.value === value;
/**
 * @param {Token | undefined} token
 * @param {string} value
 */
const isPunct = (token, value) =>
  token?.type === 'punct' && token.value === value;
/** @param {Token | undefined} token */
const importClauseToken = token =>
  token?.type === 'identifier' ||
  (token?.type === 'punct' && ['{', '}', ',', '*'].includes(token.value));

// Returns the `from '...'` specifier that closes an import/export clause
// starting at `start`, or undefined when the clause has no `from`.
/**
 * @param {Token[]} tokens
 * @param {number} start
 */
const clauseSource = (tokens, start) => {
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (isIdentifier(token, 'from') && next?.type === 'string') {
      return next.value;
    }
    if (!importClauseToken(token)) {
      return undefined;
    }
  }
  return undefined;
};

/**
 * Module specifiers a source text loads eagerly, in source order. `kind` is
 * `import` (ESM resolution) or `require` (CommonJS resolution).
 *
 * @param {string} source
 * @returns {StaticSpecifier[]}
 */
export function collectStaticSpecifiers(source) {
  const tokens = tokenize(source);
  /** @type {StaticSpecifier[]} */
  const specifiers = [];
  tokens.forEach((token, index) => {
    const previous = tokens[index - 1];
    const next = tokens[index + 1];
    if (isPunct(previous, '.') || token.type !== 'identifier') {
      return;
    }
    const argument = tokens[index + 2];
    /** @param {string | undefined} specifier */
    const pushImport = specifier => {
      if (specifier !== undefined) {
        specifiers.push({ kind: 'import', specifier });
      }
    };
    if (token.value === 'import') {
      if (next?.type === 'string') {
        pushImport(next.value);
      } else if (isPunct(next, '(')) {
        const arrowBody =
          isPunct(previous, '>') && isPunct(tokens[index - 2], '=');
        if (token.depth === 0 && !arrowBody && argument?.type === 'string') {
          pushImport(argument.value);
        }
      } else if (!isPunct(next, '.')) {
        pushImport(clauseSource(tokens, index + 1));
      }
    } else if (token.value === 'export') {
      if (isPunct(next, '*') || isPunct(next, '{')) {
        pushImport(clauseSource(tokens, index + 1));
      }
    } else if (
      token.value === 'require' &&
      isPunct(next, '(') &&
      argument?.type === 'string' &&
      isPunct(tokens[index + 3], ')')
    ) {
      specifiers.push({ kind: 'require', specifier: argument.value });
    }
  });
  return specifiers;
}

/**
 * Repository-relative paths of every file tracked by git in `rootDir`.
 * @param {string} rootDir
 */
export function listTrackedFiles(rootDir) {
  const result = spawnSync('git', ['ls-files', '-z'], {
    cwd: rootDir,
    encoding: 'utf-8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ls-files failed in ${rootDir}: ${result.stderr || result.error?.message}. The workflow validator needs a git checkout to know which files a bare job can load.`,
    );
  }
  return new Set(result.stdout.split('\0').filter(Boolean));
}

/**
 * @param {string} rootDir
 * @param {string} absolutePath
 */
const toRelative = (rootDir, absolutePath) =>
  path.relative(rootDir, absolutePath).split(path.sep).join('/');

// ESM resolves a relative specifier to exactly that path; CommonJS also
// searches extensions and directory indexes. An unresolvable path is
// undefined, which the caller reports as unloadable.
/**
 * @param {string} rootDir
 * @param {string} fromFile
 * @param {StaticSpecifier} edge
 */
const resolveRelative = (rootDir, fromFile, { kind, specifier }) => {
  const from = path.resolve(rootDir, fromFile);
  if (kind === 'import') {
    return toRelative(rootDir, path.resolve(path.dirname(from), specifier));
  }
  try {
    return toRelative(rootDir, createRequire(from).resolve(specifier));
  } catch {
    return undefined;
  }
};

// Eager edges of each file, per tracked-file snapshot. A snapshot describes one
// state of the checkout, so its files are read and tokenized once however many
// workflows, jobs and entrypoints reach them. Take a new snapshot after a change.
/** @type {WeakMap<ReadonlySet<string>, Map<string, EagerEdge[]>>} */
const edgesBySnapshot = new WeakMap();

/**
 * @param {string} realRoot
 * @param {string} file
 * @param {ReadonlySet<string>} trackedFiles
 */
const eagerEdges = (realRoot, file, trackedFiles) => {
  let edgesByFile = edgesBySnapshot.get(trackedFiles);
  if (edgesByFile === undefined) {
    edgesByFile = new Map();
    edgesBySnapshot.set(trackedFiles, edgesByFile);
  }
  const absolutePath = path.join(realRoot, file);
  let edges = edgesByFile.get(absolutePath);
  if (edges === undefined) {
    edges = collectStaticSpecifiers(fs.readFileSync(absolutePath, 'utf-8'))
      .filter(({ specifier }) => !isBuiltin(specifier))
      .map(edge => ({
        specifier: edge.specifier,
        target:
          edge.specifier.startsWith('./') || edge.specifier.startsWith('../')
            ? resolveRelative(realRoot, file, edge)
            : undefined,
      }));
    edgesByFile.set(absolutePath, edges);
  }
  return edges;
};

/**
 * Walks the static import closure of `entry` (repository-relative) and
 * returns every edge that a bare checkout cannot load: a package specifier
 * or a relative path that does not resolve to a tracked file.
 *
 * @param {string} rootDir
 * @param {string} entry
 * @param {ReadonlySet<string>} trackedFiles
 * @returns {Array<{ chain: string[], specifier: string }>}
 */
export function findUnloadableImports(rootDir, entry, trackedFiles) {
  // require.resolve returns real paths; compare against the real root.
  const realRoot = fs.realpathSync(rootDir);
  if (!trackedFiles.has(entry)) {
    return [{ chain: [], specifier: entry }];
  }
  const failures = [];
  const chains = new Map([[entry, [entry]]]);
  // Map iteration visits newly discovered files in insertion order.
  for (const [file, chain] of chains) {
    for (const { specifier, target } of eagerEdges(
      realRoot,
      file,
      trackedFiles,
    )) {
      if (target === undefined || !trackedFiles.has(target)) {
        failures.push({ chain, specifier });
      } else if (!chains.has(target)) {
        chains.set(target, [...chain, target]);
      }
    }
  }
  return failures;
}
