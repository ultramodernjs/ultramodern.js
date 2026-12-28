import type { LaunchOptions } from 'puppeteer';

// The verifier loads these from the test installation, not its own process.
export type ModernTestHost = {
  launchOptions: LaunchOptions;
  getPort(): Promise<number>;
  killApp(instance: { readonly pid: number }): Promise<void>;
  createIsolatedTestApp(
    sourceAppDir: string,
    options?: { parentDir?: string; prefix?: string; exclude?: string[] },
  ): Promise<{ appDir: string; cleanup(): Promise<void> }>;
};
