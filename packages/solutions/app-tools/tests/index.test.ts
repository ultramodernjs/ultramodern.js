import { join } from 'node:path';
import {
  type AppUserConfig,
  appTools,
  mergeConfig,
  resolveModernRsbuildConfig,
} from '../src';
import type { buildDefaultLazyCompilationTest } from '../src/builder/shared/lazyCompilation';

function hasLazyFilter(
  value: unknown,
): value is { test: ReturnType<typeof buildDefaultLazyCompilationTest> } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'test' in value &&
    typeof value.test === 'function'
  );
}

describe('merge config', () => {
  test('should replace property deeply', () => {
    expect(
      mergeConfig([
        {
          source: { disableDefaultEntries: false },
          output: { polyfill: 'usage' },
        },
        {
          source: { disableDefaultEntries: true },
          output: { polyfill: 'entry' },
        },
      ]),
    ).toEqual({
      source: { disableDefaultEntries: true },
      output: { polyfill: 'entry' },
    });
  });
});

describe('resolveModernRsbuildConfig lazy compilation', () => {
  const defaultLazyCompilation = { imports: true, entries: false };
  const cases = [
    ['CSR', {}, defaultLazyCompilation],
    ['default stream SSR', { server: { ssr: true } }, defaultLazyCompilation],
    [
      'explicit stream SSR',
      { server: { ssr: { mode: 'stream' } } },
      defaultLazyCompilation,
    ],
    [
      'stream-only entries',
      { server: { ssrByEntries: { a: false, b: { mode: 'stream' } } } },
      defaultLazyCompilation,
    ],
    ['string SSR', { server: { ssr: { mode: 'string' } } }, false],
    [
      'a string SSR entry',
      { server: { ssrByEntries: { a: true, b: { mode: 'string' } } } },
      false,
    ],
    ['SSG', { output: { ssg: true } }, false],
    ['an SSG entry', { output: { ssgByEntries: { main: true } } }, false],
    ['explicit false', { dev: { lazyCompilation: false } }, false],
    [
      'explicit options',
      { dev: { lazyCompilation: { imports: false } } },
      { imports: false },
    ],
  ] satisfies [string, AppUserConfig, unknown][];

  it.each(cases)('resolves %s', async (_name, config, expected) => {
    const cwd = join(__dirname, 'fixtures/subcommand');
    const { rsbuildConfig } = await resolveModernRsbuildConfig({
      command: 'dev',
      cwd,
      configPath: join(cwd, 'config.ts'),
      modifyModernConfig: () => ({ ...config, plugins: [appTools()] }),
    });
    const lazy = rsbuildConfig.dev?.lazyCompilation;
    if (expected !== defaultLazyCompilation) {
      expect(lazy).toEqual(expected);
      return;
    }
    expect(lazy).toMatchObject(defaultLazyCompilation);
    if (!hasLazyFilter(lazy)) {
      throw new Error('Expected a source-aware lazy compilation filter');
    }
    expect(lazy.test({ resource: join(cwd, 'src/view.tsx') })).toBe(true);
    expect(
      lazy.test({ resource: join(cwd, 'node_modules/pkg/index.js') }),
    ).toBe(false);
  });
});
