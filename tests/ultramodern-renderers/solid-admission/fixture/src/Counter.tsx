/** @jsxImportSource @solidjs/web */
import { createSignal, onCleanup } from 'solid-js';

const counters: typeof globalThis & { __solidCleanup?: number } = globalThis;

export default function Counter() {
  const [count, setCount] = createSignal<number>(0);
  onCleanup(
    () => (counters.__solidCleanup = (counters.__solidCleanup ?? 0) + 1),
  );
  return <button onClick={() => setCount(count() + 1)}>Count {count()}</button>;
}
