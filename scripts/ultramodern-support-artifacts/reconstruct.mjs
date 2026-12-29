import {
  reconstructArtifact,
  validateRecipe as validate,
  verifySourceQualification as verify,
} from '../ultramodern-artifacts/reconstruct.mjs';
import { supportProtocol as protocol } from './protocol.mjs';
/** @param {Omit<Parameters<typeof reconstructArtifact>[0],'protocol'>} options */
export const reconstruct = options =>
  reconstructArtifact({ ...options, protocol });
/** @param {unknown} recipe */
export const validateRecipe = recipe => validate({ protocol, recipe });
/** @param {Parameters<typeof verify>[0]['recipe']} recipe @param {unknown} evidence */
export const verifySourceQualification = (recipe, evidence) =>
  verify({ protocol, recipe, evidence });
