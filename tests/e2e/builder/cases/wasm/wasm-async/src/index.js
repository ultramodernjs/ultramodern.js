import('./factorial.wasm').then(({ _Z4facti: asyncFactorial }) => {
  const root = document.getElementById('root');
  if (root === null) {
    throw new Error('Missing WebAssembly fixture root');
  }
  root.textContent = [1, 2, 3].map(value => asyncFactorial(value)).join(', ');
});
