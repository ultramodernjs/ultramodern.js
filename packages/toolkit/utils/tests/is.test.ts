import {
  isEmpty,
  isSSGEntry,
  isSSR,
  isStreamSSRConfig,
  isTest,
  isUseRsc,
  isUseSSRBundle,
} from '../src';

describe('validate', () => {
  afterEach(() => {
    rstest.unstubAllEnvs();
  });
  it('should validate empty object correctly', () => {
    expect(isEmpty({})).toBeTruthy();
    expect(isEmpty({ foo: 'bar' })).toBeFalsy();
  });

  it('should validate ssr config correctly', () => {
    expect(isSSR({})).toBeFalsy();

    expect(
      isSSR({
        server: { ssr: {} },
      }),
    ).toBeTruthy();

    expect(
      isSSR({
        server: {
          ssrByEntries: {
            'page-a': false,
          },
        },
      }),
    ).toBeFalsy();

    expect(
      isSSR({
        server: {
          ssrByEntries: {
            'page-a': true,
          },
        },
      }),
    ).toBeTruthy();
  });

  it('should validate ssr bundle correctly', () => {
    expect(isUseSSRBundle({})).toBeFalsy();

    expect(isUseSSRBundle({ output: { ssg: true } })).toBeTruthy();

    expect(
      isUseSSRBundle({
        server: { ssr: {} },
      }),
    ).toBeTruthy();
  });

  it.each([
    { name: 'missing config', config: undefined, expected: false },
    { name: 'missing RSC option', config: { server: {} }, expected: false },
    {
      name: 'disabled RSC',
      config: { server: { rsc: false } },
      expected: false,
    },
    { name: 'enabled RSC', config: { server: { rsc: true } }, expected: true },
  ])('returns a literal boolean for $name', ({ config, expected }) => {
    expect(isUseRsc(config)).toBe(expected);
  });

  it('enables native RSC options without changing their environment map', () => {
    const environments = Object.freeze({
      server: 'workerSSR',
      client: 'client',
    });
    const rsc = Object.freeze({ environments });
    const config = Object.freeze({ server: Object.freeze({ rsc }) });

    expect(isUseRsc(config)).toBe(true);
    expect(config.server.rsc).toBe(rsc);
    expect(config.server.rsc.environments).toBe(environments);
    expect(environments).toEqual({ server: 'workerSSR', client: 'client' });
  });

  it('should detect the stream ssr option correctly', () => {
    expect(isStreamSSRConfig(undefined)).toBe(false);
    expect(isStreamSSRConfig(false)).toBe(false);
    expect(isStreamSSRConfig(true)).toBe(true);
    expect(isStreamSSRConfig({})).toBe(true);
    expect(isStreamSSRConfig({ mode: 'stream' })).toBe(true);
    expect(isStreamSSRConfig({ mode: 'string' })).toBe(false);
  });

  it('should validate test env correctly', () => {
    rs.stubEnv('NODE_ENV', 'test');
    expect(isTest()).toBeTruthy();

    rs.stubEnv('NODE_ENV', 'production');
    expect(isTest()).toBeFalsy();
  });

  it('should detect ssg config correctly', () => {
    const useSSG = isSSGEntry({ output: {} } as any, 'main', [
      { entryName: 'main' },
    ]);
    expect(useSSG).toBeFalsy();

    const useSSG1 = isSSGEntry({ output: { ssg: true } } as any, 'main', [
      { entryName: 'main' },
    ]);
    expect(useSSG1).toBeTruthy();

    const useSSG2 = isSSGEntry(
      { output: { ssgByEntries: { home: false } } } as any,
      'home',
      [{ entryName: 'main' }, { entryName: 'home' }],
    );
    expect(useSSG2).toBeFalsy();

    const useSSG3 = isSSGEntry(
      { output: { ssgByEntries: { home: {} } } } as any,
      'home',
      [{ entryName: 'main' }, { entryName: 'home' }],
    );
    expect(useSSG3).toBeTruthy();
  });
});
