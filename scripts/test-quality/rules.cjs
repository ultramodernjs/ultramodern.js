const { parseSync, traverse } = require('@babel/core');

/**
 * @typedef {import('@babel/core').NodePath} Path
 * @typedef {import('@babel/core').NodePath<import('@babel/core').types.CallExpression>} CallPath
 * @typedef {keyof typeof guidance} Rule
 * @typedef {Rule | 'directory' | 'manifest' | 'dependency-section'} Origin
 * @typedef {{rule: Rule, fingerprint: string, line: number, message: string}} Finding
 */
const guidance = {
  'source-text':
    'Run the code or check a parsed public artifact instead of matching implementation text.',
  'package-version':
    'Test the dependency capability or derive the expected version from the release input instead of repeating a literal pin.',
  'file-count':
    'Check the required output paths or their contents instead of counting directory entries.',
};

const implementationPath =
  /(?:^|\/)(?:src|scripts)\/.*\.[cm]?[jt]sx?$|(?:^|\/)\.github\/workflows\/.*\.ya?ml$/u;
const outputPath =
  /(?:^|\/)(?:dist|output|fixtures?|node_modules|compiled|generated)\//u;
const manifestPath = /(?:^|\/)package\.json$/u;
const dependencySection =
  /^(?:devDependencies|dependencies|peerDependencies|optionalDependencies|overrides|resolutions)$/u;
const exactVersion =
  /^(?:npm:[^@]+@|npm:@[^@]+@)?v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u;
const reads = new Set(['readFile', 'readFileSync']);
const lists = new Set(['readdir', 'readdirSync', 'glob', 'globSync']);
const filters = new Set(['filter', 'sort', 'slice', 'map', 'flatMap']);
const rawChecks = new Set([
  'includes',
  'startsWith',
  'endsWith',
  'match',
  'matchAll',
  'search',
  'indexOf',
  'replace',
  'replaceAll',
  'split',
  'trim',
  'test',
  'exec',
  'toString',
]);
const equality = new Set([
  'equal',
  'strictEqual',
  'deepEqual',
  'deepStrictEqual',
  'notEqual',
  'notStrictEqual',
  'toBe',
  'toEqual',
  'toStrictEqual',
]);
const assertMethods = new Set([...equality, 'ok', 'match', 'doesNotMatch']);
const metadata = new Set([
  'start',
  'end',
  'loc',
  'extra',
  'leadingComments',
  'innerComments',
  'trailingComments',
]);

/** @param {Path} path */
function member(path) {
  if (!path.isMemberExpression() && !path.isOptionalMemberExpression())
    return undefined;
  const prop = path.get('property');
  if (prop.isStringLiteral()) return prop.node.value;
  if (!path.node.computed && prop.isIdentifier()) return prop.node.name;
  return undefined;
}

/** @param {Path} path */
function name(path) {
  return path.isIdentifier() ? path.node.name : member(path);
}

// Follow immutable local aliases with Babel's lexical bindings. Do not follow
// imported helpers or arbitrary calls: a parser/executor ends raw provenance.
/**
 * @param {Path|undefined} path
 * @returns {Path|undefined}
 */
function resolve(path) {
  /** @type {Set<NonNullable<ReturnType<Path['scope']['getBinding']>>>} */
  const seen = new Set();
  while (path?.node != null) {
    if (
      path.isAwaitExpression() ||
      path.isTSAsExpression() ||
      path.isTSNonNullExpression()
    ) {
      path = path.isAwaitExpression()
        ? path.get('argument')
        : path.get('expression');
      continue;
    }
    if (!path.isIdentifier()) return path;
    const binding = path.scope.getBinding(path.node.name);
    if (
      binding === undefined ||
      !binding.constant ||
      !binding.path.isVariableDeclarator() ||
      !binding.path.get('id').isIdentifier() ||
      seen.has(binding)
    )
      return path;
    seen.add(binding);
    const init = binding.path.get('init');
    path = init.isExpression() ? init : undefined;
  }
  return path;
}

/** @param {CallPath} path */
function callName(path) {
  const callee = path.get('callee');
  if (!callee.isIdentifier()) return member(callee);
  const binding = callee.scope.getBinding(callee.node.name);
  return binding !== undefined && binding.path.isImportSpecifier()
    ? name(binding.path.get('imported'))
    : callee.node.name;
}

/**
 * @param {Path|undefined} actual
 * @param {Path|undefined} expected
 * @param {string|undefined} method
 */
function assertedComparison(actual, expected, method) {
  const expression = resolve(actual);
  if (
    expression !== undefined &&
    expression.isBinaryExpression() &&
    ['===', '!=='].includes(expression.node.operator) &&
    (method === undefined ||
      method === '' ||
      method === 'ok' ||
      resolve(expected)?.isBooleanLiteral() === true)
  ) {
    const left = expression.get('left');
    const right = expression.get('right');
    return comparison(left, right, 'equal') ?? comparison(right, left, 'equal');
  }
  return comparison(actual, expected, method);
}

/**
 * @param {Path|undefined} path
 * @returns {string[]}
 */
function pathStrings(path, depth = 0) {
  path = resolve(path);
  if (path?.node == null || depth > 8) return [];
  if (path.isStringLiteral()) return [path.node.value];
  if (path.isTemplateLiteral())
    return [path.node.quasis.map(part => part.value.raw).join('*')];
  if (path.isCallExpression() || path.isNewExpression()) {
    return path.get('arguments').flatMap(arg => pathStrings(arg, depth + 1));
  }
  return [];
}

/**
 * @param {Path|undefined} path
 * @returns {Origin|undefined}
 */
function origin(path, depth = 0) {
  path = resolve(path);
  if (path?.node == null || depth > 12) return undefined;
  /** @param {Path | undefined} arg */
  const from = arg => origin(arg, depth + 1);
  if (path.isUnaryExpression({ operator: '!' }))
    return from(path.get('argument'));
  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    const object = from(path.get('object'));
    const key = member(path);
    if (object === 'directory' && key === 'length') return 'file-count';
    if (
      (object === 'manifest' && key === 'version') ||
      object === 'dependency-section'
    )
      return 'package-version';
    if (
      object === 'manifest' &&
      key !== undefined &&
      dependencySection.test(key)
    )
      return 'dependency-section';
    if (object === 'source-text') return object;
  }
  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);
    if (
      binding !== undefined &&
      (binding.path.isImportDefaultSpecifier() ||
        binding.path.isImportNamespaceSpecifier()) &&
      binding.path.parentPath.isImportDeclaration()
    ) {
      const file = binding.path.parentPath.node.source.value;
      if (manifestPath.test(file) && !/(?:^|\/)fixtures?\//u.test(file))
        return 'manifest';
    }
  }
  if (!path.isCallExpression()) return undefined;
  const method = callName(path);
  if (method === undefined) return undefined;
  const callee = path.get('callee');
  const args = path.get('arguments');
  const receiver = callee.isMemberExpression()
    ? callee.get('object')
    : undefined;
  if (lists.has(method)) return 'directory';
  if (reads.has(method) || method === 'require') {
    const file = pathStrings(args[0]).join('/');
    if (manifestPath.test(file) && !/(?:^|\/)fixtures?\//u.test(file))
      return 'manifest';
    if (
      reads.has(method) &&
      implementationPath.test(file) &&
      !outputPath.test(file)
    )
      return 'source-text';
  }
  if (
    method === 'parse' &&
    receiver?.isIdentifier({ name: 'JSON' }) === true &&
    from(args[0]) === 'manifest'
  )
    return 'manifest';
  if (filters.has(method) && from(receiver) === 'directory') return 'directory';
  if (
    rawChecks.has(method) &&
    (from(receiver) === 'source-text' ||
      (['test', 'exec'].includes(method) && from(args[0]) === 'source-text'))
  )
    return 'source-text';
  return undefined;
}

/**
 * @param {Path|undefined} actual
 * @param {Path|undefined} expected
 * @param {string|undefined} method
 */
function comparison(actual, expected, method) {
  const node = resolve(expected)?.node;
  const value = node !== undefined && 'value' in node ? node.value : undefined;
  const kind = origin(actual);
  if (kind === 'source-text') return kind;
  if (
    method === undefined ||
    (!equality.has(method) && method !== 'toHaveLength')
  )
    return undefined;
  if (
    kind === 'package-version' &&
    typeof value === 'string' &&
    exactVersion.test(value)
  )
    return kind;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    if (
      kind === 'file-count' ||
      (kind === 'directory' && method === 'toHaveLength')
    )
      return 'file-count';
  }
  return undefined;
}

/** @param {CallPath} path */
function assertion(path) {
  const callee = path.get('callee');
  const args = path.get('arguments');
  const method = member(callee);
  const object =
    callee.isMemberExpression() || callee.isOptionalMemberExpression()
      ? callee.get('object')
      : undefined;
  if (
    callee.isIdentifier({ name: 'assert' }) ||
    (method !== undefined &&
      assertMethods.has(method) &&
      object?.isIdentifier({ name: 'assert' }) === true)
  ) {
    return (
      assertedComparison(args[0], args[1], method) ??
      (method !== undefined && equality.has(method)
        ? comparison(args[1], args[0], method)
        : undefined)
    );
  }
  if (method === undefined || method === '' || object === undefined)
    return undefined;
  /** @type {Path} */
  let expect = object;
  while (expect.isMemberExpression()) expect = expect.get('object');
  if (!expect.isCallExpression() || callName(expect) !== 'expect')
    return undefined;
  return assertedComparison(expect.get('arguments')[0], args[0], method);
}

/**
 * @param {string} file
 * @param {string} source
 */
function findings(file, source) {
  if (!/\b(?:assert|expect)\b/u.test(source)) return [];
  const typed = /\.[cm]?tsx?$/u.test(file);
  /** @type {('decorators-legacy' | 'typescript' | 'jsx')[]} */
  const plugins = ['decorators-legacy'];
  if (typed) plugins.push('typescript');
  if (!typed || file.endsWith('.tsx')) plugins.push('jsx');
  const ast = parseSync(source, {
    filename: file,
    configFile: false,
    babelrc: false,
    sourceType: 'unambiguous',
    parserOpts: { plugins, allowReturnOutsideFunction: true },
  });
  if (ast === null) throw new Error(`No AST for ${file}`);
  /** @type {Finding[]} */
  const found = [];
  traverse(ast, {
    CallExpression(path) {
      const rule = assertion(path);
      if (rule === undefined) return;
      if (path.node.loc == null) throw new Error(`Missing location in ${file}`);
      const fingerprint = JSON.stringify(path.node, (key, value) =>
        metadata.has(key) ? undefined : value,
      );
      found.push({
        rule,
        fingerprint,
        line: path.node.loc.start.line,
        message: guidance[rule],
      });
    },
  });
  return found;
}

module.exports = { findings };
