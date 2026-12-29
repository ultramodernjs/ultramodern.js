import fs from 'fs';
import os from 'os';
import path from 'path';
import { tryResolve } from '../src';

describe('tryResolve', () => {
  let root: string;

  beforeEach(() => {
    // `~` and spaces are percent-encoded in file URLs, e.g. Windows 8.3
    // names such as `C:\Users\RUNNER~1`.
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern resolve~1-'));
    const pkgDir = path.join(root, 'node_modules/@scope/pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      '{"name":"@scope/pkg"}',
    );
    fs.writeFileSync(path.join(pkgDir, 'base.json'), '{}');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('returns a usable file path in the ESM build when the directory has encoded characters', () => {
    using _env = rstest.stubEnv('MODERN_LIB_FORMAT', 'esm');
    const resolved = tryResolve('@scope/pkg/base.json', root);
    expect(resolved).toBe(
      path.join(fs.realpathSync(root), 'node_modules/@scope/pkg/base.json'),
    );
    expect(fs.existsSync(resolved)).toBe(true);
  });
});
