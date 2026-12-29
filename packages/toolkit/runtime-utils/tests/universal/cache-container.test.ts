import assert from 'node:assert/strict';
import Redis from 'ioredis-mock';
import {
  CacheTime,
  type Container,
  cache,
  clearStore,
  configureCache,
  revalidateTag,
  withRequestCache,
} from '../../src/universal/cache';

class MockRequest {
  url: string;
  method: string;
  constructor(url = 'http://example.com', method = 'GET') {
    this.url = url;
    this.method = method;
  }
}

class RedisContainer implements Container {
  private redis: InstanceType<typeof Redis>;

  private operations: string[] = [];

  constructor() {
    this.redis = new Redis();
  }

  async get(key: string): Promise<string | null> {
    this.operations.push(`get:${key}`);
    const value = await this.redis.get(key);
    return value !== null && value !== '' ? JSON.parse(value) : null;
  }

  async set(
    key: string,
    value: string,
    options?: { ttl?: number },
  ): Promise<void> {
    this.operations.push(
      `set:${key}${Boolean(options?.ttl) ? `:ttl=${options?.ttl}` : ''}`,
    );
    if (options?.ttl !== undefined && options.ttl > 0) {
      await this.redis.set(key, JSON.stringify(value), 'EX', options.ttl);
    } else {
      await this.redis.set(key, JSON.stringify(value));
    }
  }

  async has(key: string): Promise<boolean> {
    this.operations.push(`has:${key}`);
    return (await this.redis.exists(key)) === 1;
  }

  async delete(key: string): Promise<boolean> {
    this.operations.push(`delete:${key}`);
    return (await this.redis.del(key)) > 0;
  }

  async clear(): Promise<void> {
    this.operations.push('clear');
    await this.redis.flushall();
  }

  getOperations(): string[] {
    return [...this.operations];
  }

  clearOperations(): void {
    this.operations = [];
  }

  async getStoredKeys(): Promise<string[]> {
    return this.redis.keys('*');
  }

  static async clearAllMocks() {
    await new Redis().flushall();
  }
}

describe('Custom Container Integration', () => {
  beforeEach(async () => {
    rs.useFakeTimers();
    await RedisContainer.clearAllMocks();
    configureCache({ container: undefined });
    await clearStore();
  });

  afterEach(() => {
    rs.useRealTimers();
    configureCache({ container: undefined });
  });

  describe('Basic Container Operations', () => {
    it('should cache function results with custom container', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn = rs.fn().mockResolvedValue('test data');
      const cachedFn = cache(mockFn, { tag: 'test' });

      const result1 = await cachedFn('param1');
      const result2 = await cachedFn('param1');
      const result3 = await cachedFn('param2');

      expect(result1).toBe('test data');
      expect(result2).toBe('test data');
      expect(result3).toBe('test data');
      expect(mockFn).toHaveBeenCalledTimes(2);

      const operations = redisContainer.getOperations();
      expect(operations.some(op => op.startsWith('get:modernjs_cache:'))).toBe(
        true,
      );
      expect(operations.some(op => op.startsWith('set:modernjs_cache:'))).toBe(
        true,
      );
    });

    it('omits ttl for entries with no positive lifetime', () => {
      const container = new RedisContainer();
      const set = rs.spyOn(container, 'set');
      configureCache({ container });
      const read = cache(() => Promise.resolve('value'), { maxAge: 0 });
      return read().then(value => {
        expect(value).toBe('value');
        expect(set).toHaveBeenCalledTimes(1);
        expect(set.mock.calls[0]?.[2]).not.toHaveProperty('ttl');
      });
    });

    it('should handle TTL and expiration correctly', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn = rs.fn().mockResolvedValue('test data');
      const cachedFn = cache(mockFn, {
        maxAge: CacheTime.SECOND,
        revalidate: CacheTime.SECOND,
      });

      await cachedFn('param1');
      expect(mockFn).toHaveBeenCalledTimes(1);

      const operations = redisContainer.getOperations();
      const setOperation = operations.find(op =>
        op.startsWith('set:modernjs_cache:'),
      );
      expect(setOperation).toContain('ttl=2');

      rs.advanceTimersByTime(CacheTime.SECOND / 2);
      await cachedFn('param1');
      expect(mockFn).toHaveBeenCalledTimes(1);

      rs.advanceTimersByTime(CacheTime.SECOND / 2 + 1);
      await cachedFn('param1');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it('should handle container switching', async () => {
      const mockFn = rs.fn().mockResolvedValue('test data');
      const cachedFn = cache(mockFn, { tag: 'test' });

      await cachedFn('param1');
      expect(mockFn).toHaveBeenCalledTimes(1);

      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      await cachedFn('param1');
      expect(mockFn).toHaveBeenCalledTimes(2);

      const operations = redisContainer.getOperations();
      expect(operations.some(op => op.startsWith('get:modernjs_cache:'))).toBe(
        true,
      );
    });
  });

  describe('Tag Management', () => {
    it('should handle tags and revalidation correctly', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn1 = rs.fn((_param: string) => Promise.resolve('data1'));

      const mockFn2 = rs.fn((_param: string) => Promise.resolve('data2'));

      const cachedFn1 = cache(mockFn1, {
        tag: ['shared', 'fn1'],
        customKey: ({ generatedKey }) => `fn1:${generatedKey}`,
      });
      const cachedFn2 = cache(mockFn2, {
        tag: ['shared', 'fn2'],
        customKey: ({ generatedKey }) => `fn2:${generatedKey}`,
      });

      await cachedFn1('param');
      await cachedFn2('param');
      expect(mockFn1).toHaveBeenCalledTimes(1);
      expect(mockFn2).toHaveBeenCalledTimes(1);

      await cachedFn1('param');
      await cachedFn2('param');
      expect(mockFn1).toHaveBeenCalledTimes(1);
      expect(mockFn2).toHaveBeenCalledTimes(1);

      await revalidateTag('shared');
      await cachedFn1('param');
      await cachedFn2('param');
      expect(mockFn1).toHaveBeenCalledTimes(2);
      expect(mockFn2).toHaveBeenCalledTimes(2);

      await revalidateTag('fn1');
      await cachedFn1('param');
      await cachedFn2('param');
      expect(mockFn1).toHaveBeenCalledTimes(3);
      expect(mockFn2).toHaveBeenCalledTimes(2);

      // One write per new tag and per revalidation, none per cached entry.
      const tagWrites = redisContainer
        .getOperations()
        .filter(op => op.startsWith('set:tag:'));
      expect(tagWrites).toHaveLength(5);
    });

    const createAsyncContainer = () => {
      const values = new Map<string, any>();
      const later = <T>(run: () => T) =>
        new Promise<T>(resolve => setTimeout(() => resolve(run()), 1));
      return {
        get: (key: string) => later(() => values.get(key)),
        set: (key: string, value: any) => later(() => values.set(key, value)),
        has: (key: string) => later(() => values.has(key)),
        delete: (key: string) => later(() => values.delete(key)),
        clear: async () => values.clear(),
      };
    };

    it('should revalidate entries that were written concurrently', async () => {
      rs.useRealTimers();
      configureCache({ container: createAsyncContainer() });
      let version = 1;
      const cachedFn = cache(async (id: number) => `${id}-v${version}`, {
        tag: 'products',
      });
      const ids = Array.from({ length: 50 }, (_, id) => id);
      await Promise.all(ids.map(id => cachedFn(id)));

      version = 2;
      await revalidateTag('products');

      expect(await Promise.all(ids.map(id => cachedFn(id)))).toEqual(
        ids.map(id => `${id}-v2`),
      );
    });

    it('should not keep a result that was requested before the revalidation', async () => {
      rs.useRealTimers();
      configureCache({ container: createAsyncContainer() });
      let version = 1;
      const started = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      const cachedFn = cache(
        async () => {
          const data = `v${version}`;
          started.resolve();
          await released.promise;
          return data;
        },
        { tag: 'products' },
      );

      const slow = cachedFn();
      await started.promise;
      version = 2;
      await revalidateTag('products');
      released.resolve();

      expect(await slow).toBe('v1');
      expect(await cachedFn()).toBe('v2');
    });

    it('should not bring back old entries when a tag value is evicted', async () => {
      const container = new RedisContainer();
      configureCache({ container });
      let version = 1;
      const cachedFn = cache(async () => `v${version}`, { tag: 'products' });
      expect(await cachedFn()).toBe('v1');

      version = 2;
      await revalidateTag('products');
      await container.delete('tag:products');

      expect(await cachedFn()).toBe('v2');
      version = 3;
      expect(await cachedFn()).toBe('v2');
    });

    it('should let entries of a new tag share its value', async () => {
      rs.useRealTimers();
      configureCache({ container: createAsyncContainer() });
      const mockFn = rs.fn(async (id: number) => id);
      const cachedFn = cache(mockFn, { tag: ['products', 'all'] });
      const ids = Array.from({ length: 50 }, (_, id) => id);

      await Promise.all(ids.map(id => cachedFn(id)));
      await Promise.all(ids.map(id => cachedFn(id)));

      expect(mockFn).toHaveBeenCalledTimes(50);
    });

    it('should give every waiting caller its own copy', async () => {
      configureCache({ container: new RedisContainer() });
      const mockFn = rs.fn(async () => ({ items: ['shared'] }));
      const cachedFn = cache(mockFn, { maxAge: CacheTime.MINUTE });

      const [first, ...waiting] = await Promise.all(
        Array.from({ length: 5 }, () => cachedFn()),
      );
      assert(first !== undefined);
      first.items.push('private');

      expect(mockFn).toHaveBeenCalledTimes(1);
      expect(waiting).toEqual(Array(4).fill({ items: ['shared'] }));
      assert(waiting[0] !== undefined);
      waiting[0].items.push('private');
      expect(waiting[1]).toEqual({ items: ['shared'] });
    });

    it('should honour the tags of the function that wrote a shared key', async () => {
      configureCache({ container: new RedisContainer() });
      const customKey = () => 'shared-key';
      const write = rs.fn<() => Promise<string>>().mockResolvedValue('written');
      const read = rs.fn<() => Promise<string>>().mockResolvedValue('read');
      const writer = cache(write, { tag: 'writer', customKey });
      const reader = cache(read, { tag: 'reader', customKey });

      await writer();
      expect(await reader()).toBe('written');
      expect(read).not.toHaveBeenCalled();

      await revalidateTag('writer');
      expect(await reader()).toBe('read');
      expect(write).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
    });
  });

  describe('Cache Lifecycle', () => {
    it('should handle stale-while-revalidate correctly', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn = rs
        .fn()
        .mockResolvedValueOnce('initial data')
        .mockResolvedValueOnce('updated data');

      const cachedFn = cache(mockFn, {
        maxAge: CacheTime.SECOND,
        revalidate: CacheTime.SECOND,
      });

      const result1 = await cachedFn('param');
      expect(result1).toBe('initial data');
      expect(mockFn).toHaveBeenCalledTimes(1);

      rs.advanceTimersByTime(CacheTime.SECOND + 500);

      const result2 = await cachedFn('param');
      expect(result2).toBe('initial data');
      expect(mockFn).toHaveBeenCalledTimes(2);

      await rs.runOnlyPendingTimersAsync();
      await Promise.resolve();
      const result3 = await cachedFn('param');
      expect(result3).toBe('updated data');
      expect(mockFn).toHaveBeenCalledTimes(2);
    });

    it('should prevent duplicate revalidation requests', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const { promise: revalidationPromise, resolve: resolveRevalidation } =
        Promise.withResolvers<string>();

      const mockFn = rs
        .fn()
        .mockResolvedValueOnce('initial data')
        .mockImplementationOnce(() => revalidationPromise);

      const cachedFn = cache(mockFn, {
        maxAge: CacheTime.SECOND,
        revalidate: CacheTime.SECOND * 2,
      });

      await cachedFn('param');
      rs.advanceTimersByTime(CacheTime.SECOND + 500);

      const results = await Promise.all([
        cachedFn('param'),
        cachedFn('param'),
        cachedFn('param'),
      ]);

      expect(results).toEqual(['initial data', 'initial data', 'initial data']);
      expect(mockFn).toHaveBeenCalledTimes(2);

      resolveRevalidation('updated data');
      await rs.runOnlyPendingTimersAsync();
      await Promise.resolve();
    });
  });

  describe('Advanced Features', () => {
    it('should support customKey functionality', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn1 = rs.fn().mockResolvedValue('data1');
      const mockFn2 = rs.fn().mockResolvedValue('data2');

      const cachedFn1 = cache(mockFn1, {
        customKey: () => 'shared-key',
      });

      const cachedFn2 = cache(mockFn2, {
        customKey: () => 'shared-key',
      });

      const result1 = await cachedFn1('param');
      expect(result1).toBe('data1');
      expect(mockFn1).toHaveBeenCalledTimes(1);

      const result2 = await cachedFn2('param');
      expect(result2).toBe('data1');
      expect(mockFn2).toHaveBeenCalledTimes(0);
    });

    it('should support getKey functionality', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn = rs
        .fn()
        .mockImplementation((id, data) =>
          Promise.resolve(`data for ${id}: ${JSON.stringify(data)}`),
        );

      const cachedFn = cache(mockFn, {
        getKey: (...args) => `user-${args[0]}`,
      });

      const result1 = await cachedFn(1, { name: 'user1', role: 'admin' });
      const result2 = await cachedFn(1, { name: 'user1', role: 'editor' });

      expect(result1).toBe('data for 1: {"name":"user1","role":"admin"}');
      expect(result2).toBe('data for 1: {"name":"user1","role":"admin"}');
      expect(mockFn).toHaveBeenCalledTimes(1);
    });

    it('should trigger onCache callbacks correctly', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn = rs.fn().mockResolvedValue('test data');
      const onCacheMock = rs.fn();

      const cachedFn = cache(mockFn, {
        onCache: onCacheMock,
      });

      await cachedFn('param1');
      expect(onCacheMock).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'miss' }),
      );

      onCacheMock.mockClear();
      await cachedFn('param1');
      expect(onCacheMock).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'hit' }),
      );
    });
  });

  describe('Server-side Integration', () => {
    it('should work correctly in server environment', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn = rs.fn().mockResolvedValue('test data');

      const cachedFnWithOptions = cache(mockFn, { maxAge: CacheTime.SECOND });

      const cachedFnWithoutOptions = cache(mockFn);

      const handler = withRequestCache(async (_req: Request) => {
        const result1 = await cachedFnWithOptions('param1');
        const result2 = await cachedFnWithoutOptions('param1');
        const result3 = await cachedFnWithoutOptions('param1');
        return { result1, result2, result3 };
      });

      const { result1, result2, result3 } = await handler(
        new MockRequest() as unknown as Request,
      );

      expect(result1).toBe('test data');
      expect(result2).toBe('test data');
      expect(result3).toBe('test data');
      expect(mockFn).toHaveBeenCalledTimes(2);

      const operations = redisContainer.getOperations();
      expect(operations.some(op => op.startsWith('get:modernjs_cache:'))).toBe(
        true,
      );
    });
  });

  describe('Resource Management', () => {
    it('should clean up resources correctly', async () => {
      const redisContainer = new RedisContainer();
      configureCache({ container: redisContainer });

      const mockFn = rs.fn().mockResolvedValue('test data');
      const cachedFn = cache(mockFn, { tag: 'cleanup' });

      await cachedFn('param1');
      await cachedFn('param2');

      const keysBeforeClear = await redisContainer.getStoredKeys();
      expect(keysBeforeClear.length).toBeGreaterThan(0);

      await clearStore();

      const keysAfterClear = await redisContainer.getStoredKeys();
      expect(keysAfterClear).toHaveLength(0);
    });
  });
});
