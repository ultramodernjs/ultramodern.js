import { fs } from '@modern-js/utils';
import path, { join } from 'path';
import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';
import { expectPageToMatchTextContent } from '../../../utils/rstestPuppeteer';

const fixtureDir = path.resolve(__dirname, '../fixtures');
const chunkLoadingGlobal = 'modernJsLoadableChunks';

async function loadableUsage(page: Page, appPort: number) {
  await page.goto(`http://localhost:${appPort}`, {
    waitUntil: ['networkidle0'],
  });
  await expectPageToMatchTextContent(page, 'Hello, Loadable Component!');
}

describe('loadable', () => {
  const resources = new AsyncDisposableStack();
  let appPort: number;
  let page: Page;

  beforeAll(async () => {
    const appDir = join(fixtureDir, 'loadable');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort);
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

  test('should have correct content in loadable-stats.json', () => {
    const appDir = join(fixtureDir, 'loadable');
    const loadableStatsFile = join(appDir, 'dist', 'loadable-stats.json');
    const stats = JSON.parse(fs.readFileSync(loadableStatsFile, 'utf-8'));
    expect(stats.assetsByChunkName['components-MyComponent']).toEqual([
      'static/js/async/components-MyComponent.js',
    ]);
  });

  test('should have Hello, Loadable Component! in html', async () => {
    const response = await fetch(`http://localhost:${appPort}`);
    const html = await response.text();
    expect(response.ok).toBe(true);
    expect(html).toMatch('Hello, Loadable Component!');
  });

  test(`basic usage`, () => loadableUsage(page, appPort));

  test('should preserve chunkLoadingGlobal modified by a builder plugin', async () => {
    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });

    const hasCustomChunkLoadingGlobal = await page.evaluate(
      name => Array.isArray((window as any)[name]),
      chunkLoadingGlobal,
    );

    expect(hasCustomChunkLoadingGlobal).toBe(true);
  });

  test('should hydrate with chunkLoadingGlobal modified by a builder plugin', async () => {
    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });

    await page.click('#loadable-hydration-button');
    await expectPageToMatchTextContent(page, 'Hydration count: 1');
  });
});
