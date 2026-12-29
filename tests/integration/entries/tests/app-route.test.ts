import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
} from '../../../utils/modernTestUtils';

describe('app-route', () => {
  const resources = new AsyncDisposableStack();
  let page: Page;
  let appPort: number;
  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'app-route');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });
  afterAll(() => resources.disposeAsync());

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
