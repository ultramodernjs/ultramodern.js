import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { reconstructSidecarRecipe } from '../../ultramodern-supply/verify-sidecars.mjs';
import { sidecarProfileRecipes } from '../sidecar-profiles.mjs';

const requireHtml = createRequire(
  new URL(
    '../../ultramodern-production-readiness/package.json',
    import.meta.url,
  ),
);
const { Window } = await import(requireHtml.resolve('happy-dom'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'redact-unchanged-'));
const window = new Window({ settings: { disableJavaScriptEvaluation: true } });
const installed = [];
for (const key of Object.getOwnPropertyNames(window)) {
  if (key in globalThis) continue;
  Object.defineProperty(globalThis, key, {
    configurable: true,
    get: () => window[key],
  });
  installed.push(key);
}
let react;
let h;
let Boundary;
let createRoot;
let flushSync;
let renders;
let set;

before(async () => {
  await reconstructSidecarRecipe(sidecarProfileRecipes('tanstack-redact')[0], {
    materializeTo: root,
  });
  const load = file => import(pathToFileURL(path.join(root, 'dist', file)));
  react = await load('react/index.js');
  h = react.createElement;
  Boundary = class extends react.Component {
    state = { error: null };
    static getDerivedStateFromError(error) {
      return { error };
    }
    render() {
      return this.state.error ? h('em', null, 'failed') : this.props.children;
    }
  };
  ({ createRoot } = await load('dom/client.js'));
  ({ flushSync } = await load('dom/index.js'));
});
after(() => {
  for (const key of installed) delete globalThis[key];
  window.close();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  renders = {};
  set = {};
});

/** Counts its renders and exposes its state setter under its name. */
function State({ name, children, view }) {
  const [value, setValue] = react.useState(0);
  set[name] = setValue;
  renders[name] = (renders[name] ?? 0) + 1;
  return h('div', { id: name, 'data-value': value }, view?.(value), children);
}
function mount(t, element) {
  const container = window.document.createElement('div');
  window.document.body.append(container);
  const tree = createRoot(container, { onCaughtError() {} });
  flushSync(() => tree.render(element));
  t.after(() => {
    tree.unmount();
    container.remove();
  });
  return container;
}
const value = (container, name) =>
  container.querySelector(`#${name}`)?.getAttribute('data-value');
function promised() {
  const entry = { done: false, ...Promise.withResolvers() };
  return {
    read() {
      if (!entry.done) throw entry.promise;
    },
    async release() {
      entry.done = true;
      entry.resolve();
      await delay(5);
    },
  };
}

for (const [label, wrap] of [
  ['a plain tree', children => children],
  [
    'error and Suspense boundaries',
    children =>
      h(Boundary, null, h(react.Suspense, { fallback: 'wait' }, children)),
  ],
]) {
  test(`an update leaves unchanged children alone in ${label}`, t => {
    const container = mount(
      t,
      wrap(
        h(State, { name: 'outer' }, h('p', null, h(State, { name: 'inner' }))),
      ),
    );
    flushSync(() => set.outer(1));
    assert.equal(value(container, 'outer'), '1');
    assert.deepEqual(renders, { outer: 2, inner: 1 });
  });
}

test('an element kept by useMemo renders once', t => {
  function Memoized() {
    const [count, setCount] = react.useState(0);
    set.memoized = setCount;
    const kept = react.useMemo(() => h(State, { name: 'kept' }), []);
    return h('div', null, count, kept);
  }
  const container = mount(t, h(Memoized));
  flushSync(() => set.memoized(1));
  assert.equal(container.textContent, '1');
  assert.equal(renders.kept, 1);
});

test('a changed context reaches consumers below unchanged elements', t => {
  const Theme = react.createContext('none');
  const seen = [];
  function Consumer() {
    const theme = react.useContext(Theme);
    seen.push(theme);
    return h('b', null, theme);
  }
  function Provider({ children }) {
    const [theme, setTheme] = react.useState('light');
    set.theme = setTheme;
    return h(Theme.Provider, { value: theme }, children);
  }
  const container = mount(
    t,
    h(
      Provider,
      null,
      h(
        State,
        { name: 'between' },
        h(Boundary, null, h(react.Suspense, null, h(Consumer))),
      ),
    ),
  );
  flushSync(() => set.theme('dark'));
  assert.equal(container.querySelector('b').textContent, 'dark');
  assert.deepEqual(seen, ['light', 'dark']);
  assert.equal(renders.between, 1);
});

test('updates in one batch reach every component', t => {
  const container = mount(
    t,
    h(State, { name: 'a' }, h(State, { name: 'b' }, h(State, { name: 'c' }))),
  );
  flushSync(() => {
    set.c(1);
    set.a(1);
  });
  assert.deepEqual(
    ['a', 'b', 'c'].map(name => value(container, name)),
    ['1', '0', '1'],
  );
  assert.deepEqual(renders, { a: 2, b: 1, c: 2 });
});

for (const memo of [false, true]) {
  test(`a suspended update resumes below ${memo ? 'React.memo' : 'unchanged elements'}`, async t => {
    const data = promised();
    const Pass = memo
      ? react.memo(() => h(State, { name: 'reader', view: read }))
      : ({ children }) => h('section', null, children);
    const read = count => {
      if (count) data.read();
      return count;
    };
    const container = mount(
      t,
      h(
        react.Suspense,
        { fallback: h('i', null, 'wait') },
        h(
          Pass,
          null,
          memo ? undefined : h(State, { name: 'reader', view: read }),
        ),
      ),
    );
    flushSync(() => set.reader(1));
    assert.equal(container.querySelector('i')?.textContent, 'wait');
    await data.release();
    assert.equal(container.querySelector('i'), null);
    assert.equal(value(container, 'reader'), '1');
  });
}

test('an abandoned transition leaves no item behind in a grown list', async t => {
  const data = promised();
  function List({ items }) {
    const [count, setCount] = react.useState(2);
    set.count = setCount;
    return h('ul', null, items.slice(0, count));
  }
  const items = ['a', 'b', 'c'].map(name =>
    h('li', { key: name }, h(State, { name })),
  );
  const container = mount(
    t,
    h(
      react.Suspense,
      { fallback: 'wait' },
      h(List, { items }),
      h(State, { name: 'reader', view: count => count && data.read() }),
    ),
  );
  react.startTransition(() => {
    set.count(3);
    set.reader(1);
  });
  await delay(5);
  assert.equal(container.querySelectorAll('li').length, 2);
  await data.release();
  assert.equal(container.querySelectorAll('li').length, 3);
  assert.ok(container.querySelector('#c'), 'the new item has its content');
});

test('an error rolls back only the failed update', t => {
  const container = mount(
    t,
    h(
      State,
      { name: 'outer' },
      h(
        Boundary,
        null,
        h(State, {
          name: 'broken',
          view: count => {
            if (count) throw new Error('broken');
            return 'fine';
          },
        }),
      ),
      h(State, { name: 'sibling' }),
    ),
  );
  flushSync(() => {
    set.outer(1);
    set.broken(1);
    set.sibling(1);
  });
  assert.equal(container.querySelector('em').textContent, 'failed');
  assert.equal(value(container, 'outer'), '1');
  assert.equal(value(container, 'sibling'), '1');
});

test('a controlled field keeps its value when only its parent updates', async t => {
  const seen = [];
  const onChange = event => {
    seen.push(
      event.target.type === 'checkbox'
        ? event.target.checked
        : event.target.value,
    );
    set.form(count => count + 1);
  };
  const Fields = () => [
    h('input', { key: 1, id: 'text', value: 'fixed', onChange }),
    h('input', {
      key: 2,
      id: 'box',
      type: 'checkbox',
      checked: false,
      onChange,
    }),
    h('textarea', { key: 3, id: 'area', value: 'area', onChange }),
  ];
  const container = mount(t, h(State, { name: 'form' }, h(Fields)));
  const edit = async (id, key, next, type) => {
    const field = container.querySelector(`#${id}`);
    field[key] = next;
    field.dispatchEvent(new window.Event(type, { bubbles: true }));
    await delay(5);
    return field[key];
  };
  assert.equal(await edit('text', 'value', 'typed', 'input'), 'fixed');
  assert.equal(await edit('box', 'checked', true, 'change'), false);
  assert.equal(await edit('area', 'value', 'typed', 'input'), 'area');
  assert.deepEqual(seen, ['typed', true, 'typed'], 'handlers read the edit');
  assert.equal(value(container, 'form'), '3');
});
