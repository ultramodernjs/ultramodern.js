import {
  authenticateDescriptor as authenticate,
  githubReader as reader,
  verifyRelease as release,
  verifySource as source,
} from '../ultramodern-artifacts/transport.mjs';
import { supportProtocol as protocol } from './protocol.mjs';
/** @param {Omit<Parameters<typeof reader>[0],'protocol'>} [options] */
export const githubReader = (options = {}) =>
  reader({
    ...options,
    token:
      options.token ?? process.env['GH_TOKEN'] ?? process.env['GITHUB_TOKEN'],
    protocol,
  });
/** @param {import('../ultramodern-artifacts/transport.mjs').Producer} producer
 * @param {import('../ultramodern-artifacts/transport.mjs').Reader} readGithub
 * @param {{publishing?:boolean}} [options] */
export const verifySource = (producer, readGithub, options) =>
  source({ ...options, protocol, producer, readGithub });
/** @param {unknown} value
 * @param {import('../ultramodern-artifacts/transport.mjs').Descriptor} descriptor
 * @param {{draft?:boolean,partial?:boolean}} [options] */
export const verifyRelease = (value, descriptor, options) =>
  release({ ...options, protocol, release: value, descriptor });
/** @param {Omit<Parameters<typeof authenticate>[0],'protocol'|'readGithub'> & {token?:string|null|undefined,readGithub?:import('../ultramodern-artifacts/transport.mjs').Reader|undefined}} options */
export const authenticateDescriptor = options => {
  const { readGithub = githubReader(options) } = options;
  return authenticate({ ...options, protocol, readGithub });
};
