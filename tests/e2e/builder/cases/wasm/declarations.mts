import assert from 'node:assert/strict';
import fs from '@modern-js/utils/fs-extra';

// Only module imports have a typed namespace. The URL case emits a resource.
for (const fixture of ['wasm-basic', 'wasm-async']) {
  const file = new URL(`./${fixture}/src/factorial.wasm`, import.meta.url);
  const module = new WebAssembly.Module(fs.readFileSync(file));
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const declarations = WebAssembly.Module.exports(module).map(entry => {
    assert.match(entry.name, /^[A-Za-z_$][\w$]*$/u);
    if (entry.kind === 'memory')
      return `export const ${entry.name}: WebAssembly.Memory;`;
    assert.equal(entry.kind, 'function');
    // Node's --experimental-wasm-type-reflection exposes the binary signature
    // without running the module. Refuse to guess types for a different ABI.
    assert.ok('type' in entry, 'Run with --experimental-wasm-type-reflection');
    assert.deepEqual(entry.type, { parameters: ['i32'], results: ['f64'] });
    return `export function ${entry.name}(value: number): number;`;
  });
  const target = new URL(`${file.href}.d.ts`);
  const source = `${declarations.join('\n')}\n`;
  if (process.argv[2] === '--write') fs.writeFileSync(target, source);
  else
    assert.equal(
      fs.readFileSync(target, 'utf8'),
      source,
      `${fixture}: stale WebAssembly declarations`,
    );
}
