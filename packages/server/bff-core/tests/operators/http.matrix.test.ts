import { z } from 'zod';
import {
  Api,
  Data,
  Headers,
  Params,
  Post,
  Query,
  ValidationError,
} from '../../src';

describe('http operator input matrix', () => {
  test('composes validators in route declaration order before the handler', async () => {
    const order: string[] = [];

    const handler = Api(
      Post('/matrix'),
      Headers(
        z.object({
          'x-mode': z
            .string()
            .regex(/^(on|off)$/u)
            .transform(value => {
              order.push('headers');
              return value === 'on';
            }),
        }),
      ),
      Params(
        z.object({
          slug: z.string().transform(value => {
            order.push('params');
            return value.toLowerCase();
          }),
        }),
      ),
      Data(
        z.object({
          title: z.string().transform(value => {
            order.push('body');
            return value.toUpperCase();
          }),
        }),
      ),
      Query(
        z.object({
          search: z.string().transform(value => {
            order.push('query');
            return value.trim();
          }),
        }),
      ),
      async input => {
        order.push('handler');
        return input;
      },
    );

    const expectedHandlerInput = {
      headers: { 'x-mode': true },
      params: { slug: 'modern-js' },
      data: { title: 'BFF' },
      query: { search: 'operators' },
    };

    const request = {
      headers: { 'x-mode': 'on' },
      params: { slug: 'Modern-JS' },
      data: { title: 'bff' },
      query: { search: '  operators  ' },
    } satisfies Parameters<typeof handler>[0];

    const result = await handler(request);
    expect(order).toEqual(['headers', 'params', 'body', 'query', 'handler']);
    expect(result).toEqual(expectedHandlerInput);

    order.length = 0;
    const rejected = handler({ ...request, headers: { 'x-mode': 'invalid' } });
    await expect(rejected).rejects.toThrow(ValidationError);
    await expect(rejected).rejects.toMatchObject({ status: 400 });
    expect(order).toEqual([]);
  });
});
