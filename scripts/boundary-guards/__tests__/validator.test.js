const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { validateImportGuards } = require('../validator');

test('guards flag banned imports and re-exports but allow local imports', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-boundary-guards-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'input.ts'),
    `import example from '@modules/example';
     import './local';
     export * from '@modules/barrel';`,
  );

  const { violations } = validateImportGuards({
    importGuards: [
      {
        id: 'no-domain',
        roots: ['.'],
        bannedImportPatterns: ['^@modules/[^/]+'],
      },
    ],
    rootDir: dir,
  });

  assert.deepEqual(violations.map(item => item.specifier).sort(), [
    '@modules/barrel',
    '@modules/example',
  ]);
  for (const violation of violations) {
    assert.equal(violation.guardId, 'no-domain');
  }
});
