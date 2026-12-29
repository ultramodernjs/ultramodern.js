#!/usr/bin/env node
// Fails when a Solid or Octane build pulls in React: any import, export-from,
// import() or require() of a React package, or an inlined React runtime. The
// runtime is recognised by its element tag; Octane itself only reads
// Symbol.for('react.context') to adopt React contexts, which is allowed.
//
//   node scripts/ultramodern-renderers/bundle-check.mjs <app>/dist
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, types } from '@babel/core';

const reactPackage =
  /^(?:react|react-dom|scheduler)(?:\/|$)|^react-server-dom-|^react\/jsx(?:-dev)?-runtime$/u;

/** @param {string} directory @returns {Generator<string>} */
function* scripts(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* scripts(file);
    else if (/\.[cm]?js$/u.test(entry.name)) yield file;
  }
}

const reactElementTag = /^react\.(?:transitional\.)?element$/u;

/** @typedef {import('@babel/core').types.Node} Node */
/** @param {Node | null | undefined} node */
const literal = node =>
  node?.type === 'StringLiteral' ? node.value : undefined;

/** @param {Node} node @param {string} object @param {string} property */
function isMember(node, object, property) {
  return (
    node?.type === 'MemberExpression' &&
    node.object.type === 'Identifier' &&
    node.object.name === object &&
    !node.computed &&
    node.property.type === 'Identifier' &&
    node.property.name === property
  );
}

/** Returns the React references found in one parsed program. */
/** @param {import('@babel/core').types.File} ast */
function findReact(ast) {
  /** @type {string[]} */
  const found = [];
  types.traverseFast(ast.program, node => {
    let specifier;
    if (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportAllDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ImportExpression'
    )
      specifier = literal(node.source);
    else if (node.type === 'CallExpression') {
      const [first] = node.arguments;
      if (
        node.callee.type === 'Import' ||
        (node.callee.type === 'Identifier' && node.callee.name === 'require')
      )
        specifier = literal(first);
      else if (
        isMember(node.callee, 'Symbol', 'for') &&
        reactElementTag.test(literal(first) ?? '')
      )
        found.push(`Symbol.for('${literal(first)}')`);
    }
    if (specifier !== undefined && reactPackage.test(specifier))
      found.push(`import of ${specifier}`);
  });
  return found;
}

/** Lists `<file>: <reference>` for every React reference under distDir. */
/** @param {string} distDir */
export function checkBundle(distDir) {
  const violations = [];
  for (const file of scripts(distDir)) {
    const ast = parseSync(fs.readFileSync(file, 'utf8'), {
      babelrc: false,
      configFile: false,
      sourceType: 'unambiguous',
      parserOpts: { errorRecovery: true },
    });
    if (ast == null) throw new Error(`Could not parse ${file}`);
    for (const reference of new Set(findReact(ast)))
      violations.push(`${path.relative(distDir, file)}: ${reference}`);
  }
  return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const distDir = path.resolve(process.argv[2] ?? 'dist');
  const violations = checkBundle(distDir);
  if (violations.length > 0) {
    process.exitCode = 1;
    process.stderr.write(`${violations.join('\n')}\n`);
  } else {
    process.stdout.write(`bundle-check: no React in ${distDir}\n`);
  }
}
