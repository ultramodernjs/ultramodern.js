import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { reconstructSidecarRecipe } from '../../ultramodern-supply/verify-sidecars.mjs';
import { sidecarProfileRecipes } from '../sidecar-profiles.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'redact-siblings-'));
/** @typedef {import('react').ReactNode} Child */
/** @typedef {{name:string, children?:Child}} ItemProps */
/** @typedef {PromiseWithResolvers<void> & {name:string, done:boolean}} Entry */
/** @typedef {{signal?: AbortSignal, onError?: (error: Error) => void}} RenderOptions */
/** @typedef {(items: Pick<ReturnType<typeof source>, 'Item'>) => Child} Build */
/** @param {string} file */
const load = file => import(pathToFileURL(path.join(root, 'dist', file)).href);
/** @type {typeof import('react').createElement} */
let h;
/** @type {typeof import('react')} */
let react;
/** @type {{
 * renderToReadableStream(tree: Child, options?: RenderOptions): Promise<ReadableStream<Uint8Array> & {allReady: Promise<void>}>,
 * renderToString(tree: Child): string
 * }} */
let server;

before(async () => {
  const [recipe] = sidecarProfileRecipes('tanstack-redact');
  assert.ok(recipe);
  await reconstructSidecarRecipe(recipe, {
    materializeTo: root,
  });
  react = await load('react/index.js');
  h = react.createElement;
  server = await load('server/index.js');
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

/**
 * Data that components read by name. A round is everything requested before
 * the renderer has nothing left to do; `render` releases one round at a time.
 */
function source({ ready = false } = {}) {
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  /** @type {string[][]} */
  const rounds = [];
  /** @type {Entry[]} */
  let requested = [];
  /** @param {string} name */
  function read(name) {
    if (ready) return;
    let entry = entries.get(name);
    if (entry === undefined) {
      entry = { name, done: false, ...Promise.withResolvers() };
      entries.set(name, entry);
      requested.push(entry);
    }
    if (!entry.done) throw entry.promise;
  }
  /** @param {ItemProps} props */
  function Item({ name, children }) {
    read(name);
    return h('i', null, name, children);
  }
  async function idle() {
    for (let i = 0; i < 5; i++) await turn();
  }
  async function release(only = requested) {
    requested = requested.filter(entry => !only.includes(entry));
    for (const entry of only) {
      entry.done = true;
      entry.resolve();
    }
    await idle();
  }
  /** @param {Child} tree
   * @param {RenderOptions} [options] */
  async function render(tree, options) {
    const pending = server.renderToReadableStream(tree, options);
    pending.catch(() => {});
    await idle();
    while (requested.length > 0) {
      rounds.push(requested.map(entry => entry.name).sort());
      await release();
    }
    const stream = await pending;
    await stream.allReady;
    return new Response(stream).text();
  }
  return { Item, entries, idle, read, release, render, rounds };
}

/** Suspending must not change the HTML a render with ready data produces. */
/** @param {Build} build
 * @param {string[][]} rounds */
async function assertSameHtml(build, rounds) {
  const ready = source({ ready: true });
  const expected = await ready.render(build(ready));
  const waiting = source();
  assert.equal(await waiting.render(build(waiting)), expected);
  assert.deepEqual(waiting.rounds, rounds);
  return expected;
}

test('suspended siblings start in one round at the root and in a boundary', async () => {
  /** @type {Build} */
  const tree = ({ Item }) =>
    h(
      'main',
      null,
      h(Item, { name: 'a' }),
      h(
        'div',
        null,
        h('p', null, h(Item, { name: 'b' })),
        h(Item, { name: 'c' }),
      ),
      h(Item, { name: 'd' }),
    );
  const rounds = [['a', 'b', 'c', 'd']];
  assert.equal(
    await assertSameHtml(tree, rounds),
    '<main><i>a</i><div><p><i>b</i></p><i>c</i></div><i>d</i></main>',
  );
  await assertSameHtml(
    items => h(react.Suspense, { fallback: 'wait' }, tree(items)),
    rounds,
  );
});

test('children found after a wait start together in the next round', async () => {
  await assertSameHtml(
    ({ Item }) =>
      h(
        'main',
        null,
        h(
          Item,
          { name: 'a' },
          h(Item, { name: 'a1' }),
          h(Item, { name: 'a2' }),
        ),
        h(Item, { name: 'b' }, h(Item, { name: 'b1' })),
      ),
    [
      ['a', 'b'],
      ['a1', 'a2', 'b1'],
    ],
  );
});

test('nested boundaries behind a suspended sibling start early and keep their ids', async () => {
  const html = await assertSameHtml(
    ({ Item }) =>
      h(
        'main',
        null,
        h(Item, { name: 'a' }),
        h(
          react.Suspense,
          { fallback: 'one' },
          h(Item, { name: 'b' }),
          h(react.Suspense, { fallback: 'two' }, h(Item, { name: 'c' })),
        ),
        h(react.Suspense, { fallback: 'three' }, h(Item, { name: 'd' })),
      ),
    [['a', 'b', 'c', 'd']],
  );
  assert.equal(new Set(html.match(/<!--\$\d+-->/gu)).size, 3);
});

test('context, select, useId, text separators and stylesheet order survive the early start', async () => {
  const Theme = react.createContext('default');
  const html = await assertSameHtml(
    ({ Item }) => {
      /** @param {{name:string}} props */
      const Label = ({ name }) =>
        h('b', { id: react.useId(), title: react.useContext(Theme) }, name);
      /** @param {{href:string}} props */
      const Styled = ({ href }) =>
        h('link', { rel: 'stylesheet', href, precedence: 'app' });
      return h(
        'main',
        null,
        'one',
        'two',
        h(
          Theme.Provider,
          { value: 'dark' },
          h(
            Item,
            { name: 'a' },
            h(Label, { name: 'x' }),
            h(Styled, { href: '/a.css' }),
          ),
        ),
        'three',
        h(Label, { name: 'y' }),
        h(Styled, { href: '/b.css' }),
        h(
          'select',
          { defaultValue: '2' },
          h('option', { value: '1' }, h(Item, { name: 'b' })),
          h('option', { value: '2' }, 'second'),
        ),
        h(
          'select',
          { defaultValue: '1' },
          h('option', { value: '1' }, 'first'),
        ),
        'four',
        'five',
      );
    },
    [['a', 'b']],
  );
  assert.match(html, /\/a\.css.*\/b\.css/su);
  assert.match(html, /one<!-- -->two<i>/u);
  assert.match(html, /four<!-- -->five/u);
  assert.match(html, /title="dark"[^>]*>x.*title="default"[^>]*>y/u);
  assert.equal(html.match(/selected=""/gu)?.length, 2);
});

test('text rendered by a discarded sibling does not leak into the fallback', async () => {
  const { Item, release } = source();
  const stream = await server.renderToReadableStream(
    h(react.Suspense, { fallback: 'wait' }, h(Item, { name: 'a' }), 'tail'),
  );
  const reader = stream.getReader();
  const shell = new TextDecoder().decode((await reader.read()).value);
  assert.match(shell, /<\/template>wait<!--\/\$-->/u);
  await release();
  await reader.cancel();
});

test('errors after a wait are reported once, by the retry, in tree order', async () => {
  /** @type {string[]} */
  const errors = [];
  const { Item, render, rounds } = source();
  /** @param {{name:string}} props */
  const Bad = ({ name }) => {
    throw new Error(name);
  };
  /** @param {string} fallback
   * @param {...Child} children */
  const boundary = (fallback, ...children) =>
    h(react.Suspense, { fallback }, ...children);
  const html = await render(
    h(
      'main',
      null,
      h(Item, { name: 'a' }),
      boundary('one', h(Bad, { name: 'first' })),
      boundary('two', h(Item, { name: 'b' }), h(Bad, { name: 'second' })),
      boundary('three', h(Bad, { name: 'third' })),
    ),
    { onError: error => errors.push(error.message) },
  );
  assert.deepEqual(rounds, [['a', 'b']]);
  assert.deepEqual(errors, ['first', 'second', 'third']);
  assert.equal(html.match(/<!--\$E\d+-->/gu)?.length, 3);
});

test('an error in front of every wait surfaces without starting its siblings', async () => {
  const { Item, entries } = source();
  const Bad = () => {
    throw new Error('bad');
  };
  await assert.rejects(
    server.renderToReadableStream(
      h('main', null, h(Bad), h(Item, { name: 'a' })),
    ),
    /^Error: bad$/u,
  );
  assert.equal(entries.size, 0);
});

test('a sibling that never settles does not hide an earlier error', async () => {
  const { read, Item, entries, idle, release } = source();
  /** @type {string[]} */
  const errors = [];
  const Guard = () => {
    read('guard');
    throw new Error('denied');
  };
  const stream = await server.renderToReadableStream(
    h(
      react.Suspense,
      { fallback: 'wait' },
      h(Guard),
      h(Item, { name: 'never' }),
    ),
    { onError: error => errors.push(error.message) },
  );
  await idle();
  assert.deepEqual([...entries.keys()].sort(), ['guard', 'never']);
  const entry = entries.get('guard');
  assert.ok(entry);
  await release([entry]);
  await stream.allReady;
  assert.deepEqual(errors, ['denied']);
  assert.match(await new Response(stream).text(), /<!--\$E0-->wait/u);
});

test('abort ends siblings that never settle and reports the reason once', async () => {
  /** @type {((children: Child[]) => Child)[]} */
  const wrappers = [
    children => h(react.Suspense, { fallback: 'wait' }, ...children),
    children => h('main', null, ...children),
  ];
  for (const wrap of wrappers) {
    const { Item, idle } = source();
    /** @type {Error[]} */
    const errors = [];
    const controller = new AbortController();
    const pending = server.renderToReadableStream(
      wrap([h(Item, { name: 'a' }), h(Item, { name: 'b' })]),
      { signal: controller.signal, onError: error => errors.push(error) },
    );
    const outcome = pending.then(
      stream => stream.allReady,
      error => error,
    );
    await idle();
    const reason = new Error('client left');
    controller.abort(reason);
    await outcome;
    assert.deepEqual(errors, [reason]);
  }
});

test('early sibling rejections reach onError once in tree order', async () => {
  const { Item, entries, idle, release } = source();
  /** @type {string[]} */
  const errors = [];
  /** @typedef {PromiseWithResolvers<never> & {error?: Error}} Failure */
  /** @type {Record<string, Failure>} */
  const failure = {};
  // Throws a bare promise nobody else observes, then its error.
  /** @param {{slot:string}} props */
  const Fails = ({ slot }) => {
    /** @type {Failure} */
    const state = (failure[slot] ??= Promise.withResolvers());
    if (state.error !== undefined) throw state.error;
    throw state.promise;
  };
  const stream = await server.renderToReadableStream(
    h(
      react.Suspense,
      { fallback: 'wait' },
      h(Item, { name: 'a' }),
      h(react.Suspense, { fallback: 'inner' }, h(Fails, { slot: 'inner' })),
      h(Fails, { slot: 'outer' }),
    ),
    { onError: error => errors.push(error.message) },
  );
  for (const slot of ['inner', 'outer']) {
    const state = failure[slot];
    assert.ok(state);
    state.error = new Error(slot);
    state.reject(state.error);
  }
  await idle();
  assert.deepEqual(errors, []);
  const entry = entries.get('a');
  assert.ok(entry);
  await release([entry]);
  await stream.allReady;
  assert.deepEqual(errors, ['inner', 'outer']);
});

test('renderToString still stops at the first suspension, which it never retries', () => {
  const { Item, entries } = source();
  assert.match(
    server.renderToString(
      h(
        react.Suspense,
        { fallback: 'wait' },
        h(Item, { name: 'a' }),
        h(Item, { name: 'b' }),
      ),
    ),
    /wait/u,
  );
  assert.deepEqual([...entries.keys()], ['a']);
});

test('a page whose siblings suspended together hydrates in place', async t => {
  /** @param {{name:string}} props */
  const Field = ({ name }) =>
    h('label', { id: react.useId() }, name, h('input', { name }));
  /** @type {Build} */
  const build = ({ Item }) =>
    h(
      'main',
      null,
      'lead',
      h(Item, { name: 'a' }, h(Field, { name: 'x' })),
      h(
        react.Suspense,
        { fallback: 'wait' },
        h(Item, { name: 'b' }),
        'tail',
        h(Field, { name: 'y' }),
      ),
      h(Item, { name: 'c' }),
    );
  const { rounds, render, ...items } = source();
  const html = await render(build(items));
  assert.deepEqual(rounds, [['a', 'b', 'c']]);

  const { Window } = await import(
    createRequire(
      new URL(
        '../../ultramodern-production-readiness/package.json',
        import.meta.url,
      ),
    ).resolve('happy-dom')
  );
  const window = new Window();
  const installed = Object.getOwnPropertyNames(window).filter(
    key => !(key in globalThis),
  );
  for (const key of installed)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      get: () => window[key],
    });
  t.after(() => {
    for (const key of installed)
      assert.ok(Reflect.deleteProperty(globalThis, key));
    window.close();
  });
  /** @type {typeof import('react-dom/client')} */
  const { hydrateRoot } = await load('dom/client.js');
  const container = window.document.createElement('div');
  window.document.body.append(container);
  container.innerHTML = html;
  const inputs = [...container.querySelectorAll('input')];
  /** @type {unknown[]} */
  const errors = [];
  const tree = hydrateRoot(container, build(source({ ready: true })), {
    onRecoverableError: error => errors.push(error),
  });
  await turn();
  assert.deepEqual(errors, []);
  assert.equal(inputs.length, 2);
  assert.deepEqual([...container.querySelectorAll('input')], inputs);
  tree.unmount();
});
