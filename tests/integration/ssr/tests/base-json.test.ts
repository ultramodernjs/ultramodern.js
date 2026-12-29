import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  resolveTestApp,
} from '../../../utils/modernTestUtils';
import { expectPageToMatchTextContent } from '../../../utils/rstestPuppeteer';

async function basicUsage(page: Page, appPort: number) {
  await page.goto(`http://localhost:${appPort}/user/1`, {
    waitUntil: ['networkidle0'],
  });
  await expectPageToMatchTextContent(page, 'user1-18');
}

async function errorThrown(page: Page, appPort: number) {
  await page.goto(`http://localhost:${appPort}/error`, {
    waitUntil: ['networkidle0'],
  });

  await expectPageToMatchTextContent(page, /error occurs/);
}

async function errorThrownInClientNavigation(page: Page, appPort: number) {
  await page.goto(`http://localhost:${appPort}`, {
    waitUntil: ['networkidle0'],
  });

  await page.click('#error-btn');
  await page.waitForSelector('.error');
  const element = await page.$('.error');
  const elementContent = await page.evaluate(el => el?.textContent, element);
  expect(elementContent).toBe('error occurs');
}

async function redirectInLoader(page: Page, appPort: number) {
  const res = await page.goto(`http://localhost:${appPort}/redirect`, {
    waitUntil: ['networkidle0'],
  });

  const body = await res!.text();
  expect(body).toMatch(/Root layout/);
  expect(body).not.toMatch(/Redirect page/);
}

describe('Traditional SSR in json data', () => {
  const resources = new AsyncDisposableStack();
  let appPort: number;
  let page: Page;

  beforeAll(async () => {
    const appDir = resolveTestApp(__dirname, 'base-json');
    appPort = await getPort();
    const app = await launchApp(appDir, appPort, {});
    resources.defer(() => killApp(app));

    const browser = await puppeteer.launch(launchOptions);
    resources.defer(() => browser.close());
    page = await browser.newPage();
  });

  afterAll(() => resources.disposeAsync());

  test(`basic usage`, () => basicUsage(page, appPort));

  test('error thrown in loader', () => errorThrown(page, appPort));

  test('error thrown in client navigation', () =>
    errorThrownInClientNavigation(page, appPort));

  test('redirect in loader', () => redirectInLoader(page, appPort));
});
