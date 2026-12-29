import type { NodeRequest, NodeResponse } from '@modern-js/types/server';
import type { Context, Middleware, Next, ServerEnv } from '../../types';
import { isResFinalized, type NodeBindings } from './helper';

export type ServerNodeEnv = {
  Bindings: NodeBindings;
};

export type ServerNodeMiddleware = Middleware<ServerNodeEnv>;
export type ServerNodeContext = Context<ServerNodeEnv>;

type Handler = (req: NodeRequest, res: NodeResponse) => void | Promise<void>;

type EventedNodeResponse = NodeResponse & {
  _modernBodyPiped?: boolean;
  once?: (eventName: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (
    eventName: string,
    listener: (...args: unknown[]) => void,
  ) => void;
};

// when using the node.js http callback as hono middleware,
// it needs to be the last middleware, because it's possible to send res directly in the http callback.
export function httpCallBack2HonoMid(handler: Handler) {
  return async (context: Context<ServerNodeEnv & ServerEnv>, next: Next) => {
    const { req, res: rawRes } = context.env.node;
    const res = rawRes as EventedNodeResponse;
    const onPipe = () => {
      res._modernBodyPiped = true;
    };
    res.once?.('pipe', onPipe);
    // for bff.enableHandleWeb
    req.__honoRequest = context.req;
    req.__templates = context.get('templates') || {};
    req.__serverManifest = context.get('serverManifest') || {};
    req.__rscServerManifest = context.get('rscServerManifest');
    req.__rscClientManifest = context.get('rscClientManifest');
    req.__rscSSRManifest = context.get('rscSSRManifest');

    try {
      await handler(req, res);
    } finally {
      // Avoid memory leaks in node versions 18 and 20
      delete req.__honoRequest;
      delete req.__templates;
      delete req.__serverManifest;
      delete req.__rscServerManifest;
      delete req.__rscClientManifest;
      delete req.__rscSSRManifest;
      res.removeListener?.('pipe', onPipe);
    }

    if (isResFinalized(res)) {
      // Fix: ensure context.res is initialized before setting finalized
      // This prevents c.#res from being undefined in Hono
      void context.res;
      context.finalized = true;
    } else {
      await next();
    }
  };
}

type ConnectMiddleware =
  | ((
      req: NodeRequest,
      res: NodeResponse,
      callback: (...args: unknown[]) => void,
    ) => void)
  | ((req: NodeRequest, res: NodeResponse) => void);

const noop = () => {};

export function connectMid2HonoMid(handler: ConnectMiddleware): Middleware {
  return async (context: Context<ServerNodeEnv>, next: Next) => {
    const { req, res: rawRes } = context.env.node;
    const res = rawRes as EventedNodeResponse;
    if (handler.length < 3) return handler(req, res, noop);
    const continueChain = await new Promise<boolean>((resolve, reject) => {
      // A middleware that answers the request never calls `next`; settle
      // when its response finishes instead of leaving the chain pending.
      const onFinish = () => {
        void context.res;
        context.finalized = true;
        resolve(false);
      };
      res.once?.('finish', onFinish);
      handler(req, res, err => {
        res.removeListener?.('finish', onFinish);
        if (Boolean(err)) reject(err);
        else resolve(true);
      });
    });
    // Compiler completion may call back outside the request's async context.
    // Resume downstream middleware in this handler's original continuation.
    if (continueChain) await next();
  };
}

/**
 * Because we are not sure how use devServer.before and devServer.after, we add a new function to handle the mock middleware
 * And we supose mock handler always process the res directly
 * So we need to set the context.finalized = true and resolve the promise
 */
export const connectMockMid2HonoMid = (
  handler: ConnectMiddleware,
): Middleware => {
  if (handler.length >= 3) return connectMid2HonoMid(handler);
  return async (context: Context<ServerNodeEnv>, _next: Next) => {
    const { req, res: rawRes } = context.env.node;
    const res = rawRes as EventedNodeResponse;
    return new Promise<void>(resolve => {
      res.once?.('finish', () => {
        // Ensure context.res is initialized before marking the response final.
        void context.res;
        context.finalized = true;
        resolve();
      });
      handler(req, res, noop);
    });
  };
};
