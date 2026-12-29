import type * as ts from 'typescript/ast';
import type { Checker } from 'typescript/sync';

type TypeScriptAst = typeof import('typescript/ast');
type TypeScriptApi = typeof import('typescript/sync');

export type ModernBuildTarget = 'browser' | 'node';

const FEDERATION_RUNTIME = '@module-federation/modern-js-v3/runtime';
const FEDERATION_MEMBER_LOADERS = new Set(['loadRemote', 'loadShare']);

/**
 * `import.meta.env.MODERN_TARGET`, the framework build target. The React
 * composition defines it as `'browser'` or `'node'` for every bundler
 * environment, so a strict comparison is a compile-time constant that
 * dead-code elimination folds per target. `import.meta` cannot be rebound by
 * application code, and generated type checking admits it where Effect's
 * `processEnv` diagnostic rejects `process.env`.
 */
export function isBuildTargetAccess(
  typescript: TypeScriptAst,
  node: ts.Node,
): node is ts.PropertyAccessExpression {
  if (
    !typescript.isPropertyAccessExpression(node) ||
    node.questionDotToken !== undefined ||
    node.name.text !== 'MODERN_TARGET'
  )
    return false;
  const env = node.expression;
  return (
    typescript.isPropertyAccessExpression(env) &&
    env.questionDotToken === undefined &&
    env.name.text === 'env' &&
    typescript.isMetaProperty(env.expression) &&
    env.expression.keywordToken === typescript.SyntaxKind.ImportKeyword &&
    env.expression.name.text === 'meta'
  );
}

/**
 * Compiler evidence for shell source that loads remotes through the native
 * Module Federation instance inside a browser build-target branch.
 */
export function createNativeShellRuntimeEvidence(
  typescript: TypeScriptAst,
  typescriptApi: TypeScriptApi,
  checker: Checker,
  sourceFile: ts.SourceFile,
) {
  const unwrapParentheses = (node: ts.Node) => {
    while (typescript.isParenthesizedExpression(node)) node = node.expression;
    return node;
  };

  const isBuildTargetLiteral = (node: ts.Node) =>
    typescript.isStringLiteral(node) &&
    (node.text === 'browser' || node.text === 'node');

  /** The target a strict `import.meta.env.MODERN_TARGET === '<target>'` names. */
  const buildTargetComparison = (
    node: ts.Node,
  ): ModernBuildTarget | undefined => {
    node = unwrapParentheses(node);
    if (
      !typescript.isBinaryExpression(node) ||
      node.operatorToken.kind !== typescript.SyntaxKind.EqualsEqualsEqualsToken
    )
      return undefined;
    const literal = isBuildTargetAccess(typescript, node.left)
      ? node.right
      : isBuildTargetAccess(typescript, node.right)
        ? node.left
        : undefined;
    return literal !== undefined && isBuildTargetLiteral(literal)
      ? ((literal as ts.StringLiteral).text as ModernBuildTarget)
      : undefined;
  };

  const conjuncts = (node: ts.Node): ts.Node[] => {
    node = unwrapParentheses(node);
    return typescript.isBinaryExpression(node) &&
      node.operatorToken.kind === typescript.SyntaxKind.AmpersandAmpersandToken
      ? [...conjuncts(node.left), ...conjuncts(node.right)]
      : [node];
  };
  const requiresBrowserTarget = (condition: ts.Node) =>
    conjuncts(condition).some(
      conjunct => buildTargetComparison(conjunct) === 'browser',
    );

  /** Lexically inside the true branch of a browser-target condition. */
  const isBrowserGuarded = (node: ts.Node) => {
    for (let child = node; child.parent !== undefined; child = child.parent) {
      const parent = child.parent;
      if (
        typescript.isIfStatement(parent) &&
        parent.thenStatement === child &&
        requiresBrowserTarget(parent.expression)
      )
        return true;
      if (
        typescript.isConditionalExpression(parent) &&
        parent.whenTrue === child &&
        requiresBrowserTarget(parent.condition)
      )
        return true;
    }
    return false;
  };

  let federationInstanceTypeIds: Set<number> | undefined;
  // The ModuleFederation instance type is whatever this file's own reference
  // to the framework runtime returns from `getInstance`, after null checks.
  const federationInstanceTypes = () => {
    if (federationInstanceTypeIds !== undefined)
      return federationInstanceTypeIds;
    const typeIds = new Set<number>();
    const recordRuntime = (specifier: ts.Node) => {
      const runtime = checker.getSymbolAtLocation(specifier);
      const getInstance =
        runtime === undefined
          ? undefined
          : checker.getMemberInModuleExports(runtime, 'getInstance');
      const getInstanceType =
        getInstance === undefined
          ? undefined
          : checker.getTypeOfSymbol(getInstance);
      if (getInstanceType === undefined) return;
      for (const signature of checker.getSignaturesOfType(
        getInstanceType,
        typescriptApi.SignatureKind.Call,
      )) {
        const returnType = checker.getReturnTypeOfSignature(signature);
        const instanceType =
          returnType === undefined
            ? undefined
            : checker.getNonNullableType(returnType);
        if (
          instanceType !== undefined &&
          instanceType.getSymbol()?.name === 'ModuleFederation'
        )
          typeIds.add(instanceType.id);
      }
    };
    const visit = (node: ts.Node): void => {
      if (
        typescript.isImportDeclaration(node) &&
        typescript.isStringLiteralLikeNode(node.moduleSpecifier) &&
        node.moduleSpecifier.text === FEDERATION_RUNTIME &&
        node.importClause?.phaseModifier !== typescript.SyntaxKind.TypeKeyword
      ) {
        recordRuntime(node.moduleSpecifier);
      } else if (
        typescript.isCallExpression(node) &&
        node.expression.kind === typescript.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        node.arguments[0] !== undefined &&
        typescript.isStringLiteralLikeNode(node.arguments[0]) &&
        node.arguments[0].text === FEDERATION_RUNTIME
      ) {
        recordRuntime(node.arguments[0]);
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    federationInstanceTypeIds = typeIds;
    return typeIds;
  };

  /**
   * `instance.loadRemote(...)` / `instance.loadShare(...)` whose receiver the
   * checker types as the framework runtime's ModuleFederation instance, inside
   * a browser-target branch.
   */
  const isBrowserFederationMemberLoad = (node: ts.Node) => {
    if (!typescript.isCallExpression(node)) return false;
    const callee = unwrapParentheses(node.expression);
    if (
      !typescript.isPropertyAccessExpression(callee) ||
      !FEDERATION_MEMBER_LOADERS.has(callee.name.text)
    )
      return false;
    const receiverType = checker.getTypeAtLocation(callee.expression);
    return (
      receiverType !== undefined &&
      federationInstanceTypes().has(receiverType.id) &&
      isBrowserGuarded(node)
    );
  };

  return { isBrowserFederationMemberLoad };
}
