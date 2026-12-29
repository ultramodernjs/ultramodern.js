import { createSyncHook } from '@modern-js/plugin';
import { runtime } from '@modern-js/plugin/runtime';
import {
  ModernI18nProvider,
  useModernI18n,
} from '@modern-js/plugin-i18n/runtime/consumer';
import type { I18nInstance } from '@modern-js/plugin-i18n/runtime/no-react-i18next';
import { I18nRouterNavigationProvider } from '@modern-js/plugin-i18n/runtime/no-react-i18next';
import type { RuntimeExtends } from '@modern-js/runtime';
import {
  InternalRuntimeContext,
  type RouterLifecycleContext,
  RuntimeContext,
} from '@modern-js/runtime/context';
import {
  createMemoryRouter,
  Link as ReactRouterLink,
  RouterProvider,
} from '@modern-js/runtime/router';
import { applyRouterRuntimeState } from '@modern-js/runtime-extensions/router-state';
import { createRouterStatePlugin } from '@modern-js/runtime-extensions/router-state-plugin';
import i18next from 'i18next';
import type React from 'react';
import type { ComponentType } from 'react';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useTranslation } from 'react-i18next';
import { createTanstackNavigation } from '../../plugin-tanstack/src/runtime/navigation';
import type { I18nPluginOptions } from '../src/options';
import { i18nPlugin } from '../src/runtime';
import { createI18nUrlStrategy } from '../src/urlStrategy';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const localisedUrls = {
  '/terms-of-service': {
    en: '/terms-of-service',
    cs: '/podminky-pouzivani',
  },
};

const requestContext = { request: {}, response: {} };

const TanstackLink = ({ to, children, ...props }: any) => {
  const { prefetch: _prefetch, preload: _preload, ...anchorProps } = props;
  return (
    <a href={to} data-router-link="tanstack" {...anchorProps}>
      {children}
    </a>
  );
};

function createI18nInstance(language = 'en') {
  const instance = i18next.createInstance();
  return instance
    .init({
      lng: language,
      fallbackLng: 'en',
      resources: {
        en: { translation: { languageSwitcher: 'Language' } },
        cs: { translation: { languageSwitcher: 'Jazyk' } },
      },
    })
    .then(() => instance);
}

function createRuntimeContext(
  router: unknown,
  framework: 'tanstack' | 'react-router',
) {
  const context = {
    isBrowser: true,
    requestContext,
    context: requestContext,
    router: {
      ...(framework === 'tanstack'
        ? { Link: TanstackLink, useRouter: () => router }
        : {
            Link: ReactRouterLink,
            useLocation: () => undefined,
            useHref: () => undefined,
          }),
    },
  } as any;
  if (framework === 'tanstack') {
    applyRouterRuntimeState(context, {
      framework,
      instance: router,
      navigation: createTanstackNavigation(
        router as Parameters<typeof createTanstackNavigation>[0],
      ),
    });
  } else {
    const onAfterCreateRouter =
      createSyncHook<(event: RouterLifecycleContext) => void>();
    const registryHooks = { onAfterCreateRouter };
    runtime.run<RuntimeExtends & { extendHooks: typeof registryHooks }>({
      config: {},
      plugins: [createRouterStatePlugin({ registryHooks })],
    });
    onAfterCreateRouter.call({
      framework,
      phase: 'client-create',
      routes: [],
      runtimeContext: context,
      router,
    });
  }
  return context;
}

const createTanstackRuntimeContext = (router: unknown) =>
  createRuntimeContext(router, 'tanstack');
const createReactRouterRuntimeContext = (router: unknown) =>
  createRuntimeContext(router, 'react-router');

async function collectI18nRuntime(
  i18nInstance: I18nInstance,
  reactI18next = false,
  localeDetectionOverrides: NonNullable<
    I18nPluginOptions['localeDetection']
  > = {},
) {
  let onBeforeRender: ((context: any) => Promise<void>) | undefined;
  let wrapRoot: ((App: ComponentType<any>) => ComponentType<any>) | undefined;

  i18nPlugin({
    i18nInstance,
    reactI18next,
    localeDetection: {
      fallbackLanguage: 'en',
      i18nextDetector: false,
      languages: ['en', 'cs'],
      localePathRedirect: true,
      ...localeDetectionOverrides,
    },
  }).setup?.({
    getRuntimeConfig: () => ({}),
    resolveComponent: () => undefined,
    onBeforeRender: (callback: (context: any) => Promise<void>) => {
      onBeforeRender = callback;
    },
    wrapRoot: (callback: (App: ComponentType<any>) => ComponentType<any>) => {
      wrapRoot = callback;
    },
  } as any);

  if (onBeforeRender === undefined || wrapRoot === undefined) {
    throw new Error('Expected i18n runtime plugin lifecycle registrations');
  }
  return { onBeforeRender, wrapRoot };
}

function createMutableTanstackRouter(pathname = '/en') {
  let location = { pathname, searchStr: '', hash: '' };
  let matches = [{ params: { lang: pathname.slice(1) } }];
  const listeners = new Set<() => void>();

  return {
    navigate: rstest
      .fn<() => Promise<undefined>>()
      .mockResolvedValue(undefined),
    get state() {
      return { location, matches };
    },
    subscribe(_event: string, listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stores: {
      location: {
        get: () => location,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      matches: { get: () => matches },
    },
    publishPathname(nextPathname: string) {
      location = { pathname: nextPathname, searchStr: '', hash: '' };
      matches = [{ params: { lang: nextPathname.slice(1) } }];
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

/** Delay each real language change until the test releases it. */
function deferLanguageChanges(instance: typeof i18next) {
  const changeLanguage = instance.changeLanguage.bind(instance);
  const changes: Array<{
    promise: ReturnType<typeof changeLanguage>;
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  rstest
    .spyOn(instance, 'changeLanguage')
    .mockImplementation((language, callback) => {
      const { promise: gate, resolve, reject } = Promise.withResolvers<void>();
      const promise = gate.then(() => changeLanguage(language, callback));
      changes.push({ promise, resolve, reject });
      return promise;
    });

  function pending(index: number) {
    const change = changes[index];
    if (change === undefined) {
      throw new Error(`Missing language change ${index}`);
    }
    return change;
  }
  return { instance, pending };
}

async function renderWithRuntime(node: React.ReactNode, runtimeContext: any) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <InternalRuntimeContext.Provider value={runtimeContext}>
        <RuntimeContext.Provider value={runtimeContext}>
          <I18nRouterNavigationProvider>{node}</I18nRouterNavigationProvider>
        </RuntimeContext.Provider>
      </InternalRuntimeContext.Provider>,
    );
  });
  return { container, root };
}

/** Renders a button wired to changeLanguage('cs') and clicks it. */
async function changeLanguageThroughConsumer(runtimeContext: any) {
  let changeLanguagePromise: Promise<void> | undefined;
  const Harness = () => {
    const { changeLanguage } = useModernI18n();
    return (
      <button
        type="button"
        onClick={() => {
          changeLanguagePromise = changeLanguage('cs');
        }}
      >
        Change language
      </button>
    );
  };

  const rendered = await renderWithRuntime(
    <ModernI18nProvider
      value={{
        language: 'en',
        i18nInstance: await createI18nInstance(),
        languages: ['en', 'cs'],
        localePathRedirect: true,
        urlStrategy: createI18nUrlStrategy(localisedUrls),
      }}
    >
      <Harness />
    </ModernI18nProvider>,
    runtimeContext,
  );

  await act(async () => {
    rendered.container.querySelector('button')?.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    );
    await changeLanguagePromise;
  });

  return rendered;
}

const LanguageCopy = () => {
  const { language, t } = useModernI18n();
  return (
    <main>
      {language}:{t('languageSwitcher')}
    </main>
  );
};

/** Boots the runtime plugin on /en with a deferred i18n instance and renders App. */
async function mountLanguageLifecycle(App: ComponentType<any> = LanguageCopy) {
  window.history.replaceState(null, '', '/en');
  const router = createMutableTanstackRouter();
  const runtimeContext = createTanstackRuntimeContext(router);
  const { instance, pending } = deferLanguageChanges(
    await createI18nInstance(),
  );
  const { onBeforeRender, wrapRoot } = await collectI18nRuntime(instance);
  await onBeforeRender(runtimeContext);
  const I18nRoot = wrapRoot(App);
  const rendered = await renderWithRuntime(<I18nRoot />, runtimeContext);
  return { router, instance, pending, rendered };
}

function cleanup(rendered?: { container: HTMLElement; root: Root }) {
  if (rendered === undefined) {
    return;
  }
  act(() => {
    rendered.root.unmount();
  });
  rendered.container.remove();
}

describe('integrated route language lifecycle', () => {
  let rendered: { container: HTMLElement; root: Root } | undefined;
  afterEach(() => {
    cleanup(rendered);
    rendered = undefined;
    rstest.useRealTimers();
    rstest.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  test('commits route language and translated copy after the instance changes', async () => {
    const lifecycle = await mountLanguageLifecycle();
    const { router, instance, pending } = lifecycle;
    rendered = lifecycle.rendered;
    expect(rendered.container.textContent).toBe('en:Language');

    await act(async () => {
      router.publishPathname('/cs');
    });
    expect(instance.changeLanguage).toHaveBeenCalledWith('cs');
    // Copy must not flip before the new resources have loaded.
    expect(rendered.container.textContent).toBe('en:Language');

    await act(async () => {
      pending(0).resolve();
      await pending(0).promise;
    });
    expect(rendered.container.textContent).toBe('cs:Jazyk');
  });

  test('keeps the latest route when language changes resolve out of order', async () => {
    const lifecycle = await mountLanguageLifecycle();
    const { router, instance, pending } = lifecycle;
    rendered = lifecycle.rendered;

    await act(async () => {
      router.publishPathname('/cs');
    });
    await act(async () => {
      router.publishPathname('/en');
    });
    await act(async () => {
      pending(0).resolve();
      await pending(0).promise;
    });
    expect(rendered.container.textContent).toBe('en:Language');

    await act(async () => {
      pending(1).resolve();
      await pending(1).promise;
    });
    expect(rendered.container.textContent).toBe('en:Language');
    expect(instance.language).toBe('en');
  });

  test('keeps committed copy after a failed change and retries automatically', async () => {
    rstest.useFakeTimers();
    rstest.spyOn(console, 'error').mockImplementation(() => undefined);

    const RetryConsumer = () => {
      useModernI18n();
      return null;
    };
    const lifecycle = await mountLanguageLifecycle(() => {
      const [showRetryConsumer, setShowRetryConsumer] = useState(false);
      return (
        <main>
          <LanguageCopy />
          <button type="button" onClick={() => setShowRetryConsumer(true)}>
            Retry
          </button>
          {showRetryConsumer && <RetryConsumer />}
        </main>
      );
    });
    const { router, instance, pending } = lifecycle;
    rendered = lifecycle.rendered;

    await act(async () => {
      router.publishPathname('/cs');
    });
    await act(async () => {
      pending(0).reject(new Error('failed to load Czech resources'));
      await pending(0).promise.catch(() => undefined);
    });
    expect(rendered.container.textContent).toContain('en:Language');

    await act(async () => {
      await rstest.advanceTimersByTimeAsync(50);
    });
    await act(async () => {
      pending(1).resolve();
      await pending(1).promise;
    });
    expect(rendered.container.textContent).toContain('cs:Jazyk');
    expect(instance.language).toBe('cs');
  });
});

describe('i18n router adapter', () => {
  let rendered: { container: HTMLElement; root: Root } | undefined;

  afterEach(() => {
    cleanup(rendered);
    rendered = undefined;
    window.history.replaceState(null, '', '/');
  });

  test('uses TanStack-shaped replacement when changeLanguage updates the URL', async () => {
    window.history.replaceState(
      null,
      '',
      '/en/terms-of-service?from=test#section',
    );
    const router = createMutableTanstackRouter('/en/terms-of-service');
    router.stores.location.get().searchStr = '?from=test';
    router.stores.location.get().hash = '#section';
    rendered = await changeLanguageThroughConsumer(
      createTanstackRuntimeContext(router),
    );

    expect(router.navigate).toHaveBeenCalledWith({
      to: '/cs/podminky-pouzivani?from=test#section',
      replace: true,
    });
  });

  test('keeps React Router positional replacement when changeLanguage updates the URL', async () => {
    window.history.replaceState(null, '', '/en/terms-of-service');
    const router = createMemoryRouter([{ path: '*' }], {
      initialEntries: ['/en/terms-of-service'],
    });
    rstest.spyOn(router, 'navigate').mockResolvedValue(undefined);
    rendered = await changeLanguageThroughConsumer(
      createReactRouterRuntimeContext(router),
    );

    expect(router.navigate).toHaveBeenCalledWith('/cs/podminky-pouzivani', {
      replace: true,
    });
  });

  test('tracks React Router link and history navigation without Modern i18n consumers', async () => {
    window.history.replaceState(null, '', '/en');
    const i18nInstance = await createI18nInstance();

    const RouteContent = () => {
      const { t } = useTranslation();
      return (
        <main>
          <span data-testid="translation">{t('languageSwitcher')}</span>
          <ReactRouterLink to="/cs">Czech</ReactRouterLink>
        </main>
      );
    };
    const router = createMemoryRouter(
      [{ path: '/:lang', element: <RouteContent /> }],
      { initialEntries: ['/en'] },
    );
    const runtimeContext = createReactRouterRuntimeContext(router);
    const { onBeforeRender, wrapRoot } = await collectI18nRuntime(
      i18nInstance,
      true,
    );
    await onBeforeRender(runtimeContext);
    const I18nRoot = wrapRoot(() => <RouterProvider router={router} />);
    rendered = await renderWithRuntime(<I18nRoot />, runtimeContext);

    const translation = () =>
      rendered?.container.querySelector('[data-testid="translation"]')
        ?.textContent;

    await act(async () => {
      rendered?.container
        .querySelector('a')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(translation()).toBe('Jazyk');

    await act(async () => {
      await router.navigate(-1);
    });
    expect(translation()).toBe('Language');
  });
});

test('canonicalizes successive prefixed routes in one mounted provider', async () => {
  const instance = await createI18nInstance('cs');
  const router = createMutableTanstackRouter('/cs/about');
  router.stores.location.get().searchStr = '?from=test';
  router.stores.location.get().hash = '#section';
  const runtimeContext = createTanstackRuntimeContext(router);
  runtimeContext.i18nInstance = instance;
  let rendered: { container: HTMLElement; root: Root } | undefined;
  const previousTarget = process.env['MODERN_TARGET'];
  try {
    process.env['MODERN_TARGET'] = 'browser';
    const { wrapRoot } = await collectI18nRuntime(instance, false, {
      localisedUrls: {
        '/about': { en: '/about', cs: '/o-nas' },
        ...localisedUrls,
      },
    });
    const Root = wrapRoot(() => <main>CSR content</main>);
    window.history.replaceState(null, '', '/cs/about?from=test#section');
    rendered = await renderWithRuntime(<Root />, runtimeContext);
    expect(router.navigate).toHaveBeenLastCalledWith({
      to: '/cs/o-nas?from=test#section',
      replace: true,
    });
    await act(async () => {
      window.history.replaceState(null, '', '/cs/terms-of-service');
      router.publishPathname('/cs/terms-of-service');
    });
    expect(router.navigate).toHaveBeenLastCalledWith({
      to: '/cs/podminky-pouzivani',
      replace: true,
    });
  } finally {
    cleanup(rendered);
    window.history.replaceState(null, '', '/');
    if (previousTarget === undefined) delete process.env['MODERN_TARGET'];
    else process.env['MODERN_TARGET'] = previousTarget;
  }
});
