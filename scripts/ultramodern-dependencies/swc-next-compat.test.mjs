import assert from 'node:assert/strict';
import { createRequire, SourceMap } from 'node:module';
import { isAbsolute } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const isolatedEntry = process.env['SWC_NEXT_CORE_ENTRY'];
const isolated = isolatedEntry !== undefined && isolatedEntry !== '';
if (isolated && !isAbsolute(isolatedEntry)) {
  throw new TypeError('SWC_NEXT_CORE_ENTRY must be an absolute module path');
}
const entry = isolated ? pathToFileURL(isolatedEntry).href : '@swc-next/core';
const { transformSync } = await import(entry);
assert.equal(
  typeof transformSync,
  'function',
  'SWC Next must export transformSync',
);

const requireHelpers = createRequire(
  isolated
    ? entry
    : new URL('../../packages/cli/builder/package.json', import.meta.url),
);
const requireRuntime = createRequire(
  isolated
    ? entry
    : new URL(
        '../../packages/runtime/plugin-runtime/package.json',
        import.meta.url,
      ),
);

/**
 * @param {string} code
 * @param {{require?: (id: string) => unknown, $RefreshReg$?: (value: unknown, name: string) => void}} globals
 */
function evaluateCommonJs(code, globals = {}) {
  /** @type {Record<string, unknown>} */
  const exports = {};
  runInNewContext(code, { exports, ...globals });
  return exports;
}

const component =
  'export function Panel(props: { name: string }) { return <p>{props.name}</p>; }';

test('erases TypeScript syntax and keeps ESM exports for BFF consumers', async () => {
  const { code, map } = transformSync(
    'type Value = { count: number }; export const value: Value = { count: 7 };',
    { filename: 'handler.ts' },
  );
  const { value } = await import(
    `data:text/javascript,${encodeURIComponent(code)}`
  );
  assert.deepEqual(value, { count: 7 });
  assert.equal(map, undefined);
});

test('lowers TSX and registers the exported component only in refresh builds', () => {
  for (const development of [false, true]) {
    const { code } = transformSync(component, {
      filename: 'Panel.tsx',
      transformer: {
        module: 'commonjs',
        jsx: { development, refresh: development },
      },
    });
    /** @type {string[]} */
    const imports = [];
    /** @type {[unknown, string][]} */
    const registrations = [];
    /** @param {string} tag @param {{children: string}} props */
    const jsx = (tag, props) => [tag, props.children];
    const { Panel } = evaluateCommonJs(code, {
      require(id) {
        imports.push(id);
        return development ? { jsxDEV: jsx } : { jsx };
      },
      $RefreshReg$(value, name) {
        registrations.push([value, name]);
      },
    });
    assert(typeof Panel === 'function');
    assert.deepEqual(Panel({ name: 'Modern' }), ['p', 'Modern']);
    assert.deepEqual(imports, [
      development ? 'react/jsx-dev-runtime' : 'react/jsx-runtime',
    ]);
    assert.deepEqual(registrations, development ? [[Panel, 'Panel']] : []);
  }
});

test('applies legacy decorators using real SWC helpers in CommonJS output', () => {
  const { code } = transformSync(
    'function mark(target: any) { target.marked = 7; } @mark export class Subject {}',
    {
      filename: 'subject.ts',
      transformer: { decorators: { version: 'legacy' }, module: 'commonjs' },
    },
  );
  const { Subject } = evaluateCommonJs(code, { require: requireHelpers });
  assert(typeof Subject === 'function' && 'marked' in Subject);
  assert.equal(Subject.marked, 7);
});

test('lowers nullish syntax for Chrome 70 and returns a usable structured source map', () => {
  const source =
    '\nexport const read = (input?: { value: number }) => input?.value ?? 4;';
  const options = { filename: 'input.ts', sourceMap: true };
  const { code, map } = transformSync(source, {
    ...options,
    transformer: { target: { chrome: '70' }, module: 'commonjs' },
  });
  assert.doesNotMatch(code, /\?\.|\?\?/);
  assert.match(transformSync(source, options).code, /\?\..*\?\?/);
  const { read } = evaluateCommonJs(code);
  assert(typeof read === 'function');
  assert.equal(read(undefined), 4);
  assert.equal(read({ value: 0 }), 0);
  assert.equal(map.version, 3);
  assert.deepEqual(map.sourcesContent, [source]);
  /** @type {string[]} */
  const lines = code.split('\n');
  const line = lines.findIndex(part => part.includes('const read'));
  assert.notEqual(line, -1);
  const generated = lines[line];
  assert(generated !== undefined);
  const origin = new SourceMap(map).findEntry(line, generated.indexOf('read'));
  assert('originalSource' in origin && 'originalLine' in origin);
  assert.equal(origin.originalSource, 'input.ts');
  assert.equal(origin.originalLine, 1);
});

test('rejects invalid TypeScript with the filename and diagnostic span', () => {
  assert.throws(
    () => transformSync('export const broken: = ;', { filename: 'bad.ts' }),
    error => {
      assert(error instanceof SyntaxError);
      assert.match(error.message, /bad\.ts:1:22/u);
      assert('diagnostics' in error && Array.isArray(error.diagnostics));
      assert.ok(
        error.diagnostics.some(
          ({ severity, start, end }) =>
            severity === 'error' && start === 21 && end === 22,
        ),
      );
      return true;
    },
  );
});

test('does not accept the existing loadable-components WASM plugin configuration', () => {
  const source =
    'import loadable from "@loadable/component"; export const View = loadable(() => import("./view"));';
  const options = { filename: 'view.tsx' };
  const plugins = [
    [
      requireRuntime.resolve('@swc/plugin-loadable-components'),
      {
        signatures: [{ name: 'default', from: '@loadable/component' }],
      },
    ],
  ];
  assert.ok(transformSync(source, options).code);
  assert.throws(
    () =>
      transformSync(source, {
        ...options,
        jsc: { experimental: { plugins } },
      }),
    TypeError,
  );
  assert.throws(
    () =>
      transformSync(source, {
        ...options,
        transformer: { plugins },
      }),
    TypeError,
  );
});

test('does not accept the existing Rspack React Compiler configuration', () => {
  const options = { filename: 'Panel.tsx' };
  assert.ok(transformSync(component, options).code);
  assert.throws(
    () =>
      transformSync(component, {
        ...options,
        jsc: { transform: { reactCompiler: true } },
      }),
    TypeError,
  );
  assert.throws(
    () =>
      transformSync(component, {
        ...options,
        transformer: { reactCompiler: true },
      }),
    TypeError,
  );
});
