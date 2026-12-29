import path from 'path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixtures = path.resolve(__dirname, '../fixtures');

describe('app-route', () => {
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let page: Page;
  let browser: Browser | undefined;
  let appPort: number;
  beforeAll(async () => {
    const appDir = path.join(fixtures, 'app-route');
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

  test('user', async () => {
    await page.goto(`http://localhost:${appPort}/user`, {
      waitUntil: ['networkidle0'],
    });
    // The route module compiles on first request in dev.
    await page.waitForFunction(
      () => document.querySelector('#root')?.textContent?.trim() === 'User',
    );
  });
});
