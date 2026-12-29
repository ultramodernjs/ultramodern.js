import { storage } from '@modern-js/runtime-utils/node';
import nock from 'nock';
import { configure, createRequest } from '../src/node';

describe('configure', () => {
  const url = 'http://127.0.0.1:8080';
  const path = '/api';
  const method = 'GET';
  const response = {
    code: 200,
    data: {
      message: 'hello Modernjs',
    },
  };

  // beforeEach(() => {
  //   nock.disableNetConnect();
  // });

  // afterEach(() => {
  //   nock.cleanAll();
  // });

  test('should support custom request', () => {
    const url = 'http://127.0.0.1:9090';
    const port = 9090;

    return storage.run(
      {
        headers: {
          referer: url,
        },
        monitors: {} as any,
      },
      async () => {
        nock(url).get(path).reply(200, response);

        const customRequest = rs.fn((requestPath: any) => fetch(requestPath));

        configure({ request: customRequest as unknown as typeof fetch });
        const request = createRequest({ path, method, port });
        const res = await request();
        const data = await res.json();

        expect(customRequest).toHaveBeenCalledTimes(1);
        expect(res instanceof Response).toBe(true);
        expect(data).toStrictEqual(response);
      },
    );
  });

  test('query should support array', () => {
    const url = 'http://127.0.0.1:9090';
    const port = 9090;

    return storage.run(
      {
        headers: {
          referer: url,
        },
        monitors: {} as any,
      },
      async () => {
        nock(url)
          .get(path)
          .query({
            users: ['foo', 'bar'],
          })
          .reply(200, response);

        const customRequest = rs.fn((requestPath: any) => fetch(requestPath));

        configure({ request: customRequest as unknown as typeof fetch });
        const request = createRequest({ path, method, port });
        const res = await request({
          query: {
            users: ['foo', 'bar'],
          },
        });
        const data = await res.json();

        expect(res instanceof Response).toBe(true);
        expect(data).toStrictEqual(response);
      },
    );
  });

  test('should support interceptor', () =>
    storage.run(
      {
        monitors: {} as any,
        headers: {},
      },
      async () => {
        nock(url).get(path).reply(200, response);

        const interceptor = rs.fn(
          request => (requestPath: any) => request(requestPath),
        );

        configure({ interceptor: interceptor as any });
        const request = createRequest({ path, method, port: 8080 });
        const res = await request();
        const data = await res.json();

        expect(res instanceof Response).toBe(true);
        expect(data).toStrictEqual(response);
      },
    ));

  test('should has correct priority', () =>
    storage.run(
      {
        monitors: {} as any,
        headers: {},
      },
      async () => {
        nock(url).get(path).reply(200, response);

        const customRequest = rs.fn((requestPath: any) => fetch(requestPath));

        const interceptor = rs.fn(
          request => (requestPath: any) => request(requestPath),
        );

        configure({
          request: customRequest as unknown as typeof fetch,
          interceptor: interceptor as any,
        });
        const request = createRequest({ path, method, port: 8080 });
        const res = await request();
        const data = await res.json();

        expect(interceptor).toHaveBeenCalledTimes(0);
        expect(customRequest).toHaveBeenCalledTimes(1);
        expect(res instanceof Response).toBe(true);
        expect(data).toStrictEqual(response);
      },
    ));

  test('should support custom headers in ssr environment', () => {
    const authKey = 'aaa';

    return storage.run(
      {
        headers: {
          authorization: authKey,
        },
        monitors: {} as any,
      },
      async () => {
        nock(url, {
          reqheaders: {
            authorization: authKey,
          },
        })
          .get(path)
          .reply(200, response);

        configure({ allowedHeaders: ['authorization'] });
        const request = createRequest({ path, method, port: 8080 });
        const data = await request();

        expect(data).toStrictEqual(response);
      },
    );
  });

  test('should support params', () =>
    storage.run(
      {
        monitors: {} as any,
        headers: {},
      },
      async () => {
        nock(url).get(`${path}/modernjs`).reply(200, response);

        const interceptor = rs.fn(
          request => (requestPath: any) => request(requestPath),
        );

        configure({ interceptor: interceptor as any });

        const request = createRequest({
          path: `${path}/:id`,
          method,
          port: 8080,
        });
        const res = await request('modernjs');
        const data = await res.json();
        expect(res instanceof Response).toBe(true);
        expect(data).toStrictEqual(response);
      },
    ));

  test('should support params with schema', () =>
    storage.run(
      {
        monitors: {} as any,
        headers: {},
      },
      async () => {
        nock(url).get(`${path}/modernjs`).reply(200, response);

        const interceptor = rs.fn(
          request => (requestPath: any) => request(requestPath),
        );

        configure({ interceptor: interceptor as any });

        const request = createRequest({
          path: `${path}/:id`,
          method,
          port: 8080,
        });
        const res = await request({
          params: {
            id: 'modernjs',
          },
        });
        const data = await res.json();
        expect(res instanceof Response).toBe(true);
        expect(data).toStrictEqual(response);
      },
    ));
});
