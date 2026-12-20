import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { sidecarProfileRecipes } from '../ultramodern-publish/sidecar-profiles.mjs';
import { reconstructSidecarRecipe } from './verify-sidecars.mjs';

const requireHtml = createRequire(
  new URL('../ultramodern-production-readiness/package.json', import.meta.url),
);
const { Window } = await import(requireHtml.resolve('happy-dom'));
const root = fs.mkdtempSync(
  path.join(process.env.OWNED_TEMP_DIR ?? os.tmpdir(), 'redact-hydration-'),
);
const window = new Window({ settings: { disableJavaScriptEvaluation: true } });
const installed = [];
for (const key of Object.getOwnPropertyNames(window)) {
  if (key in globalThis) continue;
  Object.defineProperty(globalThis, key, {
    configurable: true,
    get: () => window[key],
  });
  installed.push(key);
}
let h;
let Suspense;
let hydrateRoot;

before(async () => {
  const materializeTo = path.join(root, 'candidate');
  await reconstructSidecarRecipe(sidecarProfileRecipes('tanstack-redact')[0], {
    materializeTo,
  });
  const load = file =>
    import(pathToFileURL(path.join(materializeTo, 'dist', file)));
  ({ createElement: h, Suspense } = await load('react/index.js'));
  ({ hydrateRoot } = await load('dom/client.js'));
});

after(() => {
  for (const key of installed) delete globalThis[key];
  window.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function hydrate(t, html, children) {
  const container = window.document.createElement('div');
  window.document.body.append(container);
  container.innerHTML = html;
  const input = container.querySelector('input');
  input.value = 'typed before hydration';
  const errors = [];
  const tree = hydrateRoot(container, children, {
    onRecoverableError: error => errors.push(error),
  });
  t.after(() => {
    tree.unmount();
    container.remove();
  });
  return { container, input, errors };
}

test('streamed styles do not hide a pending boundary from hydration', t => {
  const { container, input, errors } = hydrate(
    t,
    '<style data-precedence="theme" data-href="brand">:root{color:red}</style><!--$?--><template id="B:0"></template><input><!--/$-->',
    h(Suspense, { fallback: h('input') }, h('main')),
  );
  assert.deepEqual(errors, []);
  assert.equal(container.querySelector('input'), input);
  assert.equal(
    typeof container.querySelector('style').nextSibling._reactRetry,
    'function',
  );
});

test('a server-only inline bootstrap does not displace the following host', t => {
  const { container, input, errors } = hydrate(
    t,
    '<!--$--><script>initTheme()</script><input><!--/$-->',
    h(Suspense, null, h('input')),
  );
  assert.deepEqual(errors, []);
  assert.equal(container.querySelector('input'), input);
  assert.equal(input.value, 'typed before hydration');
});

test('external scripts remain structural mismatches', t => {
  const { errors } = hydrate(
    t,
    '<script src="/app.js"></script><input>',
    h('input'),
  );
  assert.ok(errors.length > 0);
});
