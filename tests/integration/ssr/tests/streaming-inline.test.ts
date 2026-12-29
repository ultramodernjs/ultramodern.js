import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
} from '../../../utils/modernTestUtils';

describe('Streaming SSR with ssr.inlineScript', () => {
  const resources = new AsyncDisposableStack();
  let appPort: number;
  let page: Page;

  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'streaming-inline');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort, {});
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

  test('window._SSR_DATA is json', async () => {
    const res = await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });

    const body = await res!.text();
    expect(body).toMatch(
      /<script type="application\/json" id="__MODERN_SSR_DATA__">/,
    );
  });
});
