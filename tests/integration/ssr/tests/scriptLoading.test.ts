import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 1000 * 20, hookTimeout: 1000 * 20 });

describe('init with SSR', () => {
  const resources = new AsyncDisposableStack();
  let appPort: number;
  let page: Page;

  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'scriptLoading');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

  test(`use ssr init data`, async () => {
    // `networkidle0` waits on every request, so any off-host resource turns
    // the first navigation into a wait on the public network.
    const requestedOrigins = new Set<string>();
    page.on('request', request => {
      requestedOrigins.add(new URL(request.url()).origin);
    });
    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });
    const runtime = await page.evaluate(() => ({
      hasRouteManifest:
        typeof (window as any)._MODERNJS_ROUTE_MANIFEST !== 'undefined',
      scripts: Array.from(document.scripts, script => script.src),
    }));

    expect([...requestedOrigins]).toEqual([`http://localhost:${appPort}`]);
    expect(runtime.hasRouteManifest).toBe(true);
    expect(runtime.scripts).toContain(
      `http://localhost:${appPort}/static/js/builder-runtime.js`,
    );
  });
});
