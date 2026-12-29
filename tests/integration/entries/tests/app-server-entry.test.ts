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

describe('app-server', () => {
  const resources = new AsyncDisposableStack();
  let page: Page;
  let appPort: number;
  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'app-server-entry');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });
  afterAll(() => resources.disposeAsync());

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
