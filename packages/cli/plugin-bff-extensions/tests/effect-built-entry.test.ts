import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from '@rstest/core';

import {
  bundleBuiltEffectEntryForNode,
  resolveEffectEntryPaths,
} from '../src/effect-source-loader/built-entry';

function makeTempDir(prefix: string) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function withTempDirs<T>(
  [appPrefix, ...otherPrefixes]: [string, ...string[]],
  run: (directories: [string, ...string[]]) => Promise<T> | T,
): Promise<T> {
  const directories: [string, ...string[]] = [makeTempDir(appPrefix)];
  try {
    for (const prefix of otherPrefixes) directories.push(makeTempDir(prefix));
    return await run(directories);
  } finally {
    for (const directory of directories) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
}

describe('bundleBuiltEffectEntryForNode', () => {
  test('rejects an Effect entry that escapes the application directory', async () => {
    await withTempDirs(
      ['modern-built-entry-app-', 'modern-built-entry-outside-'],
      async ([appDirectory, outsideDirectory]) => {
        if (outsideDirectory === undefined)
          throw new Error('Missing outside fixture directory');
        const outsideEntry = path.join(outsideDirectory, 'entry.ts');
        fs.writeFileSync(outsideEntry, 'export default {};');

        await expect(
          bundleBuiltEffectEntryForNode({
            appDir: appDirectory,
            apiDir: path.join(appDirectory, 'api'),
            distDir: path.join(appDirectory, 'dist'),
            effectEntry: outsideEntry,
            format: 'esm',
          }),
        ).rejects.toThrow(
          `Effect BFF entry must be inside the application directory: ${outsideEntry.replaceAll(path.sep, '/')}`,
        );
      },
    );
  });

  test('rejects when the compiler never emitted the entry into the dist directory', async () => {
    await withTempDirs(['modern-built-entry-app-'], async ([appDirectory]) => {
      const apiDirectory = path.join(appDirectory, 'api');
      fs.mkdirSync(apiDirectory, { recursive: true });
      const sourceEntry = path.join(apiDirectory, 'index.ts');
      fs.writeFileSync(sourceEntry, 'export default {};');
      const distDirectory = path.join(appDirectory, 'dist');

      await expect(
        bundleBuiltEffectEntryForNode({
          appDir: appDirectory,
          apiDir: apiDirectory,
          distDir: distDirectory,
          format: 'esm',
        }),
      ).rejects.toThrow(
        `Effect BFF entry was not emitted into ${distDirectory}: ${sourceEntry.replaceAll(path.sep, '/')}`,
      );
    });
  });
});

describe('resolveEffectEntryPaths', () => {
  test('rewrites the resolved TypeScript entry to its emitted JavaScript path', async () => {
    await withTempDirs(['modern-built-entry-app-'], ([appDirectory]) => {
      const apiDirectory = path.join(appDirectory, 'api');
      fs.mkdirSync(apiDirectory, { recursive: true });
      const sourceEntry = path.join(apiDirectory, 'index.ts');
      fs.writeFileSync(sourceEntry, 'export default {};');

      const resolved = resolveEffectEntryPaths({
        appDir: appDirectory,
        apiDir: apiDirectory,
      });

      expect(resolved.sourceEffectEntry).toBe(
        sourceEntry.replaceAll(path.sep, '/'),
      );
      expect(resolved.relativeEffectEntry).toBe('api/index.js');
    });
  });

  test('falls back to an empty relative entry when no Effect entry exists', async () => {
    await withTempDirs(['modern-built-entry-app-'], ([appDirectory]) => {
      const resolved = resolveEffectEntryPaths({
        appDir: appDirectory,
        apiDir: path.join(appDirectory, 'api'),
      });

      expect(resolved.sourceEffectEntry).toBeUndefined();
      expect(resolved.relativeEffectEntry).toBe('');
    });
  });
});
