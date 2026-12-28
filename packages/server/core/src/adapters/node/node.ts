import { type Server as NodeServer, ServerResponse } from 'node:http';
import type { Http2SecureServer } from 'node:http2';
import type { Server as NodeHttpsServer } from 'node:https';
import type { NodeRequest, NodeResponse } from '@modern-js/types/server';
import type { RequestHandler } from '../../types';
import { isResFinalized } from './helper';

export const createWebRequest = (
  req: NodeRequest,
  res: NodeResponse,
  body?: BodyInit,
): Request => {
  const headerRecord: [string, string][] = [];

  for (const [key, value] of Object.entries(req.headers)) {
    if (key.startsWith(':')) {
      continue;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined) {
          headerRecord.push([key, item]);
        }
      }
    } else if (value !== undefined) {
      if (typeof value === 'string') {
        headerRecord.push([key, value]);
      }
    }
  }

  const { method = 'GET' } = req;

  const controller = new AbortController();
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers: headerRecord,
    signal: controller.signal,
  };
  res.on('close', () => {
    // HTTP/2 can mark the response finished even when its stream was aborted.
    if (!res.writableFinished || req.aborted) controller.abort('res closed');
  });

  // The socket is the only protocol signal trusted by this adapter. Forwarded
  // headers are client-controlled unless a server-level trusted-proxy policy
  // has normalized them, and server-core currently has no such policy.
  const protocol =
    'encrypted' in req.socket && req.socket.encrypted ? 'https' : 'http';
  const authority = req.headers[':authority'] ?? req.headers.host;
  const url = `${protocol}://${authority}${req.url}`;

  if (body !== undefined) {
    init.body = body;
  } else if (method !== 'GET' && method !== 'HEAD') {
    init.body = requestBody(req);
  }
  if (init.body !== undefined) init.duplex = 'half';
  return new Request(url, init);
};

const noop = () => {};

// `Http2ServerResponse` has no `destroyed`, its stream has.
const isDestroyed = (res: NodeResponse) =>
  'stream' in res ? res.stream.destroyed : res.destroyed;

const createAbortError = () =>
  Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });

// Do not take ownership until a web reader pulls: native middleware may pipe
// the request instead. An iterator's return() would wait for a pending read,
// and destroying the request on cancellation would also kill the response.
function requestBody(req: NodeRequest) {
  let detach: (() => void) | undefined;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (detach === undefined) {
          if (req.readableEnded) {
            controller.close();
            return;
          }
          if (req.destroyed) {
            controller.error(req.errored ?? createAbortError());
            return;
          }
          const onData = (chunk: Uint8Array) => {
            req.pause();
            controller.enqueue(chunk);
          };
          const onEnd = () => {
            detach?.();
            controller.close();
          };
          const onError = (error: unknown) => {
            detach?.();
            controller.error(error);
          };
          const onClose = () => onError(createAbortError());
          detach = () => {
            req.off('data', onData);
            req.off('end', onEnd);
            req.off('error', onError);
            req.off('close', onClose);
          };
          req.on('end', onEnd);
          req.on('error', onError);
          req.on('close', onClose);
          req.on('data', onData);
        }
        req.resume();
      },
      cancel() {
        if (detach !== undefined) {
          detach();
          // Drain the unread bytes for keep-alive without retaining a reader.
          req.resume();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Write the body with a reader loop, which is much cheaper than
 * `body.pipeTo(Writable.toWeb(res))`, while keeping the same semantics:
 * - wait for 'drain' when `res.write()` returns false;
 * - destroy `res` with the error if the body errors;
 * - cancel the body if `res` closes, errors or throws before the body is
 *   fully written, and reject with that error (an `ABORT_ERR` when the client
 *   disconnects).
 * Unlike `pipeTo`, it resolves once `res.end()` is called instead of waiting
 * for the response to finish.
 */
const writeBody = async (
  body: ReadableStream<Uint8Array>,
  res: NodeResponse,
) => {
  const reader = body.getReader();
  // HTTP/1 and HTTP/2 overload write differently but both accept byte chunks.
  const output: { write(chunk: Uint8Array): boolean } = res;
  let abortError: unknown;
  let cancelled: Promise<void> | undefined;
  let resume: (() => void) | undefined;
  let waitsForDrain = false;
  const onDrain = () => resume?.();
  const abort = (error: unknown) => {
    if (cancelled !== undefined) {
      return;
    }
    abortError = error;
    cancelled = reader.cancel(error);
    cancelled.catch(noop);
    resume?.();
  };
  const onClose = () => abort(createAbortError());

  res.on('close', onClose);
  res.on('error', abort);
  try {
    if (isDestroyed(res)) {
      onClose();
    }
    while (cancelled === undefined) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        res.destroy(
          error instanceof Error
            ? error
            : new Error('Response body failed', { cause: error }),
        );
        throw error;
      }
      if (result.done === true || cancelled !== undefined) {
        break;
      }
      try {
        if (!output.write(result.value) && cancelled === undefined) {
          if (!waitsForDrain) {
            // Listen once per response: a compression middleware may forward
            // `drain` listeners to its own stream, where `res.off()` can't
            // remove them.
            waitsForDrain = true;
            res.on('drain', onDrain);
          }
          await new Promise<void>(resolve => {
            resume = resolve;
          });
          resume = undefined;
        }
      } catch (error) {
        abort(error);
      }
    }
    if (cancelled !== undefined) {
      await cancelled;
      throw abortError;
    }
    res.end();
  } finally {
    res.off('close', onClose);
    res.off('error', abort);
    if (waitsForDrain) {
      res.off('drain', onDrain);
    }
    // Unlock the body like `pipeTo` does, so it can still be cancelled.
    reader.releaseLock();
  }
};

export const sendResponse = async (response: Response, res: NodeResponse) => {
  if (!('stream' in res)) res.statusMessage = response.statusText;
  res.statusCode = response.status;

  const cookies: string[] = [];
  for (const [key, value] of response.headers.entries()) {
    if (key === 'set-cookie') {
      cookies.push(value);
    } else {
      res.setHeader(key, value);
    }
  }

  if (cookies.length > 0) {
    res.setHeader('set-cookie', cookies);
  }

  if (
    /text\/event-stream/i.test(response.headers.get('Content-Type') ?? '') &&
    res instanceof ServerResponse
  ) {
    res.flushHeaders();
  }

  if (response.body !== null) {
    await writeBody(response.body, res);
  } else {
    res.end();
  }
};

/**
 * The function is modified based on
 * https://github.com/honojs/node-server/blob/8cea466fd05e6d2e99c28011fc0e2c2d3f3397c9/src/listener.ts
 *
 * MIT Licensed
 * https://github.com/honojs/node-server/tree/8cea466fd05e6d2e99c28011fc0e2c2d3f3397c9?tab=readme-ov-file#license
 */
const handleResponseError = (e: unknown, res: NodeResponse) => {
  const err = e instanceof Error ? e : new Error('unknown error', { cause: e });
  const code = 'code' in err ? err.code : undefined;
  if (code === 'ABORT_ERR' || code === 'ERR_STREAM_PREMATURE_CLOSE') {
    console.info('The user aborted a request.');
  } else {
    console.error(e);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain');
    }
    res.end(`Error: ${err.message}`);
    res.destroy(err);
  }
};

function getRequestListener(handler: RequestHandler) {
  return async (req: NodeRequest, res: NodeResponse) => {
    try {
      const request = createWebRequest(req, res);

      const response = await handler(request, {
        node: {
          req,
          res,
        },
      });

      /**
       * When response.res exists, it means that the response is hono's context
       * https://github.com/honojs/hono/blob/main/src/compose.ts#L60
       * and the response is not yet finished after the middleware is executed
       *
       * One scenario is the code for mock:
       * ```
       *   'GET /api/addInfo': (req: any, res: any) => {
       *      setTimeout(() => {
       *        res.end('delay 2000ms');
       *      }, 2000);
       *    },
       * ```
       */

      if (
        !('res' in response && Boolean(response.res)) &&
        !isResFinalized(res)
      ) {
        await sendResponse(response, res);
      }
    } catch (error) {
      return handleResponseError(error, res);
    }
  };
}

type NodeServerWrapper = (NodeServer | NodeHttpsServer | Http2SecureServer) & {
  getRequestListener: () => ReturnType<typeof getRequestListener>;
  getRequestHandler: () => RequestHandler;
};

export const createNodeServer = async (
  requestHandler: RequestHandler,
  httpsOptions?: {
    key?: string | Buffer;
    cert?: string | Buffer;
  },
  http2?: boolean,
): Promise<NodeServerWrapper> => {
  const requestListener = getRequestListener(requestHandler);

  let nodeServer: NodeServer | NodeHttpsServer | Http2SecureServer;
  if (httpsOptions !== undefined) {
    if (http2 === true) {
      const { createSecureServer } = await import('node:http2');
      nodeServer = createSecureServer(
        {
          allowHTTP1: true,
          maxSessionMemory: 1024,
          ...httpsOptions,
        },
        requestListener,
      );
    } else {
      const { createServer } = await import('node:https');
      nodeServer = createServer(httpsOptions, requestListener);
    }
  } else {
    const { createServer } = await import('node:http');
    nodeServer = createServer(requestListener);
  }

  return Object.assign(nodeServer, {
    getRequestListener: () => requestListener,
    getRequestHandler: () => requestHandler,
  });
};
