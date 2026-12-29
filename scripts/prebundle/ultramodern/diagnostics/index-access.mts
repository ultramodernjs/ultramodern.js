import ts from '@typescript/typescript6';
import type { Rule } from './edits.mts';

function substitutionSensitive(expression: ts.Expression): boolean {
  while (true) {
    if (
      ts.isPropertyAccessExpression(expression) ||
      ts.isElementAccessExpression(expression) ||
      ts.isParenthesizedExpression(expression) ||
      ts.isNonNullExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isTypeAssertionExpression(expression) ||
      ts.isSatisfiesExpression(expression)
    ) {
      expression = expression.expression;
      continue;
    }
    return (
      ts.isMetaProperty(expression) ||
      (ts.isIdentifier(expression) &&
        /^(?:process|globalThis|window|global|module|exports|require|define|__.*|[A-Z][A-Z0-9_]*)$/u.test(
          expression.text,
        ))
    );
  }
}

export const indexAccess: Rule = (node, source, message) => {
  if (!ts.isIdentifier(node)) return;
  const access = node.parent;
  if (!ts.isPropertyAccessExpression(access) || access.name !== node) return;
  const key = node.text;
  if (
    key.length === 0 ||
    message !==
      `Property '${key}' comes from an index signature, so it must be accessed with ['${key}'].` ||
    substitutionSensitive(access.expression)
  )
    return;

  let outer = access;
  while (
    ts.isPropertyAccessExpression(outer.parent) &&
    outer.parent.expression === outer
  )
    outer = outer.parent;
  const parent = outer.parent;
  if (
    ts.isJsxOpeningElement(parent) ||
    ts.isJsxSelfClosingElement(parent) ||
    ts.isJsxClosingElement(parent)
  )
    return;
  const statement = ts.findAncestor(access, ts.isStatement) ?? access;
  if (
    /(?:biome-ignore|prettier-ignore|eslint-disable|@ts-(?:ignore|expect-error)|webpackIgnore|@vite-ignore)/u.test(
      statement.getFullText(source),
    )
  )
    return;

  const operator = access.getChildAt(1, source);
  if (
    operator.kind !== ts.SyntaxKind.DotToken &&
    operator.kind !== ts.SyntaxKind.QuestionDotToken
  )
    return;
  if (
    operator.getWidth(source) === 0 ||
    access.expression.getWidth(source) === 0
  )
    return;
  const start = node.getStart(source);
  const trivia = source.text.slice(operator.end, start);
  return [
    {
      start:
        access.questionDotToken !== undefined
          ? operator.end
          : operator.getStart(source),
      end: node.end,
      text: `${trivia}['${key}']`,
    },
  ];
};
