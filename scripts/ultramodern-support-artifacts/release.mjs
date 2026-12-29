import {
  publishArtifactRelease,
  verifyPayloads as verify,
} from '../ultramodern-artifacts/release.mjs';
import { supportProtocol as protocol } from './protocol.mjs';
/** @param {Parameters<typeof verify>[0]['descriptor']} descriptor @param {ReadonlyMap<string,Buffer>} payloads */
export const verifyPayloads = (descriptor, payloads) =>
  verify({ protocol, descriptor, payloads });
/** @param {Omit<Parameters<typeof publishArtifactRelease>[0],'protocol'>} options */
export const publishRelease = options =>
  publishArtifactRelease({ ...options, protocol });
