import { describe, expect, test } from '@rstest/core';
import {
  createRequestLanguageRedirect,
  detectRequestLanguage,
  languageFromPathname,
  resolveRequestLanguage,
} from '../src/requestLanguage';
import { createI18nSsrHandoffInlineData } from '../src/ssrLanguageHandoff';

const languages = ['en', 'cs'];

const request = (path: string, headers: Record<string, string> = {}) =>
  new Request(`https://example.test${path}`, { headers });

describe('languageFromPathname', () => {
  test('reads the first segment below the base path', () => {
    expect(languageFromPathname('/cs/about', languages)).toBe('cs');
    expect(languageFromPathname('/CS', languages)).toBe('cs');
    expect(languageFromPathname('/about', languages)).toBeUndefined();
    expect(languageFromPathname('/app/en/x', languages, '/app')).toBe('en');
    expect(languageFromPathname('/en/x', languages, '/app')).toBeUndefined();
  });
});

describe('detectRequestLanguage', () => {
  test('skips blank detectors and empty weighted header ranges', () => {
    expect(
      detectRequestLanguage(
        request('/?lng=%20', {
          cookie: 'i18next=',
          'accept-language': ';q=1, cs;q=0.5, en;q=0',
        }),
        languages,
      ),
    ).toBe('cs');
  });

  test('follows querystring, cookie, then Accept-Language', () => {
    expect(
      detectRequestLanguage(
        request('/?lng=cs', {
          cookie: 'i18next=en',
          'accept-language': 'en',
        }),
        languages,
      ),
    ).toBe('cs');
    expect(
      detectRequestLanguage(
        request('/', { cookie: 'a=1; i18next=cs', 'accept-language': 'en' }),
        languages,
      ),
    ).toBe('cs');
    expect(
      detectRequestLanguage(
        request('/', { 'accept-language': 'de;q=0.9, cs-CZ;q=0.8, en;q=0.1' }),
        languages,
      ),
    ).toBe('cs');
    expect(
      detectRequestLanguage(
        request('/', { 'accept-language': 'cs;q=0, de' }),
        languages,
      ),
    ).toBeUndefined();
  });

  test('honours custom lookups and order', () => {
    expect(
      detectRequestLanguage(
        request('/', { cookie: 'lang=cs', 'accept-language': 'en' }),
        languages,
        { order: ['header', 'cookie'], lookupCookie: 'lang' },
      ),
    ).toBe('en');
    expect(
      detectRequestLanguage(request('/', { cookie: 'lang=cs' }), languages, {
        lookupCookie: 'lang',
      }),
    ).toBe('cs');
  });

  test.each([
    'fr;Q=0,en;q=1',
    'fr;q=0,en;Q=1',
    'fr;Q=0.2,en;q=0.9',
    'fr;q=0.2,en;Q=0.9',
  ])('honours case-insensitive quality parameters in %s', header => {
    expect(
      detectRequestLanguage(request('/', { 'accept-language': header }), [
        'fr',
        'en',
      ]),
    ).toBe('en');
  });

  test.each([
    'fr;q=2,en;q=1',
    'fr;q=1.5,en',
    'fr;q=-1,en;q=0.1',
    'fr;q=0.1234,en;q=0.1',
    'fr;q=abc,en;q=0.1',
    'fr;q=,en;q=0.1',
  ])('drops items with malformed quality values in %s', header => {
    expect(
      detectRequestLanguage(request('/', { 'accept-language': header }), [
        'fr',
        'en',
      ]),
    ).toBe('en');
  });

  test.each([
    ['en;q=0, *;q=1', 'cs'],
    ['*', 'en'],
    ['de, *;q=0.5', 'en'],
    ['en;q=0, cs;q=0, *', undefined],
    ['*;q=0', undefined],
  ])('expands wildcard ranges in %s', (header, expected) => {
    expect(
      detectRequestLanguage(request('/', { 'accept-language': header }), [
        'en',
        'cs',
      ]),
    ).toBe(expected);
  });

  test.each(['fr;q=2, *;q=1', 'fr;q=abc, *'])(
    'ignores a malformed range so it cannot shadow the wildcard in %s',
    header => {
      expect(
        detectRequestLanguage(request('/', { 'accept-language': header }), [
          'fr',
          'en',
        ]),
      ).toBe('fr');
    },
  );

  test.each([
    ['en', 'en-US'],
    ['fr;q=0.5, en', 'en-US'],
    ['en;q=0, *;q=1', 'fr-FR'],
    ['en-US;q=0, en', 'en-GB'],
    ['cs-CZ, fr', 'fr-FR'],
    ['en;q=0, en-US;q=1, fr', 'en-US'],
    ['en-GB;q=0.5, en;q=0.9', 'en-US'],
  ])('matches %s against regional supported languages', (header, expected) => {
    expect(
      detectRequestLanguage(request('/', { 'accept-language': header }), [
        'en-US',
        'en-GB',
        'fr-FR',
      ]),
    ).toBe(expected);
  });

  test('excludes uppercase quality parameters when every language has zero quality', () => {
    expect(
      detectRequestLanguage(
        request('/', { 'accept-language': 'fr;Q=0,en;q=0' }),
        ['fr', 'en'],
      ),
    ).toBeUndefined();
  });
});

describe('resolveRequestLanguage', () => {
  const options = { languages, fallbackLanguage: 'en' };

  test('renders a prefixed URL in its language', () => {
    expect(
      resolveRequestLanguage(
        request('/cs/about', { 'accept-language': 'en' }),
        options,
      ),
    ).toEqual({ kind: 'language', language: 'cs' });
  });

  test('redirects an unprefixed page to the detected language', () => {
    expect(
      resolveRequestLanguage(
        request('/about?x=1', { 'accept-language': 'cs-CZ,cs;q=0.9' }),
        options,
      ),
    ).toEqual({ kind: 'redirect', language: 'cs', location: '/cs/about?x=1' });
    expect(resolveRequestLanguage(request('/'), options)).toEqual({
      kind: 'redirect',
      language: 'en',
      location: '/en',
    });
    expect(
      resolveRequestLanguage(request('/', { 'accept-language': 'cs' }), {
        ...options,
        detect: false,
      }),
    ).toMatchObject({ location: '/en' });
  });

  test('keeps the base path and mapped localized slugs', () => {
    expect(
      resolveRequestLanguage(
        request('/shop/products', { 'accept-language': 'cs' }),
        {
          ...options,
          basePath: '/shop',
          localisedUrls: { products: { en: 'products', cs: 'produkty' } },
        },
      ),
    ).toEqual({
      kind: 'redirect',
      language: 'cs',
      location: '/shop/cs/produkty',
    });
  });

  test('does not redirect ignored, framework or foreign-entry paths', () => {
    expect(
      resolveRequestLanguage(request('/health', { 'accept-language': 'cs' }), {
        ...options,
        ignoreRedirectRoutes: ['/health'],
      }),
    ).toEqual({
      kind: 'language',
      language: 'cs',
      vary: ['Cookie', 'Accept-Language'],
    });
    expect(
      resolveRequestLanguage(request('/health', { 'accept-language': 'cs' }), {
        ...options,
        detect: false,
        ignoreRedirectRoutes: ['/health'],
      }),
    ).toEqual({ kind: 'language', language: 'en' });
    expect(
      resolveRequestLanguage(request('/static/js/main.js'), options).kind,
    ).toBe('language');
    expect(
      resolveRequestLanguage(request('/other'), {
        ...options,
        basePath: '/shop',
      }).kind,
    ).toBe('language');
  });

  test('answers with an uncacheable redirect', () => {
    const response = createRequestLanguageRedirect('/cs');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/cs');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('vary')).toBe('Accept-Language, Cookie');
  });
});

describe('createI18nSsrHandoffInlineData', () => {
  test('encodes an escaped public payload for a document nonce', () => {
    const data = createI18nSsrHandoffInlineData({
      language: 'cs',
      resources: { translation: { title: '</script><b>' } },
    });
    expect(data.id).toBe('__modernjs_i18n_ssr__');
    expect(data.payload).not.toContain('</script>');
    expect(() => createI18nSsrHandoffInlineData({ language: '' })).toThrow(
      'nonempty language',
    );
  });
});
