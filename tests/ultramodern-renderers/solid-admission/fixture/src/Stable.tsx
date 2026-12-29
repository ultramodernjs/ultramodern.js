/** @jsxImportSource @solidjs/web */
import { createSignal, onCleanup } from 'solid-js';

const counters: typeof globalThis & { __stableCleanup?: number } = globalThis;

export default function Stable() {
  const [value, setValue] = createSignal(0);
  onCleanup(
    () => (counters.__stableCleanup = (counters.__stableCleanup ?? 0) + 1),
  );
  return (
    <button id="stable-count" onClick={() => setValue(value() + 1)}>
      Stable {value()}
    </button>
  );
}
