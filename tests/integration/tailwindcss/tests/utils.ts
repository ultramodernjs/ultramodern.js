import puppeteer from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

export async function launchAppWithPage(appDir: string) {
  const port = await getPort();
  const app = await launchApp(appDir, port);
  const browser = await puppeteer.launch(launchOptions as any);
  const page = await browser.newPage();

  await page.goto(`http://localhost:${port}`);

  return {
    app,
    page,
    async clear() {
      await killApp(app);
      await page.close();
      await browser.close();
    },
  };
}
