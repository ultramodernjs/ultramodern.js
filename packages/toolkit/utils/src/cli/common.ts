import debug from '../../compiled/debug';

export { wait } from '../universal/wait';

/**
 * Create debug function with unified namespace prefix.
 * @param scope - Custom module name of your debug function.
 * @returns Debug function which namespace start with modern-js:.
 */
export const createDebugger = (scope: string) => debug(`modern-js:${scope}`);

export const clearConsole = () => {
  if (process.stdout.isTTY && !Boolean(process.env['DEBUG'])) {
    process.stdout.write('\x1B[H\x1B[2J');
  }
};
