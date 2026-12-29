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

describe('SSR useId Hydration', () => {
  const resources = new AsyncDisposableStack();
  let appPort: number;
  let page: Page;

  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'ssr-useid');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

  test('should hydrate useId markup without a mismatch', async () => {
    const consoleErrors: string[] = [];
    page.on('console', msg => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });

    await expect(
      page.$eval('h1', element => element.textContent),
    ).resolves.toBe('React useId SSR Test');
    const generatedIds = await page.$$eval(
      '[data-testid^="useid-item-"]',
      elements => elements.map(element => element.id),
    );
    expect(generatedIds.length).toBeGreaterThan(0);
    expect(generatedIds.every(id => id.includes('modern-js-'))).toBe(true);

    const hydrationError = consoleErrors.find(
      err =>
        err.includes('Hydration') ||
        err.includes('did not match') ||
        err.includes('useId'),
    );
    expect(hydrationError).toBeUndefined();
  });
});
