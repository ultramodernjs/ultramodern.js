import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
} from '../../../utils/modernTestUtils';

describe('app-custom', () => {
  const resources = new AsyncDisposableStack();
  let page: Page;
  let appPort: number;
  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'app-custom');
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
    const root = await page.$('#root');
    const targetText = await page.evaluate(el => el?.textContent, root);
    expect(targetText?.trim()).toEqual('Modern APP');
  });
  test('entry-1', async () => {
    await page.goto(`http://localhost:${appPort}/entry-1`, {
      waitUntil: ['networkidle0'],
    });
    const root = await page.$('#root');
    const targetText = await page.evaluate(el => el?.textContent, root);
    expect(targetText?.trim()).toEqual('Modern APP-1');
  });
});
