import { _Z4facti } from './factorial.wasm';

const factorial = _Z4facti;

const root = document.getElementById('root');
if (root === null) {
  throw new Error('Missing WebAssembly fixture root');
}
root.textContent = String(factorial(3));
