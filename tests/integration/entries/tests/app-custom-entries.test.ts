import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
} from '../../../utils/modernTestUtils';

describe('app-custom-entries', () => {
  const resources = new AsyncDisposableStack();
  let page: Page;
  let appPort: number;
  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'app-custom-entries');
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
    const text = await page.$('#text');
    const targetText = await page.evaluate(el => el?.textContent, text);
    const wrapper = await page.$('#wrapper');
    const targetTextWrapper = await page.evaluate(
      el => el?.textContent,
      wrapper,
    );
    const server = await page.$('#server');
    const targetTextServer = await page.evaluate(el => el?.textContent, server);
    expect(targetText?.trim()).toEqual('Modern APP-1');
    expect(targetTextWrapper?.trim()).toEqual('custom entry-1');
    expect(targetTextServer?.trim()).toEqual('custom entry-1-server');
  });
  test('entry-2', async () => {
    await page.goto(`http://localhost:${appPort}/entry-2`, {
      waitUntil: ['networkidle0'],
    });
    const text = await page.$('#text');
    const targetText = await page.evaluate(el => el?.textContent, text);
    const wrapper = await page.$('#wrapper');
    const targetTextWrapper = await page.evaluate(
      el => el?.textContent,
      wrapper,
    );
    const server = await page.$('#server');
    const targetTextServer = await page.evaluate(el => el?.textContent, server);
    expect(targetText?.trim()).toEqual('Modern APP-2');
    expect(targetTextWrapper?.trim()).toEqual('custom entry-2');
    expect(targetTextServer?.trim()).toEqual('custom entry-2-server');
  });
});
