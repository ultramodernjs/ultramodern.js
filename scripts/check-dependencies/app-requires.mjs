import { parseSync, traverse } from '@babel/core';

// These composition hooks take their resolution base from the consuming app.
// Do not infer ownership from the plugin name or from createRequire alone:
// the same file can also resolve framework dependencies from import.meta.url.
const composition =
  'packages/solutions/ultramodern-app-tools/src/native-composition/';
export const appRequireOwners = new Map([
  [`${composition}native-i18n.ts`, 'context'],
  [`${composition}native-module-federation.ts`, 'federation'],
  [`${composition}workspace-preset.ts`, 'zephyrBuildPlugin'],
]);

/**
 * @param {import('@babel/core').NodePath} call
 * @param {string} owner
 */
function isAppCall(call, owner) {
  if (!call.isCallExpression() || call.node.arguments.length !== 1)
    return false;
  const callee = call.get('callee');
  if (
    !callee.isIdentifier({ name: 'require' }) &&
    !callee.matchesPattern('require.resolve')
  )
    return false;
  const binding = call.scope.getBinding('require');
  if (
    binding?.kind !== 'const' ||
    !binding.constant ||
    !binding.path.isVariableDeclarator()
  )
    return false;
  const init = binding.path.get('init');
  if (
    !init.isCallExpression() ||
    !init.get('callee').referencesImport('node:module', 'createRequire') ||
    init.node.arguments.length !== 1
  )
    return false;
  const [base] = init.get('arguments');
  if (base === undefined) return false;
  if (owner === 'zephyrBuildPlugin') {
    const parameter = base.scope.getBinding('from');
    return (
      base.isIdentifier({ name: 'from' }) &&
      parameter?.kind === 'param' &&
      parameter.constant &&
      parameter.scope.path.parentPath?.isVariableDeclarator() === true &&
      parameter.scope.path.parentPath.get('id').isIdentifier({ name: owner })
    );
  }
  const directory = base.scope.getBinding('appDirectory');
  if (directory?.constant !== true) return false;
  if (owner === 'context') {
    if (
      !directory.path.isVariableDeclarator() ||
      !directory.path.get('id').isObjectPattern()
    )
      return false;
    const context = directory.path.get('init');
    if (
      !context.isCallExpression() ||
      !context.get('callee').matchesPattern('api.getAppContext')
    )
      return false;
  } else if (
    owner !== 'federation' ||
    directory.kind !== 'param' ||
    !directory.scope.path.isFunctionDeclaration() ||
    !['resolveModuleFederationPlugin', 'resolveNodeRuntimePlugin'].includes(
      directory.scope.path.node.id?.name ?? '',
    )
  )
    return false;
  if (!base.isCallExpression()) return false;
  const join = base.get('callee');
  return (
    join.matchesPattern('path.join') &&
    (join.isMemberExpression() || join.isOptionalMemberExpression()) &&
    join.get('object').referencesImport('node:path', 'default') &&
    base.node.arguments.length === 2 &&
    base.get('arguments.0').isIdentifier({ name: 'appDirectory' }) &&
    base.get('arguments.1').isStringLiteral({ value: 'package.json' })
  );
}

/**
 * @param {string} source
 * @param {string} owner
 */
export function appOnlyRequests(source, owner) {
  const ast = parseSync(source, {
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ['typescript'] },
  });
  /** @type {Set<string>} */
  const app = new Set();
  /** @type {Set<string>} */
  const other = new Set();
  if (ast === null) return app;
  // Cruiser coalesces requests. A second occurrence outside the proven binding
  // must keep the diagnostic, including imports and shadowed require calls.
  traverse(ast, {
    StringLiteral(path) {
      (isAppCall(path.parentPath, owner) && path.listKey === 'arguments'
        ? app
        : other
      ).add(path.node.value);
    },
    TemplateLiteral({ node }) {
      if (node.expressions.length === 0) {
        const cooked = node.quasis[0]?.value.cooked;
        if (typeof cooked === 'string') other.add(cooked);
      }
    },
  });
  return app.difference(other);
}
