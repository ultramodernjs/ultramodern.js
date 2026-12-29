import dns from 'node:dns';
import path from 'path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixtures = path.resolve(__dirname, '../fixtures');

dns.setDefaultResultOrder('ipv4first');

describe('app-server', () => {
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let page: Page;
  let browser: Browser | undefined;
  let appPort: number;
  beforeAll(async () => {
    const appDir = path.join(fixtures, 'app-server-entry');
    appPort = await getPort();
    app = await launchApp(appDir, appPort);

    browser = await puppeteer.launch(launchOptions as any);
    page = await browser.newPage();
  });
  afterAll(async () => {
    if (browser !== undefined) {
      await browser.close();
    }
    if (app !== undefined) {
      await killApp(app);
    }
  });

  test('main', async () => {
    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });
    const root = await page.$('#text');
    const targetText = await page.evaluate(el => el?.textContent, root);
    expect(targetText?.trim()).toEqual('Index');
  });
  test('about', async () => {
    await page.goto(`http://localhost:${appPort}/about`, {
      waitUntil: ['networkidle0'],
    });
    const root = await page.$('#text');
    const targetText = await page.evaluate(el => el?.textContent, root);
    expect(targetText?.trim()).toEqual('About');
  });
  test('main ssr', async () => {
    const response = await fetch(`http://localhost:${appPort}`);
    const body = await response.text();
    expect(response.ok).toBe(true);
    expect(body).toMatch(/Index/);
  });
  test('about ssr', async () => {
    const response = await fetch(`http://localhost:${appPort}/about`);
    const body = await response.text();
    expect(response.ok).toBe(true);
    expect(body).toMatch(/About/);
  });
});
