import {
  createSSRRenderLifecycle,
  observeSSRStream,
} from '../../../src/core/server/shared';

/** A router stream that listens to the request signal, as TanStack's does. */
function createSource(signal: AbortSignal, onCancel?: () => void) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('<shell>'));
      if (onCancel === undefined)
        signal.addEventListener('abort', () => controller.error(signal.reason));
    },
    ...(onCancel === undefined ? {} : { cancel: onCancel }),
  });
}

async function disconnect(sourceCancel?: () => void) {
  const request = new AbortController();
  const terminals: unknown[] = [];
  const errors: unknown[] = [];
  const lifecycle = createSSRRenderLifecycle([
    { onTerminal: terminal => void terminals.push(terminal) },
  ]);
  const reader = observeSSRStream(createSource(request.signal, sourceCancel), {
    lifecycle,
    signal: request.signal,
    onError: error => void errors.push(error),
  }).getReader();
  await reader.read();

  request.abort('res closed');
  await expect(reader.read()).rejects.toBe('res closed');
  return { errors, terminals };
}

describe('observeSSRStream when the visitor disconnects', () => {
  it('treats a source that the same signal already stopped as cancelled', async () => {
    const { errors, terminals } = await disconnect();

    expect(errors).toEqual([]);
    expect(terminals).toEqual([{ status: 'cancelled', reason: 'res closed' }]);
  });

  it('still reports a source that fails to clean up', async () => {
    const failure = new Error('cleanup failed');
    const { errors } = await disconnect(() => {
      throw failure;
    });

    expect(errors).toEqual([failure]);
  });
});
