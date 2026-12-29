import dns from 'node:dns';
import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
} from '../../../utils/modernTestUtils';

dns.setDefaultResultOrder('ipv4first');

async function basicUsage(page: Page, appPort: number) {
  await page.setExtraHTTPHeaders({
    'x-modern-ssr-fallback': '1',
  });
  const response = await page.goto(`http://localhost:${appPort}`, {
    waitUntil: ['networkidle0'],
  });
  const text = await response!.text();
  expect(text).toMatch('<!--<?- html ?>-->');
}

describe('Traditional SSR', () => {
  const resources = new AsyncDisposableStack();
  let appPort: number;
  let page: Page;

  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'fallback');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort, {});
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

  test(`basic usage`, () => basicUsage(page, appPort));

  test(`usage with custom middlware`, async () => {
    const response = await page.goto(
      `http://localhost:${appPort}/?fallback=true`,
      {
        waitUntil: ['networkidle0'],
      },
    );
    const text = await response!.text();
    expect(text).toMatch('<!--<?- html ?>-->');
  });

  test(`usage with custom middlware`, async () => {
    const response = await page.goto(`http://localhost:${appPort}/?csr=true`, {
      waitUntil: ['networkidle0'],
    });
    const text = await response!.text();
    expect(text).toMatch('<!--<?- html ?>-->');
  });
});
