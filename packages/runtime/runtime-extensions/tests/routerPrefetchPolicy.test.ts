import { Effect } from 'effect';
import { createRouterPrefetchPolicy } from '../src/routerPrefetchPolicy';

const settle = () =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 10; turn += 1)
      yield* Effect.promise(() => Promise.resolve());
  });

afterEach(() => {
  rstest.useRealTimers();
});

test('loads code on render and data on intent by default', () =>
  Effect.gen(function* () {
    rstest.useFakeTimers();
    const policy = createRouterPrefetchPolicy();
    const notify = rstest.fn();
    const link = policy.observe({ element: null, notify });
    expect(notify).toHaveBeenLastCalledWith({ code: true, data: false });
    link.onIntent();
    link.onCancel();
    yield* Effect.promise(() => rstest.advanceTimersByTimeAsync(100));
    expect(notify).toHaveBeenLastCalledWith({ code: true, data: false });
    link.onIntent();
    yield* Effect.promise(() => rstest.advanceTimersByTimeAsync(100));
    expect(notify).toHaveBeenLastCalledWith({ code: true, data: true });
    link.dispose();
  }).pipe(Effect.runPromise));

test('leaves the data to the navigation when a tap is shorter than the delay', () =>
  Effect.gen(function* () {
    rstest.useFakeTimers();
    const notify = rstest.fn();
    const link = createRouterPrefetchPolicy().observe({
      element: null,
      notify,
    });
    link.onIntent();
    link.onNavigate();
    yield* Effect.promise(() => rstest.advanceTimersByTimeAsync(100));
    expect(notify).toHaveBeenLastCalledWith({ code: true, data: false });
  }).pipe(Effect.runPromise));

test('keeps explicit render data and cancels delayed intent before dispatch', () =>
  Effect.gen(function* () {
    rstest.useFakeTimers();
    const policy = createRouterPrefetchPolicy();
    const notify = rstest.fn();
    const render = policy.observe({
      element: null,
      prefetch: 'render',
      notify,
    });
    expect(notify).toHaveBeenLastCalledWith({ code: true, data: true });
    render.dispose();
    const intent = policy.observe({
      element: null,
      prefetch: 'none',
      preload: 'intent',
      notify,
    });
    intent.onIntent();
    intent.onCancel();
    yield* Effect.promise(() => rstest.advanceTimersByTimeAsync(100));
    expect(notify).toHaveBeenLastCalledWith({ code: false, data: false });
    intent.onIntent();
    yield* Effect.promise(() => rstest.advanceTimersByTimeAsync(100));
    expect(notify).toHaveBeenLastCalledWith({ code: true, data: false });
    intent.dispose();
  }).pipe(Effect.runPromise));

test('limits concurrent loads, removes cancelled queued keys, and retries rejected loads', () =>
  Effect.gen(function* () {
    const policy = createRouterPrefetchPolicy();
    const context = {};
    const loader = {};
    const started: number[] = [];
    const releases: (() => void)[] = [];
    const schedule = (id: number) =>
      policy.schedule({
        runtimeContext: context,
        chunkLoader: loader,
        publicPath: '/',
        key: String(id),
        run: () => {
          started.push(id);
          return new Promise<void>(resolve => releases.push(resolve));
        },
      });
    const cancellations = Array.from({ length: 6 }, (_, id) => schedule(id));
    yield* settle();
    expect(started).toEqual([0, 1, 2, 3]);
    const cancelFifth = cancellations[4];
    const releaseFirst = releases[0];
    if (cancelFifth === undefined || releaseFirst === undefined) {
      throw new Error('Expected queued and active warmups');
    }
    cancelFifth();
    releaseFirst();
    yield* settle();
    expect(started).toEqual([0, 1, 2, 3, 5]);
    schedule(4);
    const releaseSecond = releases[1];
    if (releaseSecond === undefined) {
      throw new Error('Expected a second active warmup');
    }
    releaseSecond();
    yield* settle();
    expect(started).toEqual([0, 1, 2, 3, 5, 4]);
    for (const release of releases) release();
    yield* settle();
    const fail = rstest.fn(() => Promise.reject(new Error('retry')));
    const options = {
      runtimeContext: context,
      chunkLoader: loader,
      publicPath: '/',
      key: 'failed',
      run: fail,
    };
    policy.schedule(options);
    yield* settle();
    policy.schedule(options);
    yield* settle();
    expect(fail).toHaveBeenCalledTimes(2);
  }).pipe(Effect.runPromise));

test('deduplicates only within matching context, loader, public path and live TTL', () =>
  Effect.gen(function* () {
    let now = 0;
    rstest.spyOn(performance, 'now').mockImplementation(() => now);
    const policy = createRouterPrefetchPolicy();
    const run = rstest.fn(() => Promise.resolve());
    const options = {
      runtimeContext: {},
      chunkLoader: {},
      publicPath: '/',
      key: 'route',
      run,
    };
    policy.schedule(options);
    policy.schedule(options);
    yield* settle();
    expect(run).toHaveBeenCalledTimes(1);
    policy.schedule({ ...options, runtimeContext: {} });
    policy.schedule({ ...options, chunkLoader: {} });
    policy.schedule({ ...options, publicPath: '/other/' });
    yield* settle();
    expect(run).toHaveBeenCalledTimes(4);
    now = 30_001;
    policy.schedule(options);
    yield* settle();
    expect(run).toHaveBeenCalledTimes(5);
  }).pipe(Effect.runPromise));
