import * as core from '../../ultramodern-artifacts/transport.mjs';
import * as protocol from './protocol.mjs';

export { readBytes } from '../../ultramodern-artifacts/transport.mjs';
/**
 * @param {Omit<Parameters<typeof core.githubReader>[0], 'protocol'>} options
 */
export const githubReader = (options = {}) =>
  core.githubReader({ ...options, protocol });
/**
 * @param {core.Producer} producer
 * @param {core.Reader} readGithub
 * @param {Omit<Parameters<typeof core.verifySource>[0], 'protocol'|'producer'|'readGithub'>} options
 */
export const verifySource = (producer, readGithub, options = {}) =>
  core.verifySource({ ...options, protocol, producer, readGithub });
/**
 * @param {core.Descriptor} descriptor
 */
export const releaseBody = descriptor =>
  core.releaseBody({ protocol, descriptor });
/**
 * @param {unknown} release
 * @param {core.Descriptor} descriptor
 * @param {Omit<Parameters<typeof core.verifyRelease>[0], 'protocol'|'release'|'descriptor'>} options
 */
export const verifyRelease = (release, descriptor, options = {}) =>
  core.verifyRelease({ ...options, protocol, release, descriptor });
/**
 * @param {core.Descriptor} descriptor
 * @param {Omit<Parameters<typeof core.authenticateDescriptor>[0], 'protocol'|'descriptor'>} options
 */
export const authenticateDescriptor = (descriptor, options = {}) =>
  core.authenticateDescriptor({ ...options, protocol, descriptor });
