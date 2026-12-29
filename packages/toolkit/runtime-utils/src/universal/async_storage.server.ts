import * as ah from 'node:async_hooks';
import type { Monitors } from '@modern-js/types';
import type { IncomingHttpHeaders } from 'http';

const createStorage = <T>() => {
  const storage =
    typeof ah.AsyncLocalStorage === 'undefined'
      ? undefined
      : new ah.AsyncLocalStorage<T>();

  const run = <O>(context: T, cb: () => O | Promise<O>): Promise<O> => {
    if (storage === undefined) {
      throw new Error(`Unable to use async_hook, please confirm the node version >= 12.17
        `);
    }

    return new Promise<O>((resolve, reject) => {
      storage.run(context, () => {
        try {
          return resolve(cb());
        } catch (error) {
          return reject(error);
        }
      });
    });
  };

  const useContext: () => T = () => {
    if (storage === undefined) {
      throw new Error(`Unable to use async_hook, please confirm the node version >= 12.17
        `);
    }
    const context = storage.getStore();
    if (context === undefined) {
      throw new Error(
        `Can't call useContext out of scope, make sure @modern-js/runtime-utils is a single version in node_modules`,
      );
    }

    return context;
  };

  return {
    run,
    useContext,
  };
};

const storage = createStorage<{
  monitors?: Monitors | undefined;
  headers?: IncomingHttpHeaders;
  request?: Request;
  responseProxy?: {
    headers: Record<string, string>;
    status: number;
  };
  activeDeferreds?: Map<string, unknown>;
  deferredScriptKeys?: Map<string, string[]>;
  serverPayload?: unknown;
}>();

type Storage = typeof storage;

export { type Storage, storage };

export const getAsyncLocalStorage = (): Promise<Storage> =>
  Promise.resolve(storage);
