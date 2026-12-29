import type { FederationInstance } from '@modern-js/renderer-core/federation';
import type { RendererIdentity } from '@modern-js/renderer-core/identity';
import { createRequestSession } from '@modern-js/renderer-core/session';
import { Window } from 'happy-dom';
import { createElement as createWidgetElement } from 'octane';
import {
  createContext,
  createElement,
  ssrHtml,
  useContext,
} from 'octane/server';
import { decodeOctaneSSRDocument } from '../../../../tests/ultramodern-renderers/octane-federation/fixtures.mjs';
import { federatedComponent } from '../src/federation';
import { renderOctaneApplication } from '../src/server';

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
const createSession = () =>
  createRequestSession({
    request: new Request('https://host.test/'),
    identity,
    platform: { kind: 'node', bindings: {} },
  });

const host = (
  loadRemote: (id: string) => Promise<unknown>,
  label = 'remote',
) => ({
  loadRemote: remoteLoader(loadRemote),
  remoteHandler: {
    idToRemoteMap: { 'remote/Widget': { name: 'remote', expose: './Widget' } },
  },
  moduleCache: new Map([['remote', { remoteInfo: { name: 'remote' } }]]),
  snapshotHandler: {
    getGlobalRemoteInfo: () => ({
      remoteSnapshot: {
        publicPath: `https://${label}.test/`,
        remoteEntry: 'remoteEntry.js',
        modules: [
          {
            modulePath: './Widget',
            assets: {
              js: { sync: ['widget.js'] },
              css: { sync: ['widget.css'], async: ['widget.css'] },
            },
          },
        ],
      },
    }),
  },
});

const document = {
  documentId: 'federation-doc',
  nativeHydrationBuildId: 'host-native-build',
};
const fallback = () =>
  createElement('p', { 'data-fallback': '' }, 'Waiting for remote');

test('streams native remote HTML, props and provider context with styles before its segment', async () => {
  const Theme = createContext('missing');
  const instance = host(() =>
    Promise.resolve({
      default: (props: { label: string }) =>
        createElement('button', null, `${props.label}: ${useContext(Theme)}`),
    }),
  );
  const Widget = federatedComponent<{ label: string }>('remote/Widget', {
    fallback,
  });
  const response = await renderOctaneApplication({
    session: createSession(),
    App: () =>
      createElement(Theme, {
        value: 'host theme',
        children: createWidgetElement(Widget, { label: 'host props' }),
      }),
    federation: { instance: () => instance },
    document: { ...document, nonce: 'mf-nonce' },
  });
  const html = await response.text();
  expect(html).toContain('host props: host theme');
  expect(html).toContain('https://remote.test/widget.css');
  expect(html.indexOf('https://remote.test/widget.css')).toBeLessThan(
    html.indexOf('host props: host theme'),
  );
  expect(html).toContain('nonce="mf-nonce"');
  expect(html).toMatch(/<\/body><\/html>$/);
});

test('same remote siblings receive native publisher descriptors for this document', async () => {
  const loadRemote = rstest.fn(() => import('./fixtures/federation-publisher'));
  const Widget = federatedComponent<{ label: string; initial: number }>(
    'remote/Widget',
  );
  const response = await renderOctaneApplication({
    session: createSession(),
    App: () => [
      createWidgetElement(Widget, { key: 'first', label: 'first', initial: 3 }),
      createWidgetElement(Widget, {
        key: 'second',
        label: 'second',
        initial: 9,
      }),
    ],
    federation: { instance: () => host(loadRemote) },
    document,
  });
  // Native lazy SSR sends inert JSON segments plus same-document completion
  // markers. Parse only completed segments; document.write does not run them.
  const { markup, segments } = decodeOctaneSSRDocument(await response.text());
  expect(segments.length).toBeGreaterThan(0);
  const descriptors = Array.from(
    markup.matchAll(
      /<script\b(?=[^>]*\bdata-octane-publisher\b)[^>]*>([\s\S]*?)<\/script>/gu,
    ),
    ([, payload]) => {
      if (payload === undefined) throw new Error('Missing publisher payload');
      return JSON.parse(payload);
    },
  );
  expect(descriptors).toHaveLength(2);
  for (const descriptor of descriptors) {
    expect(descriptor.publisherKey).toBe('remote/Widget');
    expect(descriptor.documentId).toBe(document.documentId);
    expect(descriptor.streamBuildId).toBe(document.nativeHydrationBuildId);
    expect(descriptor.identifierPrefix).toContain('-publisher-');
  }
  expect(descriptors[0].ownerKey).not.toBe(descriptors[1].ownerKey);
  const window = new Window();
  try {
    window.document.write(markup);
    const buttons = [
      ...window.document.querySelectorAll('button[data-publisher]'),
    ];
    expect(buttons.map(button => button.textContent)).toEqual([
      'first: 3',
      'second: 9',
    ]);
    expect(buttons.map(button => button.id)).toEqual(
      descriptors.map(descriptor =>
        expect.stringContaining(descriptor.identifierPrefix),
      ),
    );
    expect(loadRemote).toHaveBeenCalledTimes(1);
  } finally {
    await window.happyDOM.close();
  }
});

test('concurrent requests using one component retain their own host and asset snapshots', async () => {
  const Widget = federatedComponent('remote/Widget', { fallback });
  const render = async (label: string) => {
    const session = createSession();
    const instance = host(async () => {
      await new Promise(resolve =>
        setTimeout(resolve, label === 'first' ? 20 : 0),
      );
      return { default: () => ssrHtml(`<b>${label}</b>`) };
    }, label);
    return (
      await renderOctaneApplication({
        session,
        App: () => createWidgetElement(Widget),
        federation: { instance: () => instance },
        document: { ...document, documentId: label },
      })
    ).text();
  };
  const [first, second] = await Promise.all([
    render('first'),
    render('second'),
  ]);
  expect(first).toContain('<b>first</b>');
  expect(first).toContain('https://first.test/widget.css');
  expect(first).not.toContain('https://second.test/');
  expect(second).toContain('<b>second</b>');
  expect(second).toContain('https://second.test/widget.css');
  expect(second).not.toContain('https://first.test/');
});

test('streams the assets captured with its module after the native snapshot advances', async () => {
  const instance = host(
    () =>
      Promise.resolve({
        default: () => ssrHtml('<b>captured remote</b>'),
      }),
    'admitted',
  );
  Object.defineProperty(
    instance,
    Symbol.for('ultramodern.federation.load-with-capture'),
    {
      value: async (id: string, capture: (module: unknown) => unknown) => {
        const module = await instance.loadRemote(id);
        const captured = capture(module);
        instance.snapshotHandler.getGlobalRemoteInfo = host(
          () => Promise.resolve(null),
          'replacement',
        ).snapshotHandler.getGlobalRemoteInfo;
        return { module, captured };
      },
    },
  );
  const Widget = federatedComponent('remote/Widget', { fallback });
  const response = await renderOctaneApplication({
    session: createSession(),
    App: () => createWidgetElement(Widget),
    federation: { instance: () => instance },
    document,
  });
  const html = await response.text();
  expect(html).toContain('<b>captured remote</b>');
  expect(html).toContain('https://admitted.test/widget.css');
  expect(html).not.toContain('https://replacement.test/');
});

test('the native server applies a remote component default prop', async () => {
  const Widget = federatedComponent<{ label?: string }>('remote/Widget');
  const Remote = Object.assign(
    (props: { label?: string }) => createElement('b', null, props.label),
    {
      defaultProps: { label: 'native server default' },
    },
  );
  const response = await renderOctaneApplication({
    session: createSession(),
    App: () => createWidgetElement(Widget),
    federation: {
      instance: () => host(() => Promise.resolve({ default: Remote })),
    },
    document,
  });
  expect(await response.text()).toContain('<b>native server default</b>');
});

test('a failed or timed-out remote renders the native fallback and makes the document uncacheable', async () => {
  const logged = rstest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const loadRemote of [
      () => Promise.reject(new Error('remote offline')),
      () => new Promise(() => {}),
    ]) {
      const session = createSession();
      const instance = host(loadRemote);
      const Widget = federatedComponent('remote/Widget', {
        fallback,
        timeout: 30,
      });
      const response = await renderOctaneApplication({
        session,
        App: () => createWidgetElement(Widget),
        federation: { instance: () => instance },
        document,
        responsePolicy: {
          kind: 'document',
          status: 200,
          headers: [['content-type', 'text/html; charset=utf-8']],
          cache: { mode: 'public', maxAgeSeconds: 30 },
        },
      });
      const html = await response.text();
      expect(html).toContain('Waiting for remote');
      expect(html).not.toContain('widget.css');
      expect(response.status).toBe(200);
      expect((await session.completion).fallback).toBe(true);
      expect((await session.completion).cacheEligible).toBe(false);
    }
  } finally {
    logged.mockRestore();
  }
});

test('browser loader functions never run on the server', async () => {
  const load = rstest.fn(() =>
    Promise.resolve({
      default: () => createElement('b', null, 'remote'),
    }),
  );
  const Widget = federatedComponent(load, { fallback });
  const logged = rstest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await renderOctaneApplication({
      session: createSession(),
      App: () => createWidgetElement(Widget),
      document,
    });
    expect(await response.text()).toContain('Waiting for remote');
    expect(load).not.toHaveBeenCalled();
  } finally {
    logged.mockRestore();
  }
});

test('canceling a pending remote retires native rendering without leaking its late result into another request', async () => {
  const Widget = federatedComponent('remote/Widget', { fallback });
  const {
    promise: pending,
    resolve,
  }: {
    promise: Promise<{ default: () => unknown }>;
    resolve: (module: { default: () => unknown }) => void;
  } = Promise.withResolvers<{ default: () => unknown }>();
  const session = createSession();
  const cleanup = rstest.fn();
  session.registerCleanup(cleanup);
  const response = await renderOctaneApplication({
    session,
    App: () => createWidgetElement(Widget),
    federation: { instance: () => host(() => pending, 'abandoned') },
    document,
  });
  const reader = response.body!.getReader();
  await reader.read();
  await reader.read();
  await reader.cancel('consumer disconnected');
  expect((await session.completion).state).toBe('aborted');
  expect(cleanup).toHaveBeenCalledTimes(1);
  resolve({ default: () => createElement('b', null, 'abandoned') });
  const replacement = await renderOctaneApplication({
    session: createSession(),
    App: () => createWidgetElement(Widget),
    federation: {
      instance: () =>
        host(
          () =>
            Promise.resolve({
              default: () => createElement('b', null, 'replacement'),
            }),
          'replacement',
        ),
    },
    document: { ...document, documentId: 'replacement' },
  });
  const html = await replacement.text();
  expect(html).toContain('replacement.test/widget.css');
  expect(html).toContain('<b>replacement</b>');
  expect(html).not.toContain('abandoned');
});

test('missing browser asset metadata fails the native boundary rather than sending an unstyled remote', async () => {
  const Widget = federatedComponent('remote/Widget', { fallback });
  const logged = rstest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await renderOctaneApplication({
      session: createSession(),
      App: () => createWidgetElement(Widget),
      federation: {
        instance: () => ({
          loadRemote: remoteLoader(() =>
            Promise.resolve({
              default: () => createElement('b', null, 'unstyled'),
            }),
          ),
        }),
      },
      document,
    });
    const html = await response.text();
    expect(html).toContain('Waiting for remote');
    expect(html).not.toContain('unstyled');
    expect(logged).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        message: expect.stringContaining('browser assets'),
      }),
    );
  } finally {
    logged.mockRestore();
  }
});
