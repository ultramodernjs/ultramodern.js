import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, traverse, types } from '@babel/core';
import { git } from '../check-dependencies/git-index.mjs';
import { packageImportCheck } from './public-entries.mjs';

/**
 * @import {types as t} from '@babel/core'
 * @typedef {{path: string, line?: number, rule: string, message: string}} Diagnostic
 * @typedef {{staged?: boolean, base?: string, head?: string, requireApproval?: boolean, labels?: unknown, today?: string}} Options
 */

export const allowlistPath =
  'scripts/test-governance/integration-allowlist.json';
export const approvalLabel = 'approved-new-integration-fixture';
const integrationPath = 'tests/integration';
const rules = new Map([
  [
    'internal-src-import',
    'Test through public package entries or existing tests/integration/ user flows. If neither covers the behavior, record temporary verification evidence in the PR. Do not commit internal unit tests, widen package.json exports or entry-file exports, or self-approve inline exceptions.',
  ],
  [
    'internal-module-mock',
    'Avoid internal relative-path module mocks. Verify observable behavior in an existing integration base app or a black-box pure-logic test.',
  ],
  [
    'invocation-call-order',
    'Assert observable results instead of invocationCallOrder implementation details.',
  ],
  [
    'non-rstest-runner',
    'Use Rstest or the built-in Node test runner. Do not introduce another test framework.',
  ],
]);
const otherRunners = [
  'bun:test',
  'jest',
  '@jest/globals',
  'vitest',
  'mocha',
  'ava',
  'tap',
  'tape',
  'uvu',
  '@playwright/test',
];
const marker = 'test-governance-allow';

/**
 * @param {string} path
 */
export function isTestFile(path) {
  return (
    /\.[cm]?[jt]sx?$/.test(path) &&
    !/(?:^|\/)(?:fixtures?|node_modules)\//.test(path) &&
    (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) ||
      /(?:^|\/)__tests__\//.test(path) ||
      /^(?:packages|scripts)\/.+\/tests\//.test(path))
  );
}

/**
 * @param {t.Comment[]} comments
 * @param {(line: number) => boolean} includesLine
 * @param {string} today
 * @param {string} path
 */
function exceptionsFor(comments, includesLine, today, path) {
  /** @type {Map<number, string>} */
  const exceptions = new Map();
  /** @type {Diagnostic[]} */
  const diagnostics = [];
  for (const comment of comments) {
    if (comment.loc == null) throw new Error('Missing comment location');
    const commentText =
      comment.type === 'CommentLine' ? `//${comment.value}` : comment.value;
    for (const [offset, text] of commentText.split('\n').entries()) {
      const line = comment.loc.start.line + offset;
      if (!includesLine(line) || !text.includes(marker)) continue;
      const match = text.match(
        /^\/\/ test-governance-allow: ([a-z-]+) \| reason: ([^|]+?) \| expires: (\d{4}-\d{2}-\d{2}) \| approved-by: @([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)\s*$/i,
      );
      let message;
      if (
        comment.type !== 'CommentLine' ||
        match === null ||
        match[1] === undefined ||
        match[2] === undefined ||
        match[2].trim() === '' ||
        !rules.has(match[1])
      ) {
        message = `Use an inline // ${marker}: <rule> | reason: <why> | expires: YYYY-MM-DD | approved-by: @<handle> with a known rule and a nonempty reason.`;
      } else {
        const expires = match[3];
        const date = new Date(`${expires}T00:00:00.000Z`);
        if (
          Number.isNaN(date.getTime()) ||
          date.toISOString().slice(0, 10) !== expires
        ) {
          message =
            'The exception expiry must be a real calendar date in YYYY-MM-DD format.';
        } else if (today > expires) {
          message = `The ${match[1]} exception expired on ${expires}. Remove the violation or obtain a renewed, explained human approval.`;
        } else exceptions.set(line, match[1]);
      }
      if (message !== undefined)
        diagnostics.push({ path, line, rule: 'invalid-exception', message });
    }
  }
  return { exceptions, diagnostics };
}

/**
 * @param {t.Node | undefined} node
 */
function stringValue(node) {
  if (node?.type === 'StringLiteral') return node.value;
  // Even a dynamic template beginning with ./ is an internal relative path.
  if (node?.type === 'TemplateLiteral') return node.quasis[0]?.value.cooked;
  return undefined;
}

/**
 * @param {string} path
 * @param {string} source
 * @param {ReadonlySet<number>} [touched]
 * @param {string} [today]
 * @param {((value: string) => boolean) | undefined} [isInternalImport]
 */
export function checkTestSource(
  path,
  source,
  touched,
  today = new Date().toISOString().slice(0, 10),
  isInternalImport,
) {
  if (touched?.size === 0) return [];
  // Without a diff filter every line is in scope, including exception comments.
  /** @param {number} line */
  const includesLine = line => touched == null || touched.has(line);
  // Reuse the repository's declared Babel dependency, never contributor configs.
  /** @type {('typescript' | 'jsx')[]} */
  const plugins = [];
  if (/\.[cm]?tsx?$/.test(path)) plugins.push('typescript');
  if (/\.[jt]sx$/.test(path) || /\.[cm]?js$/.test(path)) plugins.push('jsx');
  const ast = parseSync(source, {
    filename: path,
    babelrc: false,
    configFile: false,
    parserOpts: {
      sourceType: 'unambiguous',
      plugins,
    },
  });
  if (ast === null) throw new Error(`Cannot parse ${path}`);
  const { exceptions, diagnostics } = exceptionsFor(
    ast.comments || [],
    includesLine,
    today,
    path,
  );
  /**
   * @param {string} rule
   * @param {t.Node} start
   * @param {t.Node} end
   */
  function report(rule, start, end = start, detail = '') {
    if (start.loc == null || end.loc == null)
      throw new Error('Missing node location');
    let firstLine;
    for (let line = start.loc.start.line; line <= end.loc.end.line; line++) {
      if (!includesLine(line)) continue;
      firstLine ??= line;
      if (exceptions.get(line) === rule) return;
    }
    if (firstLine !== undefined)
      diagnostics.push({
        path,
        line: firstLine,
        rule,
        message: detail + rules.get(rule),
      });
  }
  /**
   * @param {t.Node} start
   * @param {t.Node | undefined} module
   */
  function checkSourceImport(start, module, value = stringValue(module)) {
    if (
      value != null &&
      value !== '' &&
      module !== undefined &&
      (!('expressions' in module) || module.expressions.length === 0) &&
      isInternalImport?.(value) === true
    )
      report(
        'internal-src-import',
        start,
        module,
        `"${value}" accesses package source directly. `,
      );
  }
  /**
   * @param {t.Node} start
   * @param {t.Node | undefined} module
   */
  function checkImport(start, module) {
    const value = stringValue(module);
    checkSourceImport(start, module, value);
    if (
      value != null &&
      value !== '' &&
      otherRunners.some(
        runner => value === runner || value.startsWith(`${runner}/`),
      )
    )
      report('non-rstest-runner', start, module);
  }
  traverse(ast, {
    'CallExpression|OptionalCallExpression'({ node }) {
      const { callee, arguments: args } = node;
      if (
        callee.type === 'MemberExpression' ||
        callee.type === 'OptionalMemberExpression'
      ) {
        const method = callee.computed
          ? stringValue(callee.property)
          : 'name' in callee.property
            ? callee.property.name
            : undefined;
        if (
          'name' in callee.object &&
          ((['rstest', 'rs'].includes(callee.object.name) &&
            method === 'mock') ||
            (callee.object.name === 'mock' && method === 'module')) &&
          /^\.\.?\//.test(stringValue(args[0]) || '')
        )
          report('internal-module-mock', callee, args[0]);
      }
      if (
        callee.type === 'Import' ||
        (callee.type === 'Identifier' && callee.name === 'require')
      )
        checkImport(callee, args[0]);
    },
    'ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration'({ node }) {
      if (node.source != null) checkImport(node, node.source);
    },
    TSImportType({ node }) {
      if ('argument' in node && types.isNode(node.argument))
        checkSourceImport(node, node.argument);
    },
    TSExternalModuleReference({ node }) {
      checkSourceImport(node, node.expression);
    },
    Identifier({ node }) {
      if (node.name === 'invocationCallOrder')
        report('invocation-call-order', node);
    },
    StringLiteral({ node, parent }) {
      if (
        node.value === 'invocationCallOrder' &&
        (parent.type === 'MemberExpression' ||
          parent.type === 'OptionalMemberExpression') &&
        parent.computed &&
        parent.property === node
      )
        report('invocation-call-order', node);
    },
  });
  return diagnostics;
}

/**
 * @param {string} content
 * @returns {Set<string>}
 */
function parseAllowlist(content) {
  /** @type {unknown} */
  const entries = JSON.parse(content);
  if (
    !Array.isArray(entries) ||
    entries.some(
      entry =>
        typeof entry !== 'string' || !/^[a-z\d][a-z\d._-]*$/i.test(entry),
    ) ||
    new Set(entries).size !== entries.length
  )
    throw new Error(
      `${allowlistPath} must be a JSON array of unique top-level directory names.`,
    );
  return new Set(entries);
}

/**
 * @param {string} diff
 */
function addedLines(diff) {
  /** @type {Set<number>} */
  const touched = new Set();
  let line;
  for (const text of diff.split('\n')) {
    const hunk = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk !== null) line = Number(hunk[1]);
    else if (line !== undefined && text.startsWith('+')) touched.add(line++);
    else if (line !== undefined && text.startsWith(' ')) line++;
  }
  return touched;
}

// -z accepts literal paths (including newlines). The batch response frames each
// blob with its byte length, so decode UTF-8 only after slicing the payload.
/**
 * @param {string} root
 * @param {string} revision
 * @param {string[]} paths
 */
function readGitFiles(root, revision, paths) {
  if (paths.length === 0) return [];
  const blobs = execFileSync(
    'git',
    ['cat-file', '--batch=%(objecttype) %(objectsize)', '-z'],
    {
      cwd: root,
      input: paths.map(path => `${revision}:${path}\0`).join(''),
      maxBuffer: Infinity,
    },
  );
  let offset = 0;
  return paths.map(path => {
    const end = blobs.indexOf(10, offset);
    const header = blobs.toString('utf8', offset, end).match(/^blob (\d+)$/);
    if (header === null)
      throw new Error(`Cannot read Git blob ${revision}:${path}`);
    const start = end + 1;
    const size = Number(header[1]);
    offset = start + size + 1;
    return blobs.toString('utf8', start, start + size);
  });
}

/**
 * @param {string[]} paths
 */
function fixtureDirectories(paths) {
  return new Set(
    paths
      .filter(
        path =>
          path.startsWith(`${integrationPath}/`) && path.split('/').length > 3,
      )
      .map(path => path.split('/')[2])
      .filter(directory => directory !== undefined),
  );
}

/**
 * @param {string} root
 * @param {Options} [options]
 */
export async function runCheck(
  root,
  {
    staged = false,
    base,
    head,
    requireApproval = false,
    labels = [],
    today,
  } = {},
) {
  if (staged && (Boolean(base) || Boolean(head)))
    throw new Error('--staged cannot be combined with --base or --head.');
  if (Boolean(head) && !Boolean(base))
    throw new Error('--head requires --base.');
  /** @param {string} output */
  const splitPaths = output => output.split('\0').filter(Boolean);
  /**
   * @param {string} value
   */
  async function revision(value) {
    return (
      await git(root, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${value}^{commit}`,
      ])
    ).trim();
  }
  const treeMode = Boolean(base);
  const baseline = await revision(base || 'HEAD');
  const target = treeMode ? await revision(head || 'HEAD') : undefined;
  const diffArgs = [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
  ];
  if (staged) diffArgs.push('--cached', '--ita-invisible-in-index');
  diffArgs.push(baseline);
  if (target !== undefined && target !== '') diffArgs.push(target);
  const basePaths = splitPaths(
    await git(root, ['ls-tree', '-r', '--name-only', '-z', baseline]),
  );
  // Apply the selected diff to the base tree. Unlike ls-files --cached, this
  // includes only real staged additions, not `git add -N` placeholders.
  const files = new Set(basePaths);
  /** @type {Set<string>} */
  const changed = new Set();
  const changes = splitPaths(
    await git(root, [...diffArgs, '--name-status', '-z', '--']),
  );
  for (let i = 0; i < changes.length; i += 2) {
    const status = changes[i];
    const path = changes[i + 1];
    if (path === undefined) throw new Error('Missing Git diff path');
    if (status === 'U') throw new Error(`Unmerged path: ${path}`);
    if (status === 'D') files.delete(path);
    else {
      files.add(path);
      changed.add(path);
    }
  }
  const fromGit = staged || treeMode;
  /** @param {string[]} paths */
  const readFiles = paths =>
    fromGit
      ? readGitFiles(root, target ?? '', paths)
      : Promise.all(paths.map(path => readFile(join(root, path), 'utf8')));
  const [allowlistSource] = await readFiles([allowlistPath]);
  if (allowlistSource === undefined)
    throw new Error(`Missing ${allowlistPath}`);
  const allowlist = parseAllowlist(allowlistSource);
  /** @type {Diagnostic[]} */
  const diagnostics = [];
  let directories;
  if (fromGit) directories = fixtureDirectories([...files]);
  else {
    const entries = await readdir(join(root, integrationPath), {
      withFileTypes: true,
    });
    directories = new Set(
      entries
        .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
        .map(entry => entry.name),
    );
  }
  for (const directory of [...directories].sort()) {
    if (!allowlist.has(directory))
      diagnostics.push({
        path: `${integrationPath}/${directory}`,
        rule: 'integration-fixture',
        message: `Unregistered integration fixture. Do NOT edit ${allowlistPath} to silence this check. Merge high-risk user scenarios into existing base apps under tests/integration/ (such as basic-app, routes, ssr or server), or write a black-box pure-logic unit test. New fixtures require explicit human approval and the ${approvalLabel} PR label.`,
      });
  }
  if (requireApproval) {
    if (
      !Array.isArray(labels) ||
      labels.some(label => typeof label !== 'string')
    )
      throw new Error(
        'TEST_GOVERNANCE_PR_LABELS must be a JSON array of label names.',
      );
    const previous = basePaths.includes(allowlistPath)
      ? parseAllowlist(
          await git(root, ['show', `${baseline}:${allowlistPath}`]),
        )
      : new Set();
    const added = [...allowlist].filter(entry => !previous.has(entry));
    if (added.length > 0 && !labels.includes(approvalLabel))
      diagnostics.push({
        path: allowlistPath,
        rule: 'allowlist-approval',
        message: `Allowlist additions (${added.join(', ')}) require explicit human approval and the ${approvalLabel} PR label. Pure entry removals do not require this label. Do not add the label or change the allowlist without human approval.`,
      });
  }
  /** @type {Set<string>} */
  const untracked = new Set();
  if (!fromGit) {
    // -t marks skip-worktree paths S, deletions R and untracked files ?.
    // S is only an index flag: exclude the path only if it is absent on disk.
    const entries = splitPaths(
      await git(root, [
        'ls-files',
        '-t',
        '--cached',
        '--deleted',
        '--others',
        '--exclude-standard',
        '-z',
      ]),
    );
    for (const entry of entries) {
      const path = entry.slice(2);
      if (
        entry[0] === 'R' ||
        (entry[0] === 'S' &&
          lstatSync(join(root, path), { throwIfNoEntry: false }) === undefined)
      )
        files.delete(path);
      else if (entry[0] === '?') {
        untracked.add(path);
        files.add(path);
        changed.add(path);
      }
    }
  }
  const packageTests = [...files].filter(
    path => path.startsWith('packages/') && isTestFile(path),
  );
  const changedTests = [...changed].filter(
    path =>
      files.has(path) && !path.startsWith('packages/') && isTestFile(path),
  );
  if (packageTests.length > 0) {
    const checkPackage = await packageImportCheck(
      files,
      packageTests,
      readFiles,
    );
    const sources = await readFiles(packageTests);
    for (const [i, path] of packageTests.entries()) {
      const source = sources[i];
      if (source === undefined) throw new Error(`Missing ${path}`);
      diagnostics.push(
        ...checkTestSource(path, source, undefined, today, checkPackage(path)),
      );
    }
  }
  const sources = await readFiles(changedTests);
  let lines = 0;
  for (const [i, path] of changedTests.entries()) {
    const source = sources[i];
    if (source === undefined) throw new Error(`Missing ${path}`);
    const touched = untracked.has(path)
      ? new Set(source.split('\n').map((_, index) => index + 1))
      : addedLines(await git(root, [...diffArgs, '--unified=0', '--', path]));
    lines += touched.size;
    diagnostics.push(...checkTestSource(path, source, touched, today));
  }
  return {
    directories: directories.size,
    packageFiles: packageTests.length,
    files: changedTests.length,
    lines,
    diagnostics,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm check-test-governance [--staged | --base REV [--head REV]] [--require-approval] [--json]\nWith --require-approval, TEST_GOVERNANCE_PR_LABELS must contain a JSON array of PR label names.\n',
    );
    return;
  }
  /** @type {Options} */
  const options = {};
  let json = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--staged') options.staged = true;
    else if (arg === '--require-approval') options.requireApproval = true;
    else if (arg === '--json') json = true;
    else if (arg === '--base' || arg === '--head') {
      const value = args[++index];
      if (value === undefined || value === '' || value.startsWith('--'))
        throw new Error(`${arg} requires a Git revision.`);
      if (arg === '--base') options.base = value;
      else options.head = value;
    } else throw new Error(`Unknown argument ${arg}. Use --help for usage.`);
  }
  if (options.requireApproval === true)
    options.labels = JSON.parse(
      process.env['TEST_GOVERNANCE_PR_LABELS'] || '[]',
    );
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const result = await runCheck(root, options);
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    const report = result.diagnostics.map(
      diagnostic =>
        `${diagnostic.path}${Boolean(diagnostic.line) ? `:${diagnostic.line}` : ''}: [${diagnostic.rule}] ${diagnostic.message}`,
    );
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const { rule } of result.diagnostics)
      counts.set(rule, (counts.get(rule) ?? 0) + 1);
    for (const [rule, count] of counts) report.push(`${rule}: ${count}`);
    if (report.length > 0) process.stderr.write(`${report.join('\n')}\n`);
    process.stdout.write(
      `Checked ${result.directories} integration directories, ${result.packageFiles} full test files under packages/, and ${result.lines} changed lines in ${result.files} test files outside packages/.\n`,
    );
  }
  if (result.diagnostics.length > 0) process.exitCode = 1;
}

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  (await realpath(process.argv[1])) === fileURLToPath(import.meta.url)
) {
  main().catch(error => {
    process.stderr.write(`Test governance check failed: ${error.message}\n`);
    process.exitCode = 2;
  });
}
