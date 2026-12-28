import {
  reconstructArtifact,
  validateRecipe as validate,
  verifySourceQualification as verify,
} from '../../ultramodern-artifacts/reconstruct.mjs';
import * as protocol from './protocol.mjs';

export {
  applyExactPatch,
  packFiles,
} from '../../ultramodern-artifacts/reconstruct.mjs';
/** @param {unknown} recipe */
export const validateRecipe = recipe =>
  validate({ protocol: protocol, recipe });
/** @param {import('../../ultramodern-artifacts/reconstruct.mjs').Recipe} recipe @param {unknown} evidence */
export const verifySourceQualification = (recipe, evidence) =>
  verify({ protocol: protocol, recipe, evidence });
/** @param {Omit<Parameters<typeof reconstructArtifact>[0], 'protocol'>} options */
export const reconstruct = options =>
  reconstructArtifact({ ...options, protocol: protocol });
