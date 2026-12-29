import { fs } from '@modern-js/utils';
import { generateRoutes } from '../../src/utils/routes';

describe('routes', () => {
  test('generateRoutes', async () => {
    rstest.spyOn(fs, 'outputFile').mockImplementation(() => Promise.resolve());

    const mockAppContext = {
      serverRoutes: [],
      distDirectory: './dist',
    };
    await generateRoutes(mockAppContext);
    expect(fs.outputFile).toHaveBeenCalledTimes(1);
    expect(fs.outputFile).toHaveBeenCalledWith(
      expect.stringMatching(/^dist[\\/]route\.json$/),
      JSON.stringify({ routes: [] }, null, 2),
    );
  });
});
