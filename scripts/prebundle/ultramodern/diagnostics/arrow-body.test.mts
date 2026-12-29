import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrowBody } from './arrow-body.mts';
import { rewrite } from './edits.mts';

const rules = new Map([[377084, arrowBody]]);
const prefix = 'const f = () => ';
const findings = [
  {
    line: 1,
    column: prefix.length + 1,
    code: 377084,
    message:
      'This arrow function block only returns an expression and can use a concise body. effect(unnecessaryArrowBlock)',
  },
];
const apply = (text: string, file = 'sample.ts') =>
  rewrite(file, text, findings, rules);

test('keeps the expression intact and groups ambiguous bodies', () => {
  for (const [expression, expected, file] of [
    ['a ? b : c', 'a ? b : c'],
    ['fn(/* keep */ x)', 'fn(/* keep */ x)'],
    ['{ x: 1 }.x', '({ x: 1 }.x)'],
    ['{ x }', '({ x })'],
    ['first(), last()', '(first(), last())'],
    ['x as T', '(x as T)'],
    ['<T>x', '(<T>x)'],
    ['<X />', '(<X />)', 'sample.tsx'],
  ] as const) {
    const result = apply(`${prefix}{\n  return ${expression};\n};`, file);
    assert.equal(result, `${prefix}${expected};`);
    assert.equal(apply(result, file), result);
  }
});

test('leaves comments, directives, missing values and ASI boundaries alone', () => {
  for (const body of [
    '{ /* note */ return x; }',
    '{ return /* note */ x; }',
    '{ return x; // note\n}',
    '{ "use strict"; return x; }',
    '{ return; }',
    '{ return\nx; }',
    '{ return x; }\n(fn)();',
  ]) {
    const input = prefix + body;
    assert.equal(apply(input), input);
  }
});
