import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
  sleep,
} from '../../../utils/modernTestUtils';

async function gotoAndReadRootText(page: Page, url: string, text: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await page.goto(url, {
        waitUntil: ['domcontentloaded'],
      });
      break;
    } catch (error) {
      await sleep(1000);
      if (attempt === 4) throw error;
    }
  }
  await page.waitForFunction(
    expected =>
      document.querySelector('#root')?.textContent?.includes(expected),
    {},
    text,
  );
  const root = await page.$('#root');
  return page.evaluate(el => el?.textContent, root);
}

describe('app-custom', () => {
  const resources = new AsyncDisposableStack();
  let page: Page;
  let appPort: number;
  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'app-entry');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });
  afterAll(() => resources.disposeAsync());

  test('main', async () => {
    const targetText = await gotoAndReadRootText(
      page,
      `http://localhost:${appPort}`,
      'index',
    );
    expect(targetText?.trim()).toEqual('index');
  });
  test('about', async () => {
    const targetText = await gotoAndReadRootText(
      page,
      `http://localhost:${appPort}/about`,
      'about init data',
    );
    expect(targetText?.trim()).toEqual('about init data');
  });
});
