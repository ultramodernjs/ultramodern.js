/** @jsxImportSource @solidjs/web */
import { renderToStream } from '@solidjs/web';
import { createMemo, Loading, onCleanup } from 'solid-js';
export async function probeStreaming() {
  let rootCleanup = 0;
  const { promise: source, resolve } = Promise.withResolvers<string>();
  const { promise: first, resolve: firstFlush } = Promise.withResolvers<void>();
  const { promise: complete, resolve: finish } = Promise.withResolvers<void>();
  const writes: string[] = [];
  function Message() {
    const value = createMemo(() => source);
    return <p id="resolved">{value()}</p>;
  }
  function View() {
    onCleanup(() => rootCleanup++);
    return (
      <main>
        <h1>Early shell</h1>
        <Loading fallback={<p id="pending">Pending data</p>}>
          <Message />
        </Loading>
      </main>
    );
  }
  const stream = renderToStream(View, { renderId: 'stream' });
  stream.pipe({
    write(x) {
      writes.push(x);
      firstFlush();
    },
    end() {
      finish();
    },
  });
  await first;
  const early = writes.join('');
  resolve('Resolved later');
  await complete;
  if (!early.includes('Pending data') || early.includes('Resolved later'))
    throw new Error('Stream did not flush early shell');
  if (!writes.join('').includes('Resolved later') || rootCleanup !== 1)
    throw new Error('Stream did not finish and cleanup exactly once');
  let abortedCleanup = 0;
  const { promise: late, resolve: lateResolve } =
    Promise.withResolvers<string>();
  const controller = new AbortController();
  const abandonedWrites: string[] = [];
  const { promise: abandonedFirst, resolve: abandonFlush } =
    Promise.withResolvers<void>();
  function Abandoned() {
    onCleanup(() => abortedCleanup++);
    const value = createMemo(() => late);
    return (
      <Loading fallback={<p>Abort pending</p>}>
        <p>{value()}</p>
      </Loading>
    );
  }
  const abandoned = renderToStream(Abandoned, { signal: controller.signal });
  abandoned.pipe({
    write(x) {
      abandonedWrites.push(x);
      abandonFlush();
    },
    end() {},
  });
  await abandonedFirst;
  controller.abort();
  await new Promise(r => setTimeout(r, 0));
  const before = abandonedWrites.length;
  lateResolve('Must never emit');
  await new Promise(r => setTimeout(r, 10));
  if (abortedCleanup !== 1 || abandonedWrites.length !== before)
    throw new Error('Aborted render leaked cleanup or late bytes');
  return {
    earlyShell: true,
    completeCleanup: rootCleanup,
    abortCleanup: abortedCleanup,
    lateWrites: abandonedWrites.length - before,
  };
}
