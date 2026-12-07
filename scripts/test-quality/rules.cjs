const { parseSync, traverse } = require('@babel/core');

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

function member(path) {
  if (!path?.isMemberExpression() && !path?.isOptionalMemberExpression())
    return undefined;
  const prop = path.get('property');
  if (prop.isStringLiteral()) return prop.node.value;
  if (!path.node.computed && prop.isIdentifier()) return prop.node.name;
  return undefined;
}

function name(path) {
  return path.isIdentifier() ? path.node.name : member(path);
}

// Follow immutable local aliases with Babel's lexical bindings. Do not follow
// imported helpers or arbitrary calls: a parser/executor ends raw provenance.
function resolve(path, seen = new Set()) {
  while (path?.node) {
    if (
      path.isAwaitExpression() ||
      path.isTSAsExpression() ||
      path.isTSNonNullExpression()
    ) {
      path = path.get(path.isAwaitExpression() ? 'argument' : 'expression');
      continue;
    }
    if (!path.isIdentifier()) return path;
    const binding = path.scope.getBinding(path.node.name);
    if (
      !binding?.constant ||
      !binding.path.isVariableDeclarator() ||
      !binding.path.get('id').isIdentifier() ||
      seen.has(binding)
    )
      return path;
    seen.add(binding);
    path = binding.path.get('init');
  }
  return path;
}

function callName(path) {
  const callee = path.get('callee');
  if (!callee.isIdentifier()) return member(callee);
  const binding = callee.scope.getBinding(callee.node.name);
  return binding?.path.isImportSpecifier()
    ? name(binding.path.get('imported'))
    : callee.node.name;
}

function assertedComparison(actual, expected, method) {
  const expression = resolve(actual);
  if (
    expression?.isBinaryExpression() &&
    ['===', '!=='].includes(expression.node.operator) &&
    (!method ||
      method === 'ok' ||
      typeof resolve(expected)?.node?.value === 'boolean')
  ) {
    const left = expression.get('left');
    const right = expression.get('right');
    return comparison(left, right, 'equal') || comparison(right, left, 'equal');
  }
  return comparison(actual, expected, method);
}

function pathStrings(path, depth = 0) {
  path = resolve(path);
  if (!path?.node || depth > 8) return [];
  if (path.isStringLiteral()) return [path.node.value];
  if (path.isTemplateLiteral())
    return [path.node.quasis.map(part => part.value.raw).join('*')];
  if (path.isCallExpression() || path.isNewExpression()) {
    return path.get('arguments').flatMap(arg => pathStrings(arg, depth + 1));
  }
  return [];
}

function origin(path, depth = 0) {
  path = resolve(path);
  if (!path?.node || depth > 12) return undefined;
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
    if (object === 'manifest' && dependencySection.test(key))
      return 'dependency-section';
    if (object === 'source-text') return object;
  }
  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);
    if (
      binding?.path.isImportDefaultSpecifier() ||
      binding?.path.isImportNamespaceSpecifier()
    ) {
      const file = binding.path.parent.source.value;
      if (manifestPath.test(file) && !/(?:^|\/)fixtures?\//u.test(file))
        return 'manifest';
    }
  }
  if (!path.isCallExpression()) return undefined;
  const method = callName(path);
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
    receiver?.isIdentifier({ name: 'JSON' }) &&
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

function comparison(actual, expected, method) {
  const value = resolve(expected)?.node?.value;
  const kind = origin(actual);
  if (kind === 'source-text') return kind;
  if (!equality.has(method) && method !== 'toHaveLength') return undefined;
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

function assertion(path) {
  const callee = path.get('callee');
  const args = path.get('arguments');
  const method = member(callee);
  if (
    callee.isIdentifier({ name: 'assert' }) ||
    (assertMethods.has(method) &&
      callee.get('object').isIdentifier({ name: 'assert' }))
  ) {
    return (
      assertedComparison(args[0], args[1], method) ||
      (equality.has(method) && comparison(args[1], args[0], method))
    );
  }
  if (!method) return undefined;
  let expect = callee.get('object');
  while (expect.isMemberExpression()) expect = expect.get('object');
  if (!expect.isCallExpression() || callName(expect) !== 'expect')
    return undefined;
  return assertedComparison(expect.get('arguments')[0], args[0], method);
}

function findings(file, source) {
  if (!/\b(?:assert|expect)\b/u.test(source)) return [];
  const typed = /\.[cm]?tsx?$/u.test(file);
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
  const found = [];
  traverse(ast, {
    CallExpression(path) {
      const rule = assertion(path);
      if (!rule) return;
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
