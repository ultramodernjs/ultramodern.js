import ts from '@typescript/typescript6';
import type { Rule } from './edits.mts';

export const arrowBody: Rule = (node, source, message) => {
  if (
    message !==
    'This arrow function block only returns an expression and can use a concise body. effect(unnecessaryArrowBlock)'
  )
    return;
  if (!ts.isBlock(node) || !ts.isArrowFunction(node.parent)) return;
  const [statement] = node.statements;
  if (
    node.statements.length !== 1 ||
    statement === undefined ||
    !ts.isReturnStatement(statement)
  )
    return;
  const { expression } = statement;
  if (expression === undefined) return;

  const start = node.getStart(source);
  const end = node.getEnd();
  const left = expression.getStart(source);
  const right = expression.getEnd();
  const { text } = source;
  if (
    left >= right ||
    !/^\{\s*return\s*$/u.test(text.slice(start, left)) ||
    !/^\s*;?\s*\}$/u.test(text.slice(right, end))
  )
    return;

  // A following statement can become part of a concise body across an ASI boundary.
  if (!/^\s*(?:[,;:)\]}]|$)/u.test(text.slice(end))) return;
  const wrap =
    text[left] === '{' ||
    text[left] === '<' ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    (ts.isBinaryExpression(expression) &&
      expression.operatorToken.kind === ts.SyntaxKind.CommaToken);
  return [
    { start, end: left, text: wrap ? '(' : '' },
    { start: right, end, text: wrap ? ')' : '' },
  ];
};
