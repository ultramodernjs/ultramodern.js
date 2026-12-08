import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bindSupportProtocol } from './protocol-policy.mjs';

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
export const inputs = freeze(
  JSON.parse(
    fs.readFileSync(new URL('./inputs.json', import.meta.url), 'utf8'),
  ),
);
const cohort = Object.freeze({
  '@effect/opentelemetry': '4.1.4',
  '@rstest/core': '0.12.6',
  'ioredis-mock': '8.13.1',
  '@types/ioredis-mock': '8.2.8',
  '@tanstack/react-router': '1.170.46',
  'rsbuild-plugin-dts': '1.1.1',
});
assert.deepEqual(
  Object.keys(inputs).sort(),
  Object.keys(cohort).sort(),
  'support inputs must be exactly the active cohort',
);
export const { protocol: supportProtocol, inspectSupportTarball } =
  bindSupportProtocol({ cohort, inputs });
