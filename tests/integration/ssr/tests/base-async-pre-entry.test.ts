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

describe('enableAsyncPreEntry', () => {
  const resources = new AsyncDisposableStack();
  let appPort: number;
  let page: Page;

  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'base-async-pre-entry');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

  test('should execute preEntry in async entry scenario', async () => {
    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: 'load',
    });

    await page.waitForSelector('#pre-entry-flag');
    await page.waitForFunction(
      () => document.querySelector('#pre-entry-flag')?.textContent === '1',
    );

    const text = await page.$eval('#pre-entry-flag', el => el.textContent);
    expect(text).toBe('1');
  });
});
