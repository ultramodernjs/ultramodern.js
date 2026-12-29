import { getAutoInjectEnv } from '../../src/utils/env';

describe('test env utils', () => {
  it('should get auto inject env vars correctly', () => {
    using _name = rstest.stubEnv('MODERN_NAME', 'Modern.js');
    using _region = rstest.stubEnv('MODERN_REGION', 'China');
    using _ssr = rstest.stubEnv('MODERN_MF_APP_SSR', 'true');
    using _otherName = rstest.stubEnv('MODERNA_NAME', 'Error');

    const globalVars = getAutoInjectEnv({ metaName: 'modern' } as any);
    expect(globalVars['process.env.MODERN_NAME']).toBe('Modern.js');
    expect(globalVars['process.env.MODERN_REGION']).toBe('China');
    expect(globalVars['process.env.MODERN_MF_APP_SSR']).toBeUndefined();
    expect(globalVars['process.env.MODERNA_NAME']).toBeUndefined();
  });
});
