import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
} from '../../../../utils/modernTestUtils';

const appDir = resolveTestApp(__dirname);

describe('app-csr-html-lang', () => {
  const resources = new AsyncDisposableStack();
  let page: Page;
  let appPort: number;

  beforeAll(async () => {
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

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
