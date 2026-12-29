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

describe('init with SSR', () => {
  const resources = new AsyncDisposableStack();
  let appPort: number;
  let page: Page;

  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'init');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

  test('should apply entry.server.jsx correctly', async () => {
    const res = await page.goto(`http://localhost:${appPort}`);

    expect(res?.headers()).toHaveProperty('x-custom-value', 'abc');

    const body = await res?.text();

    expect(body).toMatch('Byte-Dance');
  });

  test(`use ssr init data`, async () => {
    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });
    const element = await page.$('#data');
    const targetText = await page.evaluate(el => el?.textContent, element);

    expect(targetText).toMatch('server');
  });

  test(`use ssr init data`, async () => {
    await page.goto(`http://localhost:${appPort}?browser=true`, {
      waitUntil: ['networkidle0'],
    });
    const element = await page.$('#data');
    const targetText = await page.evaluate(el => el?.textContent, element);

    expect(targetText).toMatch('client');
  });
});
