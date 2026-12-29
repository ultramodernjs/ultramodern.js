import dns from 'node:dns';
import { copyFile } from 'node:fs/promises';
import path from 'path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
  type RunningChild,
  sleep,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 1000 * 60 * 5, hookTimeout: 1000 * 60 * 5 });

const sourceAppDir = path.resolve(__dirname, '../');
const requiredWorkspacePackages = [
  '@modern-js/app-tools',
  '@modern-js/plugin-bff',
  '@modern-js/server-utils',
];
dns.setDefaultResultOrder('ipv4first');

async function waitForApiInfoReady(
  host: string,
  port: number,
  timeout = 15_000,
) {
  const deadline = performance.now() + timeout;
  let lastError: unknown;

  while (performance.now() < deadline) {
    try {
      const response = await fetch(`${host}:${port}/api/info`);
      const text = await response.text();
      const data = JSON.parse(text);

      if (response.ok && data?.url === '/api/info') {
        return;
      }

      lastError = new Error(`Unexpected /api/info response: ${text}`);
    } catch (error) {
      lastError = error;
    }

    await sleep(200);
  }

  throw lastError ?? new Error('Timed out waiting for /api/info');
}

async function expectApiInfo(host: string, port: number) {
  const res = await fetch(`${host}:${port}/api/info`);
  const data = await res.json();

  expect(data).toEqual({
    company: 'bytedance',
    addRes: 3,
    url: '/api/info',
    user: 'modern.js',
  });
}

async function gotoAndWaitForSelector(
  page: Page,
  url: string,
  selector: string,
) {
  return retryPageAction(async () => {
    await page.goto(url, {
      waitUntil: ['domcontentloaded'],
    });
    await page.waitForSelector(selector, { timeout: 10_000 });
  });
}

async function retryPageAction<T>(action: () => Promise<T>) {
  let lastError: unknown;

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await action();
    } catch (error) {
      lastError = error;
      await sleep(1000);
    }
  }

  throw lastError;
}

async function navigateHomeAndReadData(page: Page, userUrl: string) {
  return retryPageAction(async () => {
    await page.goto(userUrl, {
      waitUntil: ['domcontentloaded'],
    });
    await page.waitForSelector('#home-btn', { timeout: 10_000 });
    await page.click('#home-btn');
    await page.waitForSelector('#data', { timeout: 10_000 });
    return page.$eval('#data', el => el?.textContent);
  });
}

describe('pure-esm-project in dev', () => {
  let port = 8080;
  const host = `http://localhost`;
  let app: RunningChild | undefined;
  let page: Page;
  let browser: Browser;
  let isolatedApp: Awaited<ReturnType<typeof createIsolatedTestApp>>;

  beforeAll(async () => {
    isolatedApp = await createIsolatedTestApp(sourceAppDir, {
      prefix: '.pure-esm-index-',
    });
    const { appDir } = isolatedApp;
    await copyFile(
      path.join(__dirname, 'fixtures/module-resolution.ts'),
      path.join(appDir, 'api/lambda/module-resolution.ts'),
    );
    await copyFile(
      path.join(sourceAppDir, 'api/fixtures/ts-syntax.ts'),
      path.join(appDir, 'api/lambda/ts-syntax.ts'),
    );
    port = await getPort();
    app = await launchApp(appDir, port, {
      requiredWorkspacePackages,
    });
    browser = await puppeteer.launch(launchOptions);
    page = await browser.newPage();
    await waitForApiInfoReady(host, port);
  });

  test('stream ssr with bff handle web', async () => {
    await gotoAndWaitForSelector(
      page,
      `${host}:${port}?name=bytedance`,
      '#data',
    );
    const text = await page.$eval('#data', el => el?.textContent);
    expect(text).toMatch('name: bytedance, age: 18');
  });

  test('stream ssr with bff handle web, client nav', async () => {
    const text = await navigateHomeAndReadData(page, `${host}:${port}/user`);
    expect(text).toMatch('name: modernjs, age: 18');
  });

  test('api service should serve normally', () => expectApiInfo(host, port));

  test('resolves extensionless imports and aliased JS specifiers from data URLs', async () => {
    const response = await fetch(`${host}:${port}/api/module-resolution`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      relative: 'modern.js',
      aliasFromData: 'modern.js',
    });
  });

  test('loads erasable TypeScript and resolves `.js` specifiers to TS files', async () => {
    const response = await fetch(`${host}:${port}/api/ts-syntax`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: '1-svc-modern.js' });
  });

  afterAll(() => {
    const resources = new AsyncDisposableStack();
    resources.defer(() =>
      app === undefined ? isolatedApp?.cleanup() : undefined,
    );
    resources.defer(() => browser?.close());
    resources.defer(() => page?.close());
    resources.defer(() =>
      killApp(app).then(() => {
        app = undefined;
      }),
    );
    return resources.disposeAsync();
  });
});

describe('pure-esm-project in prod', () => {
  let port = 8080;
  const host = `http://localhost`;
  let app: RunningChild | undefined;
  let page: Page;
  let browser: Browser;
  let isolatedApp: Awaited<ReturnType<typeof createIsolatedTestApp>>;

  beforeAll(async () => {
    isolatedApp = await createIsolatedTestApp(sourceAppDir, {
      prefix: '.pure-esm-index-',
    });
    const { appDir } = isolatedApp;
    port = await getPort();

    await modernBuild(appDir, [], {
      requiredWorkspacePackages,
    });

    app = await modernServe(appDir, port, {});
    browser = await puppeteer.launch(launchOptions);
    page = await browser.newPage();
    await waitForApiInfoReady(host, port);
  });

  test('stream ssr with bff handle web', async () => {
    await gotoAndWaitForSelector(
      page,
      `${host}:${port}?name=bytedance`,
      '#data',
    );
    const text = await page.$eval('#data', el => el?.textContent);
    expect(text).toMatch('name: bytedance, age: 18');
  });

  test('stream ssr with bff handle web, client nav', async () => {
    const text = await navigateHomeAndReadData(page, `${host}:${port}/user`);
    expect(text).toMatch('name: modernjs, age: 18');
  });

  test('api service should serve normally', () => expectApiInfo(host, port));

  afterAll(() => {
    const resources = new AsyncDisposableStack();
    resources.defer(() =>
      app === undefined ? isolatedApp?.cleanup() : undefined,
    );
    resources.defer(() => browser?.close());
    resources.defer(() => page?.close());
    resources.defer(() =>
      killApp(app).then(() => {
        app = undefined;
      }),
    );
    return resources.disposeAsync();
  });
});
