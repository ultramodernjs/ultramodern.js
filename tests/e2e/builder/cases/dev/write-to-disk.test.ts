import { expect, test } from '@playwright/test';
import { join } from 'path';
import { dev, getHrefByEntryName, getRandomPort } from '../../scripts/shared';

const fixtures = __dirname;

test('writeToDisk default', async ({ page }) => {
  const port = await getRandomPort();
  let builder: Awaited<ReturnType<typeof dev>> | undefined;
  try {
    builder = await dev({
      cwd: join(fixtures, 'basic'),
      entry: {
        main: join(fixtures, 'basic', 'src/index.ts'),
      },
      builderConfig: {
        dev: {
          client: {
            host: '',
            port: '',
          },
        },
        server: {
          port,
        },
      },
    });

    expect(builder.port).toBe(port);
    await page.goto(getHrefByEntryName('main', builder.port));

    const locator = page.locator('#test');
    await expect(locator).toHaveText('Hello Builder!');
  } finally {
    await builder?.server.close();
  }
});

test('writeToDisk false', async ({ page }) => {
  const port = await getRandomPort();
  let builder: Awaited<ReturnType<typeof dev>> | undefined;
  try {
    builder = await dev({
      cwd: join(fixtures, 'basic'),
      entry: {
        main: join(fixtures, 'basic', 'src/index.ts'),
      },
      builderConfig: {
        dev: {
          writeToDisk: false,
        },
        server: {
          port,
        },
      },
    });

    expect(builder.port).toBe(port);
    await page.goto(getHrefByEntryName('main', builder.port));

    const locator = page.locator('#test');
    await expect(locator).toHaveText('Hello Builder!');
  } finally {
    await builder?.server.close();
  }
});

test('writeToDisk true', async ({ page }) => {
  const port = await getRandomPort();
  let builder: Awaited<ReturnType<typeof dev>> | undefined;
  try {
    builder = await dev({
      cwd: join(fixtures, 'basic'),
      entry: {
        main: join(fixtures, 'basic', 'src/index.ts'),
      },
      builderConfig: {
        dev: {
          writeToDisk: true,
        },
        server: {
          port,
        },
      },
    });

    expect(builder.port).toBe(port);
    await page.goto(getHrefByEntryName('main', builder.port));

    const test = page.locator('#test');
    await expect(test).toHaveText('Hello Builder!');
  } finally {
    await builder?.server.close();
  }
});
