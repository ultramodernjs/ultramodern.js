import { expect, it } from '@rstest/core';
import { resolveReactWorkerRscOptions } from '../../../src/renderers/react/rsc-worker-integration';

it('checks inherited role overrides even without enumerable environment keys', () => {
  const environments = Object.create({ client: 'other' });
  expect(() => resolveReactWorkerRscOptions({ environments })).toThrow(
    'environments.client',
  );
});
