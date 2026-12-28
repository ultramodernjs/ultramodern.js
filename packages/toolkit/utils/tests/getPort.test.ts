import { once } from 'node:events';
import net from 'node:net';
import { getPort } from '../src';

function portOf(server: net.Server) {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected a listening TCP socket');
  }
  return address.port;
}

describe('get port', () => {
  const listenToPort = async (port: number) => {
    const server = net.createServer();
    server.listen({ port, host: '0.0.0.0' });
    await once(server, 'listening');
    return server;
  };

  test('should get port number correctly', async () => {
    const server = await listenToPort(0);
    const originalPort = portOf(server);
    await server[Symbol.asyncDispose]();
    expect(await getPort(String(originalPort))).toBe(originalPort);
  });

  test('should increase port number when the port is occupied', async () => {
    // The OS may assign a port with a busy neighbour on a shared runner.
    for (let attempt = 0; attempt < 10; attempt++) {
      await using server = await listenToPort(0);
      const originalPort = portOf(server);
      if (originalPort === 65535) continue;
      try {
        const neighbour = await listenToPort(originalPort + 1);
        await neighbour[Symbol.asyncDispose]();
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'EADDRINUSE'
        )
          continue;
        throw error;
      }
      await expect(getPort(originalPort, { tryLimits: 0 })).rejects.toThrow(
        `Port "${originalPort}" is occupied`,
      );
      expect(await getPort(originalPort, { tryLimits: 1 })).toBe(
        originalPort + 1,
      );
      return;
    }
    throw new Error('Could not reserve adjacent TCP ports');
  });

  test('should throw an error when the port is occupied and strictPort is true', async () => {
    await using server = await listenToPort(0);
    const originalPort = portOf(server);
    await expect(getPort(originalPort, { strictPort: true })).rejects.toThrow(
      `Port "${originalPort}" is occupied, please choose another one.`,
    );
  });
});
