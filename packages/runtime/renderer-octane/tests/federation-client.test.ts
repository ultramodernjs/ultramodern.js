import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import type { FederationInstance } from '@modern-js/renderer-core/federation';
import { loadFederatedModule } from '@modern-js/renderer-core/federation';
import type { RendererIdentity } from '@modern-js/renderer-core/identity';
import * as native from 'octane';
import {
  createContext,
  createElement,
  ErrorBoundary,
  hookSlots,
  lazy,
  memo,
  publisherBoundary,
  Suspense,
  useContext,
  useState,
} from 'octane';
import { installTestClock } from 'octane/testing';
import { mountOctaneApplication } from '../src/client';
import { federatedComponent } from '../src/federation';
import { FederationContext } from '../src/federation-context';
import { I18nContext } from '../src/i18n/context';
import { WorkerFederationContext } from '../src/worker-federation-context';
import { useOctaneWorkerContextKeys } from '../src/worker-federation-contexts';

const remoteLoader = (load: (id: string) => Promise<unknown>) =>
  rstest
    .mocked<FederationInstance['loadRemote']>(rstest.fn<() => Promise<null>>())
    .mockImplementation(load);

const identity: RendererIdentity = {
  renderer: 'octane',
  appId: 'federation-test',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'federation-build',
};

const waitFor = async (assertion: () => void) => {
  let failure: unknown;
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      assertion();
      return;
    } catch (error) {
      failure = error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  throw failure;
};

test('native Suspense shows the fallback and then the remote with host props and context', async () => {
  const Theme = createContext('missing');
  let resolve!: (module: {
    default: (props: { label: string }) => unknown;
  }) => void;
  const load = rstest.fn(() => {
    const remote = Promise.withResolvers<{
      default: (props: { label: string }) => unknown;
    }>();
    resolve = remote.resolve;
    return remote.promise;
  });
  const Widget = federatedComponent(load, {
    fallback: () => createElement('p', { 'data-pending': '' }, 'Loading'),
  });
  const container = document.createElement('div');
  document.body.append(container);
  const application = await mountOctaneApplication({
    container,
    identity,
    nativeHydrationBuildId: 'native-build',
    load: () =>
      Promise.resolve({
        default: () =>
          createElement(Theme, {
            value: 'host theme',
            children: createElement(Widget, { label: 'host props' }),
          }),
      }),
  });
  try {
    await waitFor(() =>
      expect(container.querySelector('[data-pending]')).not.toBeNull(),
    );
    resolve({
      default: props =>
        createElement('button', null, `${props.label}: ${useContext(Theme)}`),
    });
    await waitFor(() =>
      expect(container.textContent).toBe('host props: host theme'),
    );
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    application.dispose();
    container.remove();
  }
});

test('the uncompiled library wrapper registers and retires each mounted publisher independently', async () => {
  // The source test compiler also transforms imported library files. Evaluate the
  // actual library source with only Node's type stripping so this exercises the
  // same manual hook contract as the normally published, uncompiled wrapper.
  const source = stripTypeScriptTypes(
    readFileSync(path.join(__dirname, '../src/federation.ts'), 'utf8'),
  )
    .replace(
      /import\s*\{([^}]*)\}\s*from\s*['"]octane['"];?/u,
      'const {$1} = native;',
    )
    .replace(/^import[\s\S]*?;\r?$/gmu, '')
    .replace(
      'export function federatedComponent',
      'function federatedComponent',
    );
  const libraryFederatedComponent: typeof federatedComponent = new Function(
    'native',
    'loadFederatedModule',
    'FederationContext',
    'I18nContext',
    'WorkerFederationContext',
    'useOctaneWorkerContextKeys',
    `${source}\nreturn federatedComponent;`,
  )(
    native,
    loadFederatedModule,
    FederationContext,
    I18nContext,
    WorkerFederationContext,
    useOctaneWorkerContextKeys,
  );
  const registrations: ReturnType<typeof rstest.fn>[] = [];
  const register = rstest.fn(() => {
    const cleanup = rstest.fn();
    registrations.push(cleanup);
    return cleanup;
  });
  const Remote = (props: { label: string }) =>
    createElement('button', null, props.label);
  const instance = {
    loadRemote: remoteLoader(() => Promise.resolve({ default: Remote })),
    [Symbol.for('ultramodern.federation.browser-dev-boundary.v1')]: register,
  };
  const Widget = libraryFederatedComponent<{ label: string }>('remote/Widget');
  const App = (props: { first: boolean; label: string }) => [
    props.first && createElement(Widget, { key: 'first', label: props.label }),
    createElement(Widget, { key: 'second', label: 'second' }),
  ];
  const container = document.createElement('div');
  const errors: unknown[] = [];
  const clock = installTestClock();
  const handle = await mountOctaneApplication({
    container,
    identity,
    nativeHydrationBuildId: 'native-build',
    federation: { instance: () => instance },
    options: { onUncaughtError: error => errors.push(error) },
    load: () =>
      Promise.resolve({
        default: App,
        props: { first: true, label: 'first' },
      }),
  });
  try {
    await clock.settle();
    expect(errors).toEqual([]);
    expect(container.textContent).toBe('firstsecond');
    expect(register).toHaveBeenCalledTimes(2);
    const buttons = [...container.querySelectorAll('button')];
    expect(register.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['remote/Widget', Remote],
      ['remote/Widget', Remote],
    ]);
    handle.update({ default: App, props: { first: true, label: 'updated' } });
    await clock.settle();
    expect(container.textContent).toBe('updatedsecond');
    expect([...container.querySelectorAll('button')]).toEqual(buttons);
    expect(register).toHaveBeenCalledTimes(2);
    expect(registrations.map(cleanup => cleanup.mock.calls.length)).toEqual([
      0, 0,
    ]);
    handle.update({ default: App, props: { first: false, label: 'updated' } });
    await clock.advance(0);
    expect(container.textContent).toBe('second');
    // DOM removal commits before native passive-effect cleanup runs after paint.
    await clock.frame();
    expect(registrations.map(cleanup => cleanup.mock.calls.length)).toEqual([
      1, 0,
    ]);
    expect(container.querySelector('button')).toBe(buttons[1]);
    handle.dispose();
    expect(registrations.map(cleanup => cleanup.mock.calls.length)).toEqual([
      1, 1,
    ]);
    expect(errors).toEqual([]);
  } finally {
    handle.dispose();
    await clock.settle();
    clock.uninstall();
  }
});

test('two host bindings cannot share the same remote load cache', async () => {
  const Widget = federatedComponent('remote/Widget');
  const containers: HTMLDivElement[] = [];
  const loads = ['first host', 'second host'].map(label =>
    remoteLoader(() =>
      Promise.resolve({
        default: () => createElement('button', null, label),
      }),
    ),
  );
  const handles = await Promise.all(
    loads.map((loadRemote, index) => {
      const container = document.createElement('div');
      containers.push(container);
      return mountOctaneApplication({
        container,
        identity: { ...identity, appId: `host-${index}` },
        nativeHydrationBuildId: 'native-build',
        federation: { instance: () => ({ loadRemote }) },
        load: () => Promise.resolve({ default: () => createElement(Widget) }),
      });
    }),
  );
  try {
    await waitFor(() =>
      expect(containers.map(container => container.textContent)).toEqual([
        'first host',
        'second host',
      ]),
    );
    for (const load of loads)
      expect(load).toHaveBeenCalledExactlyOnceWith('remote/Widget');
  } finally {
    for (const handle of handles) handle.dispose();
  }
});

test('application updates preserve the loaded remote and its native state while changing props', async () => {
  const stateSlot = Symbol(hookSlots(1));
  const loadRemote = remoteLoader(() =>
    Promise.resolve({
      default: (props: { label: string }) => {
        const [count, update] = useState(0, stateSlot);
        return createElement(
          'button',
          { onClick: () => update(count + 1) },
          `${props.label}: ${count}`,
        );
      },
    }),
  );
  const Widget = federatedComponent<{ label: string }>('remote/Widget');
  const App = (props: { label: string }) => createElement(Widget, props);
  const container = document.createElement('div');
  const handle = await mountOctaneApplication({
    container,
    identity,
    nativeHydrationBuildId: 'native-build',
    federation: { instance: () => ({ loadRemote }) },
    load: () => Promise.resolve({ default: App, props: { label: 'first' } }),
  });
  try {
    await waitFor(() => expect(container.textContent).toBe('first: 0'));
    container.querySelector('button')!.click();
    await waitFor(() => expect(container.textContent).toBe('first: 1'));
    handle.update({ default: App, props: { label: 'updated' } });
    await waitFor(() => expect(container.textContent).toBe('updated: 1'));
    expect(loadRemote).toHaveBeenCalledTimes(1);
  } finally {
    handle.dispose();
  }
});

test('native publisher instances keep signal state and retire independently', async () => {
  const events: [string, string][] = [];
  const lifecycle = (event: 'mount' | 'cleanup', id: string) => {
    events.push([event, id]);
  };
  const loadRemote = remoteLoader(
    () => import('./fixtures/federation-publisher'),
  );
  const Widget = federatedComponent<{
    label: string;
    initial: number;
    lifecycle: typeof lifecycle;
  }>('remote/Widget');
  const App = (props: { first: boolean; label: string }) => [
    props.first &&
      createElement(Widget, {
        key: 'first',
        label: props.label,
        initial: 3,
        lifecycle,
      }),
    createElement(Widget, {
      key: 'second',
      label: 'second',
      initial: 9,
      lifecycle,
    }),
  ];
  const container = document.createElement('div');
  const handle = await mountOctaneApplication({
    container,
    identity,
    nativeHydrationBuildId: 'native-build',
    federation: { instance: () => ({ loadRemote }) },
    load: () =>
      Promise.resolve({
        default: App,
        props: { first: true, label: 'first' },
      }),
  });
  try {
    await waitFor(() => expect(events).toHaveLength(2));
    const first = container.querySelector<HTMLButtonElement>(
      '[data-publisher="first"]',
    )!;
    const second = container.querySelector<HTMLButtonElement>(
      '[data-publisher="second"]',
    )!;
    expect(first.id).toContain('-publisher-');
    expect(second.id).toContain('-publisher-');
    expect(first.id).not.toBe(second.id);
    first.click();
    await waitFor(() => expect(first.textContent).toBe('first: 4'));
    expect(second.textContent).toBe('second: 9');
    handle.update({ default: App, props: { first: true, label: 'updated' } });
    await waitFor(() => expect(first.textContent).toBe('updated: 4'));
    expect(container.querySelector('[data-publisher="updated"]')).toBe(first);
    expect(container.querySelector('[data-publisher="second"]')).toBe(second);
    expect(events).toEqual([
      ['mount', first.id],
      ['mount', second.id],
    ]);
    handle.update({ default: App, props: { first: false, label: 'updated' } });
    await waitFor(() => expect(events).toContainEqual(['cleanup', first.id]));
    expect(events.filter(([event]) => event === 'cleanup')).toEqual([
      ['cleanup', first.id],
    ]);
    expect(container.querySelector('[data-publisher="second"]')).toBe(second);
    second.click();
    await waitFor(() => expect(second.textContent).toBe('second: 10'));
    expect(loadRemote).toHaveBeenCalledTimes(1);
    handle.dispose();
    expect(events.filter(([event]) => event === 'cleanup')).toEqual([
      ['cleanup', first.id],
      ['cleanup', second.id],
    ]);
  } finally {
    handle.dispose();
  }
});

test('remote defaults and memo comparisons match an ordinary native publisher', async () => {
  const run = async (federated: boolean) => {
    const render = rstest.fn(
      (props: { label?: string | undefined; memoKey: number }) =>
        createElement('button', null, props.label),
    );
    const Remote = memo(
      Object.assign(render, { defaultProps: { label: 'native default' } }),
      (previous, incoming) => previous.memoKey === incoming.memoKey,
    );
    const Widget = federated
      ? federatedComponent<{ label?: string | undefined; memoKey: number }>(
          'remote/Widget',
        )
      : lazy(async () => ({
          // Compare the same native ownership boundary, not naked lazy: the
          // adapter must retain the publisher's own memo/default semantics.
          default: publisherBoundary(Remote, { publisherKey: 'remote/Widget' }),
        }));
    const App = (props: {
      label?: string | undefined;
      tick?: number;
      memoKey: number;
    }) => {
      const widget = createElement(Widget, {
        label: props.label,
        memoKey: props.memoKey,
      });
      return federated ? widget : createElement(Suspense, { children: widget });
    };
    const container = document.createElement('div');
    const handle = await mountOctaneApplication({
      container,
      identity,
      nativeHydrationBuildId: 'native-build',
      ...(federated
        ? {
            federation: {
              instance: () => ({
                loadRemote: remoteLoader(() =>
                  Promise.resolve({ default: Remote }),
                ),
              }),
            },
          }
        : {}),
      load: () =>
        Promise.resolve({ default: App, props: { tick: 1, memoKey: 0 } }),
    });
    try {
      await waitFor(() => expect(container.textContent).toBe('native default'));
      const initial = render.mock.calls.length;
      handle.update({ default: App, props: { tick: 2, memoKey: 0 } });
      await new Promise(resolve => setTimeout(resolve, 20));
      const unchanged = render.mock.calls.length;
      expect(container.textContent).toBe('native default');
      handle.update({
        default: App,
        props: { label: 'ignored props', memoKey: 0 },
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      const rejected = render.mock.calls.length;
      expect(container.textContent).toBe('native default');
      handle.update({
        default: App,
        props: { label: 'new props', memoKey: 1 },
      });
      await waitFor(() => expect(container.textContent).toBe('new props'));
      return [initial, unchanged, rejected, render.mock.calls.length];
    } finally {
      handle.dispose();
    }
  };
  const ordinary = await run(false);
  expect(ordinary).toEqual([1, 1, 1, 2]);
  expect(await run(true)).toEqual(ordinary);
});

test('a browser rejection reaches the native ErrorBoundary and a new application retries', async () => {
  const error = new Error('remote offline');
  const load = rstest.fn(() => Promise.reject(error));
  const Widget = federatedComponent(load);
  for (let run = 0; run < 2; run++) {
    const container = document.createElement('div');
    const failures: unknown[] = [];
    const application = await mountOctaneApplication({
      container,
      identity,
      nativeHydrationBuildId: 'native-build',
      load: () =>
        Promise.resolve({
          default: () =>
            createElement(ErrorBoundary, {
              fallback: (caught: unknown) => {
                failures.push(caught);
                return createElement('p', { 'data-error': '' }, String(caught));
              },
              children: createElement(Widget),
            }),
        }),
    });
    try {
      await waitFor(() =>
        expect(container.querySelector('[data-error]')?.textContent).toContain(
          'remote offline',
        ),
      );
      expect(failures).toContain(error);
    } finally {
      application.dispose();
    }
  }
  expect(load).toHaveBeenCalledTimes(2);
});

test('an invalid module and a missing host runtime reach the native ErrorBoundary', async () => {
  for (const [Widget, message] of [
    [federatedComponent('remote/Widget'), 'no Module Federation runtime'],
    [
      federatedComponent(async () => ({ default: 'invalid' }) as never),
      'must default-export a native component',
    ],
  ] as const) {
    const container = document.createElement('div');
    const application = await mountOctaneApplication({
      container,
      identity,
      nativeHydrationBuildId: 'native-build',
      load: () =>
        Promise.resolve({
          default: () =>
            createElement(ErrorBoundary, {
              fallback: (error: unknown) =>
                createElement('p', null, String(error)),
              children: createElement(Widget),
            }),
        }),
    });
    try {
      await waitFor(() => expect(container.textContent).toContain(message));
    } finally {
      application.dispose();
    }
  }
});

test('aborting a pending remote releases its root and cannot render into its replacement', async () => {
  const Widget = federatedComponent('remote/Widget');
  const { promise: pending, resolve } = Promise.withResolvers<{
    default: () => unknown;
  }>();
  const container = document.createElement('div');
  const abort = new AbortController();
  const old = await mountOctaneApplication({
    container,
    identity,
    nativeHydrationBuildId: 'native-build',
    signal: abort.signal,
    federation: {
      instance: () => ({ loadRemote: remoteLoader(() => pending) }),
    },
    load: () => Promise.resolve({ default: () => createElement(Widget) }),
  });
  abort.abort(new Error('application stopped'));
  const afterAbort = Promise.withResolvers<void>();
  queueMicrotask(afterAbort.resolve);
  await afterAbort.promise;
  const replacement = await mountOctaneApplication({
    container,
    identity,
    nativeHydrationBuildId: 'native-build',
    federation: {
      instance: () => ({
        loadRemote: remoteLoader(() =>
          Promise.resolve({
            default: () => createElement('b', null, 'replacement'),
          }),
        ),
      }),
    },
    load: () => Promise.resolve({ default: () => createElement(Widget) }),
  });
  try {
    resolve({ default: () => createElement('b', null, 'abandoned') });
    await waitFor(() => expect(container.textContent).toBe('replacement'));
    old.dispose();
    expect(container.textContent).toBe('replacement');
  } finally {
    replacement.dispose();
  }
});

test('captures the native host before an asynchronous application importer changes its binding', async () => {
  const Widget = federatedComponent('remote/Widget');
  const container = document.createElement('div');
  let current = {
    loadRemote: remoteLoader(() =>
      Promise.resolve({
        default: () => createElement('b', null, 'selected host'),
      }),
    ),
  };
  const application = await mountOctaneApplication({
    container,
    identity,
    nativeHydrationBuildId: 'native-build',
    federation: { instance: () => current },
    load: async () => {
      await Promise.resolve();
      current = {
        loadRemote: remoteLoader(() =>
          Promise.resolve({
            default: () => createElement('b', null, 'other host'),
          }),
        ),
      };
      return { default: () => createElement(Widget) };
    },
  });
  try {
    await waitFor(() => expect(container.textContent).toBe('selected host'));
  } finally {
    application.dispose();
  }
});

test('rejects invalid remote ids and nonpositive or infinite load limits', () => {
  expect(() => federatedComponent('Widget')).toThrow("'remote/Widget'");
  expect(() => federatedComponent(42 as never)).toThrow("'remote/Widget'");
  for (const timeout of [0, -1, Infinity, NaN]) {
    expect(() => federatedComponent('remote/Widget', { timeout })).toThrow(
      'positive number',
    );
  }
});
