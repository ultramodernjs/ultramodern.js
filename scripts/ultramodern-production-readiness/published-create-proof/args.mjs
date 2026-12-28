import { readableErpVerticalNames } from './constants.mjs';

/** @param {number} index */
function generatedVerticalName(index) {
  return `erp-vertical-${String(index + 1).padStart(3, '0')}`;
}

/** @param {number} count */
function generateVerticalNames(count) {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error('vertical count must be a non-negative integer');
  }
  return Array.from(
    { length: count },
    (_, index) =>
      readableErpVerticalNames[index] ?? generatedVerticalName(index),
  );
}

export { generateVerticalNames };
