import { fs } from '@modern-js/utils';
import path from 'path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../');

function existsSync(filePath: string) {
  return fs.existsSync(path.join(appDir, 'dist', filePath));
}

describe('test dev', () => {
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let page: Page;
  let browser: Browser;
  let appPort: number;
  beforeAll(async () => {
    appPort = await getPort();
    app = await launchApp(appDir, appPort, {}, {});
    browser = await puppeteer.launch(launchOptions);
    page = await browser.newPage();
  });
  afterAll(() => {
    const resources = new AsyncDisposableStack();
    resources.defer(() => browser?.close());
    resources.defer(() => page?.close());
    resources.defer(() => killApp(app));
    return resources.disposeAsync();
  });
  test(`should render page correctly`, async () => {
    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });

    const root = await page.$('.description');
    const targetText = await page.evaluate(el => el?.textContent, root);
    expect(targetText?.trim()).toEqual('Get started by editing src/App.tsx');
  });

  test('should load env variables correctly in development', async () => {
    await page.goto(`http://localhost:${appPort}`, {
      waitUntil: ['networkidle0'],
    });

    // Test if MODERN_ prefixed environment variables are loaded correctly
    const modernTestVar = await page.$eval(
      '[data-testid="modern-test-var"]',
      el => el.textContent,
    );
    expect(modernTestVar).toContain('modern_dev_value'); // Should use value from .env.development

    // Test if NODE_ENV is set correctly
    const nodeEnv = await page.$eval(
      '[data-testid="node-env"]',
      el => el.textContent,
    );
    expect(nodeEnv).toContain('development');

    // Test if variables from .env.local are loaded correctly
    const modernLocalVar = await page.$eval(
      '[data-testid="modern-local-var"]',
      el => el.textContent,
    );
    expect(modernLocalVar).toContain('local_value');
  });
});

describe('test build', () => {
  let port = 8080;
  let buildRes: Awaited<ReturnType<typeof modernBuild>>;
  let app: Awaited<ReturnType<typeof modernServe>> | undefined;
  let page: Page;
  let browser: Browser;
  const host = `http://localhost`;
  beforeAll(async () => {
    port = await getPort();

    process.env['DEBUG'] = 'rsbuild';
    buildRes = await modernBuild(appDir);

    browser = await puppeteer.launch(launchOptions);
    page = await browser.newPage();

    app = await modernServe(appDir, port, {
      cwd: appDir,
    });
  });

  afterAll(() => {
    const resources = new AsyncDisposableStack();
    resources.defer(() => {
      delete process.env['DEBUG'];
    });
    resources.defer(() => killApp(app));
    resources.defer(() => browser?.close());
    resources.defer(() => page?.close());
    return resources.disposeAsync();
  });

  test(`emits route metadata and entry HTML`, () => {
    expect(buildRes.code).toBe(0);
    expect(existsSync('route.json')).toBe(true);
    expect(existsSync('html/index/index.html')).toBe(true);
  });

  test('should visit page correctly', async () => {
    await page.goto(`${host}:${port}`);

    const description = await page.$('.description');
    const targetText = await page.evaluate(
      (el: any) => el?.textContent,
      description,
    );
    expect(targetText?.trim()).toEqual('Get started by editing src/App.tsx');
  });

  test('should load env variables correctly in production', async () => {
    await page.goto(`${host}:${port}`, {
      waitUntil: ['networkidle0'],
    });

    // Test if MODERN_ prefixed environment variables are loaded correctly
    const modernTestVar = await page.$eval(
      '[data-testid="modern-test-var"]',
      el => el.textContent,
    );
    expect(modernTestVar).toContain('modern_prod_value'); // Should use value from .env.production

    // Test if NODE_ENV is set correctly
    const nodeEnv = await page.$eval(
      '[data-testid="node-env"]',
      el => el.textContent,
    );
    expect(nodeEnv).toContain('production');

    // Test if variables from .env.local are loaded correctly
    const modernLocalVar = await page.$eval(
      '[data-testid="modern-local-var"]',
      el => el.textContent,
    );
    expect(modernLocalVar).toContain('local_value');
  });
});
