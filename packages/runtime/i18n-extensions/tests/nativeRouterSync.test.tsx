import { Effect } from 'effect';
import { createNativeI18n } from '../src/native';
import {
  readI18nSsrHandoff,
  serializeI18nSsrHandoff,
} from '../src/ssrLanguageHandoff';

describe('SSR language handoff', () => {
  it('round-trips through a document-like reader', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = serializeI18nSsrHandoff(
      { language: 'en' },
      { id: 'custom' },
    );
    expect(readI18nSsrHandoff({ id: 'custom', doc })).toEqual({
      language: 'en',
    });
  });

  it('a missing element reads as undefined, not a throw', () => {
    const doc = document.implementation.createHTMLDocument();
    expect(readI18nSsrHandoff({ doc })).toBeUndefined();
  });
});

type BeforeLoad = (event: {
  toLocation: { publicHref: string; maskedLocation?: { publicHref: string } };
}) => void;

function fakeRouter() {
  const listeners: BeforeLoad[] = [];
  return {
    subscribe(_event: 'onBeforeLoad', listener: BeforeLoad) {
      listeners.push(listener);
      return () => {};
    },
    navigate(publicHref: string) {
      for (const listener of listeners)
        listener({ toLocation: { publicHref } });
    },
  };
}

type ChangeLanguage = (language: string) => Promise<void>;

function fakeInstance(changeLanguage?: ChangeLanguage) {
  return {
    language: 'en',
    changeLanguage:
      changeLanguage !== undefined
        ? rstest.fn(changeLanguage)
        : rstest.fn<ChangeLanguage>().mockResolvedValue(undefined),
    on: rstest.fn(),
    off: rstest.fn(),
  };
}

function sync(router: ReturnType<typeof fakeRouter>, instance: object) {
  createNativeI18n(
    { languages: ['en', 'cs'], fallbackLanguage: 'en', basePath: '/' },
    {},
  ).syncWithRouter(router, instance as never);
}

describe('native router language synchronization', () => {
  afterEach(() => {
    rstest.useRealTimers();
    rstest.restoreAllMocks();
  });

  it('switches the instance to the language of the navigated URL', () =>
    Effect.gen(function* () {
      const router = fakeRouter();
      const instance = fakeInstance(async language => {
        instance.language = language;
      });
      sync(router, instance);
      router.navigate('/cs/items');
      yield* Effect.promise(() => Promise.resolve());
      expect(instance.changeLanguage).toHaveBeenCalledExactlyOnceWith('cs');
      expect(instance.language).toBe('cs');
      router.navigate('/cs/other');
      expect(instance.changeLanguage).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('retries a rejected switch and reloads once retries are exhausted', () =>
    Effect.gen(function* () {
      rstest.useFakeTimers();
      const reload = rstest
        .spyOn(window.location, 'reload')
        .mockImplementation(() => {});
      const router = fakeRouter();
      const instance = fakeInstance(() =>
        Promise.reject(new Error('backend failed')),
      );
      sync(router, instance);
      router.navigate('/cs/items');
      yield* Effect.promise(() => rstest.runAllTimersAsync());
      expect(instance.changeLanguage.mock.calls.length).toBeGreaterThan(1);
      expect(instance.language).toBe('en');
      expect(reload).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('detaches the router listener and retries when stopped', () => {
    const unsubscribe = rstest.fn();
    const router = {
      subscribe: rstest.fn(() => unsubscribe),
    };
    const instance = fakeInstance();
    const stop = createNativeI18n(
      { languages: ['en', 'cs'], fallbackLanguage: 'en', basePath: '/' },
      {},
    ).syncWithRouter(router, instance as never);
    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('persists every language change with or without a router, until stopped', () => {
    const instance = fakeInstance();
    const stop = createNativeI18n(
      {
        languages: ['en', 'cs'],
        fallbackLanguage: 'en',
        basePath: '/',
        detection: { lookupCookie: 'lang' },
      },
      {},
    ).persist!(instance as never);
    const [subscription] = instance.on.mock.calls;
    if (subscription === undefined) throw new Error('Expected a subscription');
    const [event, persist] = subscription;
    expect(event).toBe('languageChanged');
    persist('cs');
    expect(document.documentElement.lang).toBe('cs');
    expect(document.cookie).toContain('lang=cs');
    stop();
    expect(instance.off).toHaveBeenCalledWith('languageChanged', persist);
  });

  it('persists the language the client started in over a stale cookie', () => {
    // biome-ignore lint/suspicious/noDocumentCookie: the test seeds the detector cookie.
    document.cookie = 'lang=en; path=/';
    document.documentElement.lang = 'en';
    const instance = { ...fakeInstance(), language: 'cs' };
    createNativeI18n(
      {
        languages: ['en', 'cs'],
        fallbackLanguage: 'en',
        basePath: '/',
        detection: { lookupCookie: 'lang' },
      },
      {},
    ).persist!(instance as never);
    expect(document.documentElement.lang).toBe('cs');
    expect(document.cookie).toContain('lang=cs');
    expect(document.cookie).not.toContain('lang=en');
  });
});
