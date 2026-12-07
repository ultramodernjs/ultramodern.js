import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createSharedApi } from '../src/ultramodern-workspace/api/shared';

const require = createRequire(import.meta.url);
const {
  microVerticalApiBaselineViolation,
} = require('../../code-tools/dist/cjs/microvertical-api-boundary.cjs');
const owner = path.resolve(__dirname, '../../../server/bff-effect');
const service = {
  id: 'inventory-stock',
  api: { consumedBy: [], prefix: '/warehouse-api', stem: 'warehouse-items' },
};
const source = createSharedApi(service, { scope: 'warehouse' });
const validate = (content: string) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'um-generated-api-owner-'),
  );
  try {
    fs.mkdirSync(path.join(root, 'node_modules/@modern-js'), {
      recursive: true,
    });
    fs.symlinkSync(
      owner,
      path.join(root, 'node_modules/@modern-js/bff-effect'),
      'dir',
    );
    const file = path.join(root, 'api.ts');
    fs.writeFileSync(file, content);
    return microVerticalApiBaselineViolation('warehouse-items', file, {
      baselinePackage: '@modern-js/bff-effect/microvertical-api',
      baselinePackageDirectory: owner,
      apiPrefix: '/warehouse-api',
      basePath: '/warehouse-api/warehouse-items',
      effectClientPackage: '@modern-js/bff-effect/effect-client',
      ownerId: 'inventory-stock',
      readinessPath: '/warehouse-api/warehouse-items/readiness',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
test('generated public API uses the installed native owner with unchanged business operation IDs', () => {
  expect(validate(source)).toBeUndefined();
});
test('package checker rejects an unconstructed readiness operation', () => {
  expect(
    validate(
      source.replace(
        'readiness: createMicroVerticalOperationContext(',
        'readiness: fake(',
      ),
    ),
  ).toBeDefined();
});
