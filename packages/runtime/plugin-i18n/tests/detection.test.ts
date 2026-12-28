import { detectLanguageFromRequest } from '../src/shared/detection';

// A later English header must not override a supported query/cookie language.
const requests = [
  {
    source: 'query',
    url: '/?lng=zh-Hant-TW',
    headers: { 'accept-language': 'en' },
  },
  {
    source: 'cookie',
    url: '/',
    headers: { cookie: 'i18next=zh-Hant-TW', 'accept-language': 'en' },
  },
];

test.each(requests)('$source falls back to a supported base language', req => {
  expect(detectLanguageFromRequest(req, ['en', 'zh'])).toBe('zh');
});

test.each(requests)(
  '$source prefers the full tag when both are supported',
  req => {
    expect(detectLanguageFromRequest(req, ['en', 'zh', 'zh-Hant-TW'])).toBe(
      'zh-Hant-TW',
    );
  },
);

test('skips an unsupported query language and matches the cookie base language', () => {
  expect(
    detectLanguageFromRequest(
      { url: '/?lng=fr-FR', headers: { cookie: 'i18next=zh-CN' } },
      ['en', 'zh'],
    ),
  ).toBe('zh');
});

test('skips empty header entries and malformed weights before a valid locale', () => {
  const headers = { 'accept-language': ',fr;q=,en-US;q=0.8' };
  expect(detectLanguageFromRequest({ url: '/', headers }, [])).toBe('en-US');
  expect(detectLanguageFromRequest({ url: '/', headers }, ['fr', 'en'])).toBe(
    'en',
  );
});

test('only accepts HTTP quality values, including an uppercase parameter name', () => {
  const headers = {
    'accept-language': 'fr;q=1e0, zh;q=0.9999, en;Q=0.8, de;q=0.5',
  };
  expect(detectLanguageFromRequest({ url: '/', headers }, [])).toBe('en');
});

test('empty query and incomplete cookies yield to the highest weighted supported tag', () => {
  const headers = new Headers({
    cookie: 'i18next; =fr; i18next=',
    'accept-language': 'fr;q=0, zh-Hant-TW;q=0.9, en;q=0.7',
  });
  expect(
    detectLanguageFromRequest({ url: '/?lng=', headers }, [
      'en',
      'fr',
      'zh',
      'zh-Hant-TW',
    ]),
  ).toBe('zh-Hant-TW');
});
