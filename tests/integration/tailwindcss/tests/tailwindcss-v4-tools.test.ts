import { resolveTestApp } from '../../../utils/modernTestUtils';
import { launchAppWithPage } from './utils';

rstest.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

describe('use tailwindcss v4', () => {
  test(`should show style by use tailwindcss theme`, async () => {
    const appDir = resolveTestApp(__dirname, 'tailwindcss-v4-tools');
    const { page, clear } = await launchAppWithPage(appDir);
    try {
      const primaryColorElement = await page.waitForSelector('.bg-primary');
      const backgroundColor = await page.evaluate(element => {
        if (element === null) {
          throw new Error('Missing .bg-primary');
        }
        return window.getComputedStyle(element).backgroundColor;
      }, primaryColorElement);

      expect(backgroundColor).toMatch(/rgb\(0, 0, 255\)|#0000ff|blue/i);
    } finally {
      await clear();
    }
  });
});
