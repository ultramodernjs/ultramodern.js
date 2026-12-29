import path from 'path';
import { modernBuild } from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../');

function processStdout(stdout: string) {
  const cleaned = stdout.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
  return cleaned.replace(/\r\n/g, '\n').trim();
}

function verifyOrder(output: string, expectedOrder: string[]): boolean {
  let currentIndex = 0;
  const lines = output.split('\n');

  for (const line of lines) {
    const expected = expectedOrder[currentIndex];
    if (expected !== undefined && line.includes(expected)) {
      currentIndex++;
    }
    if (currentIndex === expectedOrder.length) {
      return true;
    }
  }

  return false;
}
describe('build', () => {
  test('hooks', async () => {
    const buildResult = await modernBuild(appDir);

    if (buildResult.code !== 0) {
      console.error(
        `modernBuild failed for ${appDir} with exit code ${buildResult.code}\n` +
          `stdout:\n${buildResult.stdout}\n` +
          `stderr:\n${buildResult.stderr}`,
      );
    }

    expect(buildResult.code).toEqual(0);

    const cleanOutput = processStdout(buildResult.stdout);
    const expectedOrder = [
      'modifyBundlerChain',
      'tools.bundlerChain',
      'modifyRspackConfig',
      'tools.rspack',
    ];

    expect(verifyOrder(cleanOutput, expectedOrder)).toBeTruthy();
  });
});
