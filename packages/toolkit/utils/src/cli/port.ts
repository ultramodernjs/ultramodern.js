import { once } from 'node:events';
import net from 'node:net';
import { chalk } from '../compiled';
import { logger } from './logger';

/**
 * Get available free port.
 * @param port - Current port want to use.
 * @param tryLimits - Maximum number of retries.
 * @param strictPort - Whether to throw an error when the port is occupied.
 * @returns Available port number.
 */
export const getPort = async (
  expectPort: string | number,
  {
    tryLimits = 20,
    strictPort = false,
    slient = false,
  }: {
    tryLimits?: number;
    strictPort?: boolean;
    slient?: boolean;
  } = {},
): Promise<number> => {
  const original =
    typeof expectPort === 'string' ? parseInt(expectPort, 10) : expectPort;
  for (let port = original; ; port++) {
    const server = net.createServer();
    server.unref();
    try {
      server.listen({ port, host: '0.0.0.0' });
      await once(server, 'listening');
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'EADDRINUSE'
      ) {
        throw error;
      }
      if (strictPort || port === 65535 || port - original >= tryLimits) {
        throw new Error(
          `Port "${port}" is occupied, please choose another one.`,
        );
      }
      continue;
    }
    await server[Symbol.asyncDispose]();
    if (port !== original && !slient) {
      logger.info(
        `Port ${original} is in use. ${chalk.yellow(`using port ${port}.`)}`,
      );
    }
    return port;
  }
};
