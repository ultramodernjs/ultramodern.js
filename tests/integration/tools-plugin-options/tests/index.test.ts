import { fs } from '@modern-js/utils';
import path from 'path';
import { modernBuild } from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../');
const distDir = path.join(appDir, 'dist');
describe('tools.less / tools.sass / tools.svgr accept plugin-level options', () => {
  test('build succeeds with parallel less / svgr loaders', async () => {
    const buildRes = await modernBuild(appDir);
    expect(buildRes.code).toBe(0);

    // route styles are minified (rgb(1, 2, 3) becomes #010203)
    const cssDir = path.join(distDir, 'static/css');
    expect(await fs.pathExists(cssDir)).toBe(true);
    const files = await fs.readdir(cssDir, { recursive: true });
    const css = (
      await Promise.all(
        files
          .map(String)
          .filter(file => file.endsWith('.css'))
          .map(file => fs.readFile(path.join(cssDir, file), 'utf-8')),
      )
    ).join('\n');
    expect(css).toMatch(/\.less-box\s*\{[^}]*(#010203|rgb\(1,\s*2,\s*3\))/);
    expect(css).toMatch(/\.scss-box\s*\{[^}]*(#040506|rgb\(4,\s*5,\s*6\))/);
  });
});
