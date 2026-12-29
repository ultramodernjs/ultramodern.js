/**
 * @typedef {{type: string, parent?: Ancestor | null, declare?: boolean, params?: Ancestor[], body?: unknown}} Ancestor
 * @typedef {Ancestor & {type: 'Identifier', name: string}} Identifier
 * @typedef {Identifier | {type: 'ObjectPattern' | 'ArrayPattern' | 'MemberExpression'}} Target
 * @typedef {Target | {type: 'AssignmentPattern', left: Target}} Binding
 * @typedef {{properties: ({type: 'Property', value: Binding} | {type: 'RestElement', argument: Binding})[]}} Pattern
 * @typedef {{identifiers: Identifier[], references: {isRead(): boolean}[], eslintUsed?: boolean}} Variable
 * @typedef {{variables: Variable[], upper: Scope | null}} Scope
 * @typedef {{getScope(identifier: Identifier): Scope}} SourceCode
 * @typedef {{sourceCode: SourceCode, report(issue: {node: Identifier, messageId: 'unused', data: {name: string}}): void}} Context
 */

/** Find the binding itself so a read of a shadowed name does not count as use.
 * @param {SourceCode} sourceCode
 * @param {Identifier} identifier
 */
function findVariable(sourceCode, identifier) {
  /** @type {Scope | null} */
  let scope = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.variables.find(binding =>
      binding.identifiers.includes(identifier),
    );
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return undefined;
}

/** Exports and signature-only parameters are consumed outside this body.
 * @param {Identifier} identifier
 */
function isExternalBinding(identifier) {
  /** @type {Ancestor} */
  let node = identifier;
  while (node.parent != null) {
    const parent = node.parent;
    if (parent.type === 'VariableDeclaration') {
      return (
        parent.declare === true ||
        parent.parent?.type === 'ExportNamedDeclaration'
      );
    }
    if (parent.params?.includes(node) === true) return !Boolean(parent.body);
    node = parent;
  }
  return false;
}

/** @param {Variable | undefined} variable */
function isUsed(variable) {
  return (
    variable?.eslintUsed === true ||
    variable?.identifiers.some(isExternalBinding) === true ||
    variable?.references.some(reference => reference.isRead()) === true
  );
}

const noUnusedDestructuring = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow unused object destructuring bindings hidden by an underscore prefix.',
    },
    schema: [],
    messages: {
      unused:
        "Destructured binding '{{name}}' is unused. Remove the unused destructuring instead of hiding it with an underscore prefix.",
    },
  },
  /** @param {Context} context */
  create(context) {
    /** @type {Pattern[]} */
    const patterns = [];
    const { sourceCode } = context;

    return {
      /** @param {Pattern} node */
      ObjectPattern(node) {
        patterns.push(node);
      },
      'Program:exit'() {
        for (const pattern of patterns) {
          const rest = pattern.properties.find(
            property => property.type === 'RestElement',
          );
          const usesRest =
            rest?.argument.type === 'Identifier' &&
            isUsed(findVariable(sourceCode, rest.argument));

          for (const property of pattern.properties) {
            if (property.type !== 'Property' && property.type !== 'RestElement')
              continue;
            if (property.type === 'Property' && usesRest) continue;

            let binding =
              property.type === 'RestElement'
                ? property.argument
                : property.value;
            if (binding.type === 'AssignmentPattern') binding = binding.left;
            if (binding.type !== 'Identifier' || !binding.name.startsWith('_'))
              continue;

            const variable = findVariable(sourceCode, binding);
            if (variable === undefined || isUsed(variable)) continue;
            context.report({
              node: binding,
              messageId: 'unused',
              data: { name: binding.name },
            });
          }
        }
      },
    };
  },
};

export const modernLintPlugin = {
  meta: { name: 'modern-js-repository-lint' },
  rules: { 'no-unused-destructuring': noUnusedDestructuring },
};
