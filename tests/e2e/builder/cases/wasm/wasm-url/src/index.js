const wasmPath = new URL('./factorial.wasm', import.meta.url).pathname;

const root = document.getElementById('root');
if (root === null) {
  throw new Error('Missing WebAssembly fixture root');
}
root.textContent = wasmPath;
