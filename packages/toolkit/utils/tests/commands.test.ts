import { getArgv, getCommand, isDevCommand } from '../src';

describe('test commands utils', () => {
  const argv = process.argv;

  beforeEach(() => {
    rstest.stubEnv('MODERN_ARGV', undefined);
  });

  afterEach(() => {
    process.argv = argv;
    rstest.unstubAllEnvs();
  });

  test('should get command correctly', () => {
    process.argv = ['', '', 'dev'];
    expect(getCommand()).toBe('dev');

    rstest.stubEnv('MODERN_ARGV', ['', '', 'start'].join(' '));
    expect(getCommand()).toBe('start');
  });

  test('should get argv correctly', () => {
    process.argv = ['', '', 'dev'];
    expect(getArgv()).toEqual(['dev']);

    rstest.stubEnv('MODERN_ARGV', ['', '', 'start'].join(' '));
    expect(getArgv()).toEqual(['start']);
  });

  test('should detect dev command correctly', () => {
    process.argv = ['', '', 'dev'];
    expect(isDevCommand()).toBeTruthy();

    rstest.stubEnv('MODERN_ARGV', ['', '', 'build'].join(' '));
    expect(isDevCommand()).toBeFalsy();
  });
});
