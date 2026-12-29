import { EventEmitter } from 'node:events';
import type { ModernServerContext } from '@modern-js/types/server';
import httpMocks from 'node-mocks-http';

// Node middleware and the Web renderer must see the same URL and authored
// headers. A binding belongs to one request, never to the shared entry mount.
export function createPrerenderBindings(
  request: Request,
): Pick<ModernServerContext, 'req' | 'res'> {
  const url = new URL(request.url);
  const socket = {};
  return httpMocks.createMocks(
    {
      method: 'GET',
      url: url.pathname + url.search,
      path: url.pathname,
      headers: {
        'user-agent': 'SSG-Renderer/1.0',
        accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.5',
        'accept-encoding': 'gzip, deflate',
        connection: 'keep-alive',
        ...Object.fromEntries(request.headers),
      },
      httpVersion: '1.1',
      httpVersionMajor: 1,
      httpVersionMinor: 1,
      complete: true,
      rawHeaders: [],
      socket,
      connection: socket,
    },
    { eventEmitter: EventEmitter },
  );
}
