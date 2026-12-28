import { z } from 'zod';
import {
  Api,
  Data,
  Get,
  Headers,
  HttpCode,
  HttpMetadata,
  Params,
  Query,
  Redirect,
  ResponseMetaType,
  SetHeaders,
  Upload,
  ValidationError,
} from '../../src';

type Assert<T1, T2> = T1 extends T2 ? (T2 extends T1 ? true : false) : false;

type Expect<T extends true> = T;

describe('test api function', () => {
  test.each([
    ['data', Data],
    ['query', Query],
    ['params', Params],
    ['headers', Headers],
  ] as const)(
    'should validate and transform %s input',
    async (key, operator) => {
      const schema = z.object({
        value: z.string().transform(value => Number(value)),
      });
      const handler = Api(operator(schema), inputs => inputs);

      expect(await handler({ [key]: { value: '42' } } as any)).toEqual({
        [key]: { value: 42 },
      });
      await expect(handler({ [key]: { value: 42 } } as any)).rejects.toThrow(
        ValidationError,
      );
    },
  );

  test('should validate and transform upload input', async () => {
    const schema = z.object({
      value: z.string().transform(value => Number(value)),
    });
    const operator = Upload('/upload', schema);
    const helper = { inputs: { formData: { value: '42' } } };
    const next = rs.fn();

    await operator.validate!(helper as any, next);

    expect(helper.inputs).toEqual({
      formData: { value: 42 },
    });
    expect(next).toHaveBeenCalledTimes(1);
    await expect(
      operator.validate!({ inputs: { formData: { value: 42 } } }, next),
    ).rejects.toThrow(ValidationError);
  });

  test('should works correctly', async () => {
    const DataSchema = z.object({
      stars: z.number(),
      email: z.string().email(),
      stringToNumber: z
        .string()
        .transform(val => z.number().min(10).parse(Number(val))),
    });
    const QuerySchema = z.object({
      name: z.string().min(3).max(10),
    });
    const handler = Api(
      Get('/api'),
      Query(QuerySchema),
      Data(DataSchema),
      ({ query, data }) => ({
        query,
        data,
      }),
    );

    expect(typeof handler).toBe('function');

    const expectedQuery = {
      name: 'Modernjs',
    };
    const inputData = {
      stars: 100000,
      email: 'modernjs@github.com',
      stringToNumber: '100',
    };
    const outputsExpectedData = {
      stars: 100000,
      email: 'modernjs@github.com',
      stringToNumber: 100,
    };

    const pending = handler({ query: expectedQuery, data: inputData });
    true satisfies Expect<
      Assert<
        typeof pending,
        Promise<{
          query: typeof expectedQuery;
          data: typeof outputsExpectedData;
        }>
      >
    >;
    expect(pending).toBeInstanceOf(Promise);
    const res = await pending;

    const { query, data } = res;

    true satisfies Expect<Assert<typeof data, typeof outputsExpectedData>>;

    expect(query).toEqual(expectedQuery);
    expect(data).toEqual(outputsExpectedData);
  });

  test('keeps concurrent requests isolated when reusing one operator stack', () => {
    const handler = Api(Data(z.string().transform(Number)), ({ data }) => data);
    return expect(
      Promise.all([
        handler({ data: '11' }),
        handler({ data: '22' }),
        handler({ data: '33' }),
      ]),
    ).resolves.toEqual([11, 22, 33]);
  });

  test('runs a synchronous no-input handler through the same promise contract', () => {
    const handler = Api(Get('/status'), () => 'ok');
    const pending = handler();
    true satisfies Expect<Assert<typeof pending, Promise<string>>>;
    return expect(pending).resolves.toBe('ok');
  });

  test('should throw expected error', async () => {
    const DataSchema = z.object({
      stars: z.number(),
      email: z.string().email(),
    });

    const handler = Api(Data(DataSchema), ({ data }) => ({
      data,
    }));

    await expect(
      handler({
        data: {
          stars: 14,
          email: 'Modernjs',
        },
      }),
    ).rejects.toThrow(ValidationError);
  });

  test('should support transform', async () => {
    const DataSchema = z.object({
      stars: z.string().transform(val =>
        z
          .object({
            test: z.number(),
          })
          .parse(JSON.parse(val)),
      ),
    });

    const handler = Api(Data(DataSchema), ({ data }) => ({
      data,
    }));

    const result = await handler({
      data: {
        stars: JSON.stringify({ test: 1 }),
      },
    });

    true satisfies Expect<
      Assert<z.input<typeof DataSchema>, { stars: string }>
    >;
    true satisfies Expect<
      Assert<z.output<typeof DataSchema>, { stars: { test: number } }>
    >;

    expect(result).toEqual({ data: { stars: { test: 1 } } });

    await expect(
      handler({
        data: {
          stars: 14 as any,
        },
      }),
    ).rejects.toThrow(ValidationError);
  });

  test('should support lazy', async () => {
    // 支持lazy

    interface CircularDataSchemaData {
      name: string;
      children?: CircularDataSchemaData[] | undefined;
    }

    const CircularDataSchema: z.ZodType<CircularDataSchemaData> = z.object({
      name: z.string(),
      children: z.array(z.lazy(() => CircularDataSchema)).optional(),
    });

    const getResponse = Api(
      Get('/api'),
      Data(CircularDataSchema),
      ({ data }) => ({
        data,
      }),
    );

    const reqData = {
      data: {
        name: '123',
        children: [
          {
            name: '456',
          },
        ],
      },
    };

    const response = await getResponse(reqData);
    expect(response.data).toEqual(reqData.data);

    true satisfies Expect<Assert<typeof response.data, CircularDataSchemaData>>;
  });

  test('should support records', async () => {
    const DataSchema = z.record(z.string(), z.number());

    const handler = Api(Data(DataSchema), ({ data }) => ({
      data,
    }));

    const result = await handler({
      data: {
        stars: 2,
      },
    });

    true satisfies Expect<
      Assert<z.infer<typeof DataSchema>, Record<string, number>>
    >;

    expect(result).toEqual({ data: { stars: 2 } });

    await expect(
      handler({
        data: {
          stars: '123' as any,
        },
      }),
    ).rejects.toThrow(ValidationError);
  });

  test('should expose validated upload formData to handler', async () => {
    const UploadSchema = z.object({
      size: z.string().transform(value => Number(value)),
    });

    const handler = Api(
      Upload('/api/upload', UploadSchema),
      ({ formData }) => ({ formData }),
    );

    const result = await handler({
      formData: { size: '42' },
    } as any);

    true satisfies Expect<Assert<typeof result.formData, { size: number }>>;

    expect(result).toEqual({ formData: { size: 42 } });
  });

  test('should set response metadata correctly', async () => {
    const expectedStatusCode = 204;
    const expectedUrl = 'https://github.com/web-infra-dev/modern.js';
    const expectedHeaders = {
      'x-header': 'x-header',
    };
    const handler = Api(
      HttpCode(expectedStatusCode),
      SetHeaders(expectedHeaders),
      Redirect(expectedUrl),
      () => 'Hello Modern.js',
    );

    const responseMeta = Reflect.getMetadata(HttpMetadata.Response, handler);
    expect(responseMeta).toHaveLength(3);

    const responseMetaTypes = responseMeta.map(
      (meta: { type: ResponseMetaType; value: unknown }) => meta.type,
    );

    expect(responseMetaTypes).toEqual([
      ResponseMetaType.StatusCode,
      ResponseMetaType.Headers,
      ResponseMetaType.Redirect,
    ]);
  });
});
