/** @jsxImportSource @solidjs/web */
import { createSignal, onCleanup } from 'solid-js';

const counters: typeof globalThis & { __lazyCleanup?: number } = globalThis;

export default function Lazy() {
  const [n, setN] = createSignal(0);
  onCleanup(() => (counters.__lazyCleanup = (counters.__lazyCleanup ?? 0) + 1));
  return (
    <button id="lazy-count" onClick={() => setN(n() + 1)}>
      Lazy {n()}
    </button>
  );
}
