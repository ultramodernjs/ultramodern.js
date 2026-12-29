// @effect-diagnostics asyncFunction:off strictBooleanExpressions:off
import type { APIHandlerInfo } from '@modern-js/bff-core';
import {
  HttpMetadata,
  isWithMetaHandler,
  type ResponseMeta,
  ResponseMetaType,
  ValidationError,
} from '@modern-js/bff-core';
import type { Context } from '@modern-js/server-core';
import { parse } from 'qs';
import { TypeIs } from 'type-is';

type Handler = APIHandlerInfo['handler'];

const contentTypes = new TypeIs([
  'application/json',
  'multipart/form-data',
  'application/x-www-form-urlencoded',
]);

const createHonoRoutes = (handlerInfos: APIHandlerInfo[] = []) =>
  handlerInfos.map(({ routePath, handler, httpMethod }) => {
    const routeMiddlewares = Reflect.getMetadata('middleware', handler) || [];
    const honoHandler = createHonoHandler(handler, routePath);

    return {
      method: httpMethod.toLowerCase() as any,
      path: routePath,
      handler:
        routeMiddlewares.length > 0
          ? [...routeMiddlewares, honoHandler]
          : honoHandler,
    };
  });

const handleResponseMeta = (c: Context, handler: Handler) => {
  const responseMeta: ResponseMeta[] = Reflect.getMetadata(
    HttpMetadata.Response,
    handler,
  );
  if (Array.isArray(responseMeta)) {
    for (const meta of responseMeta) {
      switch (meta.type) {
        case ResponseMetaType.Headers:
          for (const [key, value] of Object.entries(meta.value as object)) {
            c.header(key, value as string);
          }
          break;
        case ResponseMetaType.Redirect:
          return c.redirect(meta.value as string);
        case ResponseMetaType.StatusCode:
          c.status(meta.value as any);
          break;
        default:
          break;
      }
    }
  }
  return null;
};

const getParamNames = (routePath: string) => {
  const paramNames = routePath.match(/:\w+/g)?.map(s => s.slice(1)) || [];
  return Object.keys(Object.fromEntries(paramNames.map(name => [name, true])));
};

const createHonoHandler = (handler: Handler, routePath: string) => {
  const paramNames = getParamNames(routePath);
  return async (c: Context) => {
    const input = await getHonoInput(c);

    if (isWithMetaHandler(handler)) {
      try {
        const response = handleResponseMeta(c, handler);
        if (response) {
          return response;
        }
        if (c.finalized) return;

        const result = await handler(input);
        if (result instanceof Response) {
          return result;
        }
        return result && typeof result === 'object'
          ? c.json(result)
          : c.body(result);
      } catch (error) {
        if (ValidationError.is(error)) {
          c.status(error.status as Parameters<typeof c.status>[0]);

          return c.json({
            message: error.message,
          });
        }
        throw error;
      }
    } else {
      const args: any[] = paramNames.map(name => input['params'][name]);
      args.push(input);

      const body = await handler(...args);
      if (c.finalized) {
        return await Promise.resolve();
      }

      if (typeof body !== 'undefined') {
        if (body instanceof Response) {
          return body;
        }
        return c.json(body);
      }
    }
  };
};

const getHonoInput = async (c: Context) => {
  const draft: Record<string, any> = {
    params: c.req.param(),
    query: parse(
      Object.fromEntries(
        Object.entries(c.req.query()).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
    ),
    headers: c.req.header(),
    cookies: c.req.header('cookie'),
  };

  try {
    const contentType = contentTypes.is(c.req.header('content-type') || '');

    const { method } = c.req;

    if (contentType === 'multipart/form-data') {
      draft['formData'] = await c.req.parseBody();
    } else if (contentType === 'application/x-www-form-urlencoded') {
      draft['formUrlencoded'] = await c.req.parseBody();
    } else if (method === 'GET' || method === 'HEAD') {
      draft['body'] = null;
    } else if (contentType === 'application/json') {
      draft['data'] = await c.req.json();
    } else {
      draft['body'] = await c.req.json();
    }
  } catch {
    draft['body'] = null;
  }
  return draft;
};

export default createHonoRoutes;
