import {
  createDrainingHandle,
  createReloadManager,
  type ReloadableHandle,
  ReloadManager,
} from '../src/dev-tools/reloadManager';

rstest.useRealTimers();

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Drain the microtask queue (and one macrotask tick). */
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

/** A handle whose identity we can assert; returns a tagged sentinel response. */
function makeHandle(tag: string): ReloadableHandle {
  return rstest.fn(() => ({ tag }) as unknown as Response) as ReloadableHandle;
}

const fakeRequest = {} as Request;

describe('ReloadManager', () => {
  it('forwards requests to the initial handle before any reload', () => {
    const initial = makeHandle('initial');
    const manager = new ReloadManager({
      initialHandle: initial,
      build: async () => makeHandle('next'),
    });

    const result = manager.handle(fakeRequest, { node: {} });

    expect(initial).toHaveBeenCalledTimes(1);
    expect(initial).toHaveBeenCalledWith(fakeRequest, { node: {} });
    expect(result).toEqual({ tag: 'initial' });
    expect(manager.currentHandle).toBe(initial);
  });

  it('atomically swaps to the freshly built handle on a successful reload', async () => {
    const initial = makeHandle('initial');
    const next = makeHandle('next');
    const onReload = rstest.fn();
    const manager = createReloadManager({
      initialHandle: initial,
      build: () => Promise.resolve(next),
      onReload,
    });

    await manager.reloadNow();

    expect(manager.currentHandle).toBe(next);
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onReload).toHaveBeenCalledWith(next);

    // The stable forwarding handle now dispatches to the new handle.
    const result = manager.handle(fakeRequest);
    expect(next).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ tag: 'next' });
  });

  it('keeps the previous handle and reports the error when build fails', async () => {
    const initial = makeHandle('initial');
    const error = new Error('boom');
    const onError = rstest.fn();
    const onReload = rstest.fn();
    const manager = new ReloadManager({
      initialHandle: initial,
      build: () => Promise.reject(error),
      onError,
      onReload,
    });

    await manager.reloadNow();

    // Failure isolation: previous handle is retained, no swap happened.
    expect(manager.currentHandle).toBe(initial);
    expect(onReload).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);

    // The dev server keeps serving via the old handle.
    const result = manager.handle(fakeRequest);
    expect(initial).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ tag: 'initial' });
  });

  it('keeps the active handle when a candidate builder cleans up and fails', async () => {
    const initialDispose = rstest.fn(() => Promise.resolve());
    const candidateDispose = rstest.fn(() => Promise.resolve());
    const initial = createDrainingHandle(makeHandle('initial'), initialDispose);
    const manager = new ReloadManager({
      initialHandle: initial,
      build: async () => {
        try {
          throw new Error('candidate failed');
        } finally {
          await candidateDispose();
        }
      },
      onError: () => {},
    });

    await manager.reloadNow();

    expect(manager.currentHandle).toBe(initial);
    expect(candidateDispose).toHaveBeenCalledTimes(1);
    expect(initialDispose).not.toHaveBeenCalled();
    await expect(manager.handle(fakeRequest)).resolves.toEqual({
      tag: 'initial',
    });
    manager.close();
    await flush();
  });

  it('swaps first and drains an in-flight request before retiring its runtime', async () => {
    const releaseRequest = Promise.withResolvers<void>();
    const dispose = rstest.fn(() => Promise.resolve());
    const initial = createDrainingHandle(async () => {
      await releaseRequest.promise;
      return new Response('initial');
    }, dispose);
    const next = makeHandle('next');
    const manager = new ReloadManager({
      initialHandle: initial,
      build: () => Promise.resolve(next),
    });

    const response = manager.handle(fakeRequest);
    const reload = manager.reloadNow();
    await flush();

    expect(manager.currentHandle).toBe(next);
    expect(dispose).not.toHaveBeenCalled();
    expect(manager.handle(fakeRequest)).toEqual({ tag: 'next' });

    releaseRequest.resolve();
    await response;
    await reload;
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('recovers: a failed reload followed by a successful one swaps in the new handle', async () => {
    const initial = makeHandle('initial');
    const recovered = makeHandle('recovered');
    let shouldFail = true;
    const manager = new ReloadManager({
      initialHandle: initial,
      build: async () => {
        if (shouldFail) {
          throw new Error('first build fails');
        }
        return recovered;
      },
      onError: () => {
        // swallow
      },
    });

    await manager.reloadNow();
    expect(manager.currentHandle).toBe(initial);

    shouldFail = false;
    await manager.reloadNow();
    expect(manager.currentHandle).toBe(recovered);
  });

  it('serializes overlapping reloads and keeps the last result', async () => {
    const initial = makeHandle('initial');
    const h1 = makeHandle('h1');
    const h2 = makeHandle('h2');
    const d1 = Promise.withResolvers<ReloadableHandle>();
    const d2 = Promise.withResolvers<ReloadableHandle>();
    const deferreds = [d1, d2];
    let buildIndex = 0;
    const build = rstest.fn(() => deferreds[buildIndex++]!.promise);

    const manager = new ReloadManager({
      initialHandle: initial,
      build,
    });

    // First reload starts and is in-flight (build #1 not yet resolved).
    const p1 = manager.reloadNow();
    // Second request arrives while the first is running -> coalesced, no new
    // build started yet (serial execution, no interleaving).
    const p2 = manager.reloadNow();
    expect(build).toHaveBeenCalledTimes(1);
    expect(manager.isReloading).toBe(true);

    // Resolve build #1 -> swap to h1, then the trailing reload starts build #2.
    d1.resolve(h1);
    await flush();
    expect(build).toHaveBeenCalledTimes(2);
    expect(manager.currentHandle).toBe(h1);

    // Resolve build #2 -> final handle is h2 ("last write wins").
    d2.resolve(h2);
    await Promise.all([p1, p2]);
    expect(manager.currentHandle).toBe(h2);
    expect(build).toHaveBeenCalledTimes(2);
    expect(manager.isReloading).toBe(false);
  });

  it('debounces rapid schedule() calls into a single build', async () => {
    const initial = makeHandle('initial');
    const next = makeHandle('next');
    const build = rstest.fn(() => Promise.resolve(next));
    const manager = new ReloadManager({
      initialHandle: initial,
      build,
      debounceMs: 30,
    });

    manager.schedule();
    manager.schedule();
    manager.schedule();
    expect(build).toHaveBeenCalledTimes(0);

    await sleep(80);
    expect(build).toHaveBeenCalledTimes(1);
    expect(manager.currentHandle).toBe(next);
  });

  it('close() cancels a pending debounced reload', async () => {
    const initial = makeHandle('initial');
    const build = rstest.fn(async () => makeHandle('next'));
    const manager = new ReloadManager({
      initialHandle: initial,
      build,
      debounceMs: 30,
    });

    manager.schedule();
    manager.close();

    await sleep(80);
    expect(build).toHaveBeenCalledTimes(0);
    expect(manager.currentHandle).toBe(initial);
  });

  it('close() releases the active runtime exactly once', async () => {
    const dispose = rstest.fn(() => Promise.resolve());
    const initial = createDrainingHandle(makeHandle('initial'), dispose);
    const manager = new ReloadManager({
      initialHandle: initial,
      build: async () => makeHandle('next'),
    });

    manager.close();
    manager.close();
    await flush();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('ignores schedule() and reloadNow() after close()', async () => {
    const build = rstest.fn(async () => makeHandle('next'));
    const manager = new ReloadManager({
      initialHandle: makeHandle('initial'),
      build,
      debounceMs: 10,
    });

    manager.close();
    manager.schedule();
    await manager.reloadNow();

    await sleep(40);
    expect(build).toHaveBeenCalledTimes(0);
  });

  it('does not start a trailing build or swap when closed during an in-flight reload', async () => {
    const initial = makeHandle('initial');
    const h1 = makeHandle('h1');
    const h1Dispose = rstest.fn(() => Promise.resolve());
    h1.dispose = h1Dispose;
    const d1 = Promise.withResolvers<ReloadableHandle>();
    const d2 = Promise.withResolvers<ReloadableHandle>();
    const deferreds = [d1, d2];
    let buildIndex = 0;
    const build = rstest.fn(() => deferreds[buildIndex++]!.promise);
    const onReload = rstest.fn();

    const manager = new ReloadManager({
      initialHandle: initial,
      build,
      onReload,
    });

    // Build #1 is in flight; a second request coalesces into a trailing reload.
    const p1 = manager.reloadNow();
    void manager.reloadNow();
    expect(build).toHaveBeenCalledTimes(1);

    // Close while build #1 is still running, then let it resolve.
    manager.close();
    d1.resolve(h1);
    await p1;

    // The trailing build #2 never starts; the in-flight result is not committed
    // (no swap) and the post-swap onReload callback never runs after close.
    expect(build).toHaveBeenCalledTimes(1);
    expect(manager.currentHandle).toBe(initial);
    expect(onReload).not.toHaveBeenCalled();
    expect(h1Dispose).toHaveBeenCalledTimes(1);
  });

  it('reports disposal failure from a candidate discarded after close', async () => {
    const candidate = makeHandle('candidate');
    const disposeError = new Error('candidate close failed');
    candidate.dispose = () => Promise.reject(disposeError);
    const built = Promise.withResolvers<ReloadableHandle>();
    const onReloadError = rstest.fn();
    const manager = new ReloadManager({
      initialHandle: makeHandle('initial'),
      build: () => built.promise,
      onReloadError,
    });

    const reload = manager.reloadNow();
    manager.close();
    built.resolve(candidate);
    await reload;

    expect(onReloadError).toHaveBeenCalledWith(disposeError);
  });

  it('serves a 503 until setHandle seeds the initial known-good handle', () => {
    const seeded = makeHandle('seeded');
    const manager = new ReloadManager({
      build: async () => makeHandle('built'),
    });

    // Before any handle is seeded, the default handle replies 503.
    const notReady = manager.currentHandle(fakeRequest) as Response;
    expect(notReady.status).toBe(503);

    manager.setHandle(seeded);
    expect(manager.currentHandle).toBe(seeded);
    manager.handle(fakeRequest);
    expect(seeded).toHaveBeenCalledTimes(1);
  });

  it('does not roll back when onReload throws; reports via onReloadError', async () => {
    const initial = makeHandle('initial');
    const next = makeHandle('next');
    const onError = rstest.fn();
    const onReloadError = rstest.fn();
    const callbackError = new Error('previous-runtime cleanup failed');
    const manager = new ReloadManager({
      initialHandle: initial,
      build: () => Promise.resolve(next),
      onReload: () => {
        throw callbackError;
      },
      onError,
      onReloadError,
    });

    await manager.reloadNow();

    // The swap is committed even though the onReload callback threw.
    expect(manager.currentHandle).toBe(next);
    // A successful build is NOT a failed reload, so onError must not fire.
    expect(onError).not.toHaveBeenCalled();
    // The post-swap callback failure is surfaced separately.
    expect(onReloadError).toHaveBeenCalledTimes(1);
    expect(onReloadError).toHaveBeenCalledWith(callbackError);
  });

  it('disposes the previous handle before rejecting a throwing reload reporter', async () => {
    const previousDispose = rstest.fn(() => Promise.resolve());
    const initial = createDrainingHandle(
      makeHandle('initial'),
      previousDispose,
    );
    const next = makeHandle('next');
    const callbackError = new Error('notification failed');
    const reporterError = new Error('reporter failed');
    const onError = rstest.fn();
    const onReloadError = rstest.fn(() => {
      throw reporterError;
    });
    const manager = new ReloadManager({
      initialHandle: initial,
      build: () => Promise.resolve(next),
      onReload: () => {
        throw callbackError;
      },
      onReloadError,
      onError,
    });

    await expect(manager.reloadNow()).rejects.toBe(reporterError);
    expect(previousDispose).toHaveBeenCalledTimes(1);
    expect(manager.currentHandle).toBe(next);
    expect(onReloadError).toHaveBeenCalledWith(callbackError);
    expect(onError).not.toHaveBeenCalled();
    expect(manager.isReloading).toBe(false);
  });

  it('retains the serving handle when the build-error reporter throws', async () => {
    const initial = makeHandle('initial');
    const dispose = rstest.fn();
    initial.dispose = dispose;
    const buildError = new Error('build failed');
    const reporterError = new Error('build reporter failed');
    const onReloadError = rstest.fn();
    const manager = new ReloadManager({
      initialHandle: initial,
      build: () => Promise.reject(buildError),
      onError: () => {
        throw reporterError;
      },
      onReloadError,
    });
    await expect(manager.reloadNow()).rejects.toBe(reporterError);
    expect(manager.currentHandle).toBe(initial);
    expect(dispose).not.toHaveBeenCalled();
    expect(onReloadError).not.toHaveBeenCalled();
    expect(manager.handle(fakeRequest)).toEqual({ tag: 'initial' });
  });

  it('retires a draining handle immediately and shares one disposal promise', async () => {
    const release = Promise.withResolvers<void>();
    const dispose = rstest.fn(async () => release.promise);
    const handle = createDrainingHandle(makeHandle('initial'), dispose);
    const first = handle.dispose();
    expect(handle.dispose()).toBe(first);
    await expect(handle(fakeRequest)).rejects.toThrow('retired server runtime');
    await Promise.resolve();
    expect(dispose).toHaveBeenCalledTimes(1);
    release.resolve();
    await first;
    expect(handle.dispose()).toBe(first);
  });

  it('holds new requests until every held task settles, in order', async () => {
    const initial = makeHandle('initial');
    const manager = new ReloadManager({
      initialHandle: initial,
      build: async () => makeHandle('next'),
    });
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const firstHold = manager.hold(() => first.promise);
    const secondTask = rstest.fn(() => second.promise);
    const secondHold = manager.hold(secondTask);

    const response = manager.handle(fakeRequest);
    first.resolve();
    await firstHold;
    await flush();
    expect(secondTask).toHaveBeenCalledTimes(1);
    expect(initial).not.toHaveBeenCalled();

    second.resolve();
    await secondHold;
    await expect(response).resolves.toEqual({ tag: 'initial' });
    expect(manager.handle(fakeRequest)).toEqual({ tag: 'initial' });
  });

  it('releases held requests when a held task rejects', async () => {
    const initial = makeHandle('initial');
    const manager = new ReloadManager({
      initialHandle: initial,
      build: async () => makeHandle('next'),
    });
    const error = new Error('reset failed');
    const hold = manager.hold(async () => Promise.reject(error));
    const response = manager.handle(fakeRequest);

    await expect(hold).rejects.toBe(error);
    await expect(response).resolves.toEqual({ tag: 'initial' });
  });

  it('does not swap the runtime while a held task is running', async () => {
    const initial = makeHandle('initial');
    const next = makeHandle('next');
    const manager = new ReloadManager({
      initialHandle: initial,
      build: () => Promise.resolve(next),
    });
    const task = Promise.withResolvers<void>();
    const hold = manager.hold(() => task.promise);

    const reload = manager.reloadNow();
    await flush();
    expect(manager.currentHandle).toBe(initial);

    task.resolve();
    await hold;
    await reload;
    expect(manager.currentHandle).toBe(next);
  });
  it('dispatches held requests before close disposes the runtime', async () => {
    const dispose = rstest.fn(() => Promise.resolve());
    const initial = createDrainingHandle(makeHandle('initial'), dispose);
    const manager = new ReloadManager({
      initialHandle: initial,
      build: async () => makeHandle('next'),
    });
    const task = Promise.withResolvers<void>();
    const hold = manager.hold(() => task.promise);
    const response = manager.handle(fakeRequest);

    manager.close();
    await flush();
    expect(dispose).not.toHaveBeenCalled();

    task.resolve();
    await hold;
    await expect(response).resolves.toEqual({ tag: 'initial' });
    await flush();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
