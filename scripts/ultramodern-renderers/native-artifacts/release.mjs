import {
  publishArtifactRelease,
  verifyPayloads as verify,
} from '../../ultramodern-artifacts/release.mjs';
import * as protocol from './protocol.mjs';
/**
 * @param {import('../../ultramodern-artifacts/transport.mjs').Descriptor} descriptor
 * @param {import('../../ultramodern-artifacts/release.mjs').Payloads['payloads']} payloads
 */
export const verifyPayloads = (descriptor, payloads) =>
  verify({ protocol, descriptor, payloads });
/** @param {Omit<Parameters<typeof publishArtifactRelease>[0], 'protocol'>} options */
export const publishRelease = options =>
  publishArtifactRelease({ ...options, protocol });
