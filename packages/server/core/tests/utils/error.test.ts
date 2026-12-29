// @rstest-environment happy-dom

import { createErrorHtml, ErrorDigest, onError } from '../../src/utils';

describe('test utils.error', () => {
  it.each([
    {
      status: 404,
      title: '404: This page could not be found.',
      message: 'This page could not be found.',
    },
    {
      status: 500,
      title: '500: Internal Server Error.',
      message: 'Internal Server Error.',
    },
  ])(
    'should create an accessible, viewport-centered $status error document',
    ({ status, title, message }) => {
      const errorDocument = new DOMParser().parseFromString(
        createErrorHtml(status),
        'text/html',
      );

      expect(errorDocument.documentElement.lang).toBe('en');
      expect(errorDocument.characterSet).toBe('utf-8');
      expect(
        errorDocument
          .querySelector('meta[name="viewport"]')
          ?.getAttribute('content'),
      ).toBe('width=device-width');
      expect(errorDocument.title).toBe(title);

      const headings = errorDocument.querySelectorAll('h1');
      expect(headings).toHaveLength(1);
      expect(headings[0]?.textContent).toBe(String(status));
      expect(headings[0]?.nextElementSibling?.textContent).toBe(message);
    },
  );
});

it.each([undefined, { redactHeaders: [] }])(
  'omits default sensitive headers from the console fallback with logger %j',
  logger => {
    const consoleError = rstest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const request = new Request('http://localhost/', {
      headers: { authorization: 'sample', 'x-request-id': 'request-1' },
    });

    onError(ErrorDigest.EINTER, 'test error', undefined, request, logger);

    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('req.headers = {"x-request-id":"request-1"}'),
    );
  },
);
