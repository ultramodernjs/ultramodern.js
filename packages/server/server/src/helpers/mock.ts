import { channel } from 'node:diagnostics_channel';
import path from 'node:path';
import {
  AGGRED_DIR,
  type InternalRequest,
  type Middleware,
} from '@modern-js/server-core';
import { connectMockMid2HonoMid } from '@modern-js/server-core/node';
import type { NextFunction } from '@modern-js/types';
import type { NodeRequest, NodeResponse } from '@modern-js/types/server';
import { compatibleRequire, fs } from '@modern-js/utils';
import { match } from 'path-to-regexp';

/** Types: Mock  */
type MockHandler =
  | {
      data: any;
    }
  | ((
      req: NodeRequest,
      res: NodeResponse,
      next: NextFunction,
    ) => Promise<void> | void);

type MockAPI = {
  method: string;

  path: string;

  handler: MockHandler;
};

type MockHandlers = Record<string, MockHandler>;

type MockConfig = {
  enable: ((req: NodeRequest, res: NodeResponse) => boolean) | boolean;
};

type MockModule = {
  default: MockHandlers;
  config?: MockConfig;
};

let mockAPIs: MockAPI[] = [];

let mockConfig: MockConfig | undefined;

export const resolveMockDirectory = (
  pwd: string,
  mockDir = AGGRED_DIR.mock,
): string => path.resolve(pwd, mockDir);

const parseKey = (key: string): { method: string; path: string } => {
  const _blank = ' ';
  // 'Method /pathname' | '/pathname'
  const splitted = key.split(_blank).filter(Boolean);
  if (splitted.length > 1) {
    const [method, pathname] = splitted;
    return {
      method: (method ?? 'get').toLowerCase(),
      path: pathname ?? '/',
    };
  }

  // default return get method
  return {
    method: 'get',
    path: key,
  };
};

const getMockModule = async (
  pwd: string,
  mockDir?: string,
): Promise<
  | {
      mockHandlers?: MockHandlers;
      config: MockConfig | undefined;
    }
  | undefined
> => {
  const exts = ['.ts', '.js'];
  let mockFilePath = '';
  const mockDirectory = resolveMockDirectory(pwd, mockDir);

  for (const ext of exts) {
    const maybeMatch = path.join(mockDirectory, `index${ext}`);
    if (await fs.pathExists(maybeMatch)) {
      mockFilePath = maybeMatch;
      break;
    }
  }

  if (mockFilePath === '') {
    return undefined;
  }

  // Register before require so the native cache can track external mock imports.
  const mockEntry = channel('modern-js:dev:mock-entry');
  if (mockEntry.hasSubscribers) {
    mockEntry.publish({
      appDir: await fs.realpath(pwd),
      directory: await fs.realpath(mockDirectory),
      entry: await fs.realpath(mockFilePath),
    });
  }
  const { default: mockHandlers, config } = (await compatibleRequire(
    mockFilePath,
    false,
  )) as MockModule;

  const enable = config?.enable as
    | boolean
    | ((req: NodeRequest, res: NodeResponse) => boolean)
    | undefined;

  if (enable === false) {
    return undefined;
  }

  if (!Boolean(mockHandlers)) {
    throw new Error(`Mock file ${mockFilePath} parsed failed!`);
  }

  return {
    mockHandlers,
    config,
  };
};

export const getMatched = (request: InternalRequest, mockApis: MockAPI[]) => {
  const { path: targetPathname, method: targetMethod } = request;

  const matched = mockApis.find(mockApi => {
    const { method, path: pathname } = mockApi;
    if (method.toLowerCase() === targetMethod.toLowerCase()) {
      return match(pathname, {
        decode: decodeURIComponent,
      })(targetPathname);
    }

    return false;
  });

  return matched;
};

export async function initOrUpdateMockMiddlewares(
  pwd: string,
  mockDir?: string,
) {
  const mockModule = await getMockModule(pwd, mockDir);

  mockConfig = mockModule?.config;

  mockAPIs = Object.entries(mockModule?.mockHandlers || {}).map(
    ([key, handler]) => {
      const { method, path } = parseKey(key);

      return {
        method,
        path,
        handler,
      };
    },
  );
}

export async function getMockMiddleware(
  pwd: string,
  mockDir?: string,
): Promise<Middleware> {
  await initOrUpdateMockMiddlewares(pwd, mockDir);

  const mockMiddleware: Middleware = async (c, next) => {
    if (typeof mockConfig?.enable === 'function') {
      const isEnabled = mockConfig.enable(c.env.node.req, c.env.node.res);
      if (!isEnabled) {
        return next();
      }
    }

    const matchedMockAPI = getMatched(c.req, mockAPIs);

    if (matchedMockAPI !== undefined) {
      const { handler } = matchedMockAPI;

      if (typeof handler === 'function') {
        return await connectMockMid2HonoMid(handler)(c, next);
      } else {
        return c.json(handler);
      }
    }

    return next();
  };

  return mockMiddleware;
}
