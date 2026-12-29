import path from 'path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../../utils/modernTestUtils';

const projectDir = path.resolve(__dirname, '..');

describe('app-csr-html-lang', () => {
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let page: Page;
  let browser: Browser;
  let appPort: number;

  beforeAll(async () => {
    const appDir = projectDir;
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

  test('should update html lang attribute when language changes', async () => {
    // Check initial load (fallback or detected)
    await page.goto(`http://localhost:${appPort}/lang/en`, {
      waitUntil: 'networkidle0',
    });
    // Helmet writes the attribute in a later animation frame.
    await page.waitForSelector('html[lang="en"]');

    // Change to zh
    await page.goto(`http://localhost:${appPort}/lang/zh`, {
      waitUntil: 'networkidle0',
    });
    await page.waitForSelector('html[lang="zh"]');
  });
});
