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
/** @typedef {import('react').ReactNode} Child */
/** @typedef {{children?: Child}} Children */
/** @typedef {import('react').Dispatch<import('react').SetStateAction<number>>} Setter */
/** @type {{Window: new(options:{settings:{disableJavaScriptEvaluation:boolean}}) => Window & typeof globalThis}} */
const { Window } = await import(requireHtml.resolve('happy-dom'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'redact-unchanged-'));
const window = new Window({ settings: { disableJavaScriptEvaluation: true } });
/** @type {string[]} */
const installed = [];
for (const key of Object.getOwnPropertyNames(window)) {
  if (key in globalThis) continue;
  Object.defineProperty(globalThis, key, {
    configurable: true,
    get: () => Reflect.get(window, key),
  });
  installed.push(key);
}
/** @type {typeof import('react')} */
let react;
/** @type {typeof import('react').createElement} */
let h;
/** @type {import('react').ComponentClass<Children>} */
let Boundary;
/** @type {typeof import('react-dom/client').createRoot} */
let createRoot;
/** @type {typeof import('react-dom').flushSync} */
let flushSync;
/** @type {Map<string, number>} */
let renders;
/** @type {Map<string, Setter>} */
let setters;

before(async () => {
  const [recipe] = sidecarProfileRecipes('tanstack-redact');
  assert.ok(recipe);
  await reconstructSidecarRecipe(recipe, {
    materializeTo: root,
  });
  /** @param {string} file */
  const load = file =>
    import(pathToFileURL(path.join(root, 'dist', file)).href);
  react = await load('react/index.js');
  h = react.createElement;
  /** @type {import('react').ComponentClass<Children, {error: unknown}>} */
  const Component = react.Component;
  class ErrorBoundary extends Component {
    /** @override @type {{error: unknown}} */
    state = { error: null };
    /** @override @param {unknown} error */
    static getDerivedStateFromError(error) {
      return { error };
    }
    /** @override */
    render() {
      return this.state.error !== null
        ? h('em', null, 'failed')
        : this.props.children;
    }
  }
  Boundary = ErrorBoundary;
  ({ createRoot } = await load('dom/client.js'));
  ({ flushSync } = await load('dom/index.js'));
});
after(() => {
  for (const key of installed) Reflect.deleteProperty(globalThis, key);
  window.close();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  renders = new Map();
  setters = new Map();
});

/** Counts its renders and exposes its state setter under its name.
 * @param {Children & {name: string, view?: (count: number) => Child}} props
 */
function State({ name, children, view }) {
  const [value, setValue] = react.useState(0);
  setters.set(name, setValue);
  renders.set(name, (renders.get(name) ?? 0) + 1);
  return h('div', { id: name, 'data-value': value }, view?.(value), children);
}
/** @param {string} name */
function setter(name) {
  const update = setters.get(name);
  assert.ok(update);
  return update;
}
/** @param {import('node:test').TestContext} t @param {Child} element */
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
/** @param {HTMLElement} container @param {string} name */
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
      entry.resolve(undefined);
      await delay(5);
    },
  };
}

/** @type {[string, (children: Child) => Child][]} */
const wrappers = [
  ['a plain tree', children => children],
  [
    'error and Suspense boundaries',
    children =>
      h(Boundary, null, h(react.Suspense, { fallback: 'wait' }, children)),
  ],
];
for (const [label, wrap] of wrappers) {
  test(`an update leaves unchanged children alone in ${label}`, t => {
    const container = mount(
      t,
      wrap(
        h(State, { name: 'outer' }, h('p', null, h(State, { name: 'inner' }))),
      ),
    );
    flushSync(() => setter('outer')(1));
    assert.equal(value(container, 'outer'), '1');
    assert.equal(renders.get('inner'), 1);
  });
}

test('an element kept by useMemo renders once', t => {
  function Memoized() {
    const [count, setCount] = react.useState(0);
    setters.set('memoized', setCount);
    const kept = react.useMemo(() => h(State, { name: 'kept' }), []);
    return h('div', null, count, kept);
  }
  const container = mount(t, h(Memoized));
  flushSync(() => setter('memoized')(1));
  assert.equal(container.textContent, '1');
  assert.equal(renders.get('kept'), 1);
});

test('a changed context reaches consumers below unchanged elements', t => {
  const Theme = react.createContext('none');
  function Consumer() {
    return h('b', null, react.useContext(Theme));
  }
  /** @type {((value: string) => void) | undefined} */
  let changeTheme;
  /** @param {Children} props */
  function Provider({ children }) {
    const [theme, setTheme] = react.useState('light');
    changeTheme = setTheme;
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
  assert.equal(container.querySelector('b')?.textContent, 'light');
  flushSync(() => {
    assert.ok(changeTheme);
    changeTheme('dark');
  });
  assert.equal(container.querySelector('b')?.textContent, 'dark');
  assert.equal(renders.get('between'), 1);
});

test('updates in one batch reach every component', t => {
  const container = mount(
    t,
    h(State, { name: 'a' }, h(State, { name: 'b' }, h(State, { name: 'c' }))),
  );
  flushSync(() => {
    setter('c')(1);
    setter('a')(1);
  });
  assert.deepEqual(
    ['a', 'b', 'c'].map(name => value(container, name)),
    ['1', '0', '1'],
  );
  assert.equal(renders.get('b'), 1);
});

for (const memo of [false, true]) {
  test(`a suspended update resumes below ${memo ? 'React.memo' : 'unchanged elements'}`, async t => {
    const data = promised();
    const Pass = memo
      ? react.memo(() => h(State, { name: 'reader', view: read }))
      : /** @param {Children} props */ ({ children }) =>
          h('section', null, children);
    /** @param {number} count */
    const read = count => {
      if (count !== 0) data.read();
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
    flushSync(() => setter('reader')(1));
    assert.equal(container.querySelector('i')?.textContent, 'wait');
    await data.release();
    assert.equal(container.querySelector('i'), null);
    assert.equal(value(container, 'reader'), '1');
  });
}

test('an abandoned transition leaves no item behind in a grown list', async t => {
  const data = promised();
  /** @param {{items: Child[]}} props */
  function List({ items }) {
    const [count, setCount] = react.useState(2);
    setters.set('count', setCount);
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
      h(State, {
        name: 'reader',
        view: count => {
          if (count === 0) return 0;
          data.read();
          return undefined;
        },
      }),
    ),
  );
  react.startTransition(() => {
    setter('count')(3);
    setter('reader')(1);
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
            if (count !== 0) throw new Error('broken');
            return 'fine';
          },
        }),
      ),
      h(State, { name: 'sibling' }),
    ),
  );
  flushSync(() => {
    setter('outer')(1);
    setter('broken')(1);
    setter('sibling')(1);
  });
  assert.equal(container.querySelector('em')?.textContent, 'failed');
  assert.equal(value(container, 'outer'), '1');
  assert.equal(value(container, 'sibling'), '1');
});

test('a controlled field keeps its value when only its parent updates', async t => {
  /** @type {(string | boolean)[]} */
  const seen = [];
  /** @param {import('react').ChangeEvent<HTMLInputElement | HTMLTextAreaElement>} event */
  const onChange = event => {
    seen.push(
      'checked' in event.target && event.target.type === 'checkbox'
        ? event.target.checked
        : event.target.value,
    );
    setter('form')(count => count + 1);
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
  /** @param {['text'|'area', 'value', string, 'input'] | ['box', 'checked', boolean, 'change']} args */
  const edit = async (...[id, key, next, type]) => {
    const field = container.querySelector(`#${id}`);
    assert.ok(
      field instanceof window.HTMLInputElement ||
        field instanceof window.HTMLTextAreaElement,
    );
    if (key === 'checked') {
      assert.ok(field instanceof window.HTMLInputElement);
      field.checked = next;
    } else field.value = next;
    field.dispatchEvent(new window.Event(type, { bubbles: true }));
    await delay(5);
    if (key === 'value') return field.value;
    assert.ok(field instanceof window.HTMLInputElement);
    return field.checked;
  };
  assert.equal(await edit('text', 'value', 'typed', 'input'), 'fixed');
  assert.equal(await edit('box', 'checked', true, 'change'), false);
  assert.equal(await edit('area', 'value', 'typed', 'input'), 'area');
  assert.deepEqual(seen, ['typed', true, 'typed'], 'handlers read the edit');
  assert.equal(value(container, 'form'), '3');
});
