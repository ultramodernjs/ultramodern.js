import ts from '@typescript/typescript6';
import type { Rule } from './edits.mts';

const logical = (node: ts.BinaryExpression) =>
  node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
  node.operatorToken.kind === ts.SyntaxKind.BarBarToken;

// Either operand can escape unchanged unless the entire chain is a test.
const isTest = (node: ts.Expression): boolean => {
  const { parent } = node;
  if (
    ts.isParenthesizedExpression(parent) ||
    (ts.isBinaryExpression(parent) && logical(parent))
  ) {
    return isTest(parent);
  }
  if (ts.isPrefixUnaryExpression(parent)) {
    return parent.operator === ts.SyntaxKind.ExclamationToken;
  }
  if (ts.isConditionalExpression(parent) || ts.isForStatement(parent)) {
    return parent.condition === node;
  }
  return (
    (ts.isIfStatement(parent) ||
      ts.isWhileStatement(parent) ||
      ts.isDoStatement(parent)) &&
    parent.expression === node
  );
};

// A string-only report can describe `string | false`: Effect accepts the
// boolean member. Boolean(x) would then erase the compiler's narrowing of x.
// Check later uses of the receiver too, including after an early return.
function mayNarrow(node: ts.Expression, source: ts.SourceFile): boolean {
  let base = node;
  while (
    ts.isParenthesizedExpression(base) ||
    ts.isNonNullExpression(base) ||
    ts.isAsExpression(base) ||
    ts.isTypeAssertionExpression(base) ||
    ts.isSatisfiesExpression(base) ||
    ts.isPropertyAccessExpression(base) ||
    ts.isElementAccessExpression(base)
  )
    base = base.expression;
  if (base.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (!ts.isIdentifier(base)) return false;
  const name = base.text;
  const later = (part: ts.Node): boolean => {
    if (part.end <= node.end) return false;
    if (ts.isIdentifier(part)) return part.text === name;
    return ts.forEachChild(part, later) === true;
  };
  return later(ts.findAncestor(node, ts.isFunctionLike) ?? source);
}

export const condition: Rule = (node, source, message) => {
  // Boolean() loses flow narrowing for nullable references and unknowns.
  // Only accept a single primitive diagnostic across all project contexts.
  if (
    !/^Unexpected `(?:string|number|bigint)` type in condition, expected strictly a boolean instead\. effect\(strictBooleanExpressions\)$/u.test(
      message,
    )
  )
    return;
  if (!ts.isExpression(node) || !isTest(node) || mayNarrow(node, source))
    return;
  // The result of `guard(x) && x.length` is a number or false. Its report
  // starts at guard(x), the same position as the *boolean* narrowing call.
  // Never guess that the diagnostic belongs to the left operand.
  if (
    (ts.isBinaryExpression(node) && logical(node)) ||
    (ts.isBinaryExpression(node.parent) &&
      logical(node.parent) &&
      node.parent.left === node)
  )
    return;
  if (
    (ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Boolean') ||
    (ts.isPrefixUnaryExpression(node) &&
      node.operator === ts.SyntaxKind.ExclamationToken) ||
    (ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.CommaToken))
  )
    return;
  const start = node.getStart(source);
  const end = node.getEnd();
  return [
    { start, end: start, text: 'Boolean(' },
    { start: end, end, text: ')' },
  ];
};
