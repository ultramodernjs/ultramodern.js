import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import { parse } from '@babel/parser';
import { resolveRendererAdapter } from '@modern-js/ultramodern-app-tools';
import type { SolidAppSources } from '../../../runtime/renderer-solid/src/plugin/create';

/** The Solid adapter's create support generates these sources. */
function generateSolidAppSources(
  options: any,
): Pick<SolidAppSources, 'artifacts'> {
  const adapter = resolveRendererAdapter('solid');
  if (adapter.kind !== 'native' || adapter.create === undefined)
    throw new Error('The solid adapter has no create support');
  return adapter.create.generateAppSources(options);
}

const options = {
  appId: 'solid-shell',
  title: 'Solid shell',
  capabilities: { ssr: false, federation: false },
};

function parseNativeRoutes(result: Pick<SolidAppSources, 'artifacts'>) {
  return result.artifacts.map(artifact => ({
    path: artifact.path,
    program: parse(artifact.content, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx'],
    }).program,
  }));
}

test('emitted loaders preserve request data, not-found, errors and redirects', async () => {
  const artifact = generateSolidAppSources(options).artifacts.find(
    artifact => artifact.path === 'src/routes/page.data.ts',
  );
  assert(artifact);
  const javascript = stripTypeScriptTypes(artifact.content);
  const { loader } = await import(
    `data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`
  );
  assert.deepEqual(
    loader({
      request: new Request('http://localhost/', {
        headers: { 'x-conformance-private': 'private-first' },
      }),
    }),
    { message: 'Native loader value', privateValue: 'private-first' },
  );
  assert.throws(
    () => loader({ request: new Request('http://localhost/?case=not-found') }),
    error => error instanceof Response && error.status === 404,
  );
  assert.throws(
    () => loader({ request: new Request('http://localhost/?case=error') }),
    /Native loader failure/,
  );
  const redirect = loader({
    request: new Request('http://localhost/?case=redirect'),
  });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/about');
});

test('emitted actions preserve validation, redirects, cookies and failures', async () => {
  const artifact = generateSolidAppSources(options).artifacts.find(
    artifact => artifact.path === 'src/routes/page.data.ts',
  );
  assert(artifact);
  const javascript = stripTypeScriptTypes(artifact.content);
  const { action } = await import(
    `data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`
  );
  const request = (values: Record<string, string>) =>
    new Request('http://localhost/', {
      method: 'POST',
      body: new URLSearchParams(values),
      headers: { 'x-conformance-private': 'private-action' },
    });
  assert.deepEqual(await action({ request: request({ name: 'Ada' }) }), {
    saved: 'Ada',
    privateValue: 'private-action',
  });
  const invalid = await action({ request: request({ name: ' ' }) });
  assert.equal(invalid.status, 422);
  assert.deepEqual(await invalid.json(), {
    fieldErrors: { name: 'Name required' },
  });
  const redirect = await action({
    request: request({ name: 'Ada', intent: 'redirect' }),
  });
  assert.equal(redirect.status, 303);
  assert.equal(redirect.headers.get('location'), '/about');
  assert.equal(
    redirect.headers.get('set-cookie'),
    'conformance-saved=1; Path=/; SameSite=Lax',
  );
  await assert.rejects(
    action({ request: request({ name: 'Ada', intent: 'throw' }) }),
    /Native action failure/,
  );
});

test('user-supplied names remain data in valid TypeScript JSX', () => {
  const supplied = {
    ...options,
    appId: 'shell"; throw new Error("injected"); //',
    title: 'A "quoted" title\n</script><script>bad()</script>\u2028',
  };
  const routes = parseNativeRoutes(generateSolidAppSources(supplied));
  const home = routes.find(route => route.path === 'src/routes/page.tsx');
  assert(home);
  const declarations = home.program.body.filter(
    node => node.type === 'VariableDeclaration',
  );
  assert.deepEqual(
    declarations.map(node => {
      const init = node.declarations[0]?.init;
      assert(init?.type === 'StringLiteral');
      return init.value;
    }),
    [supplied.appId, supplied.title],
  );
});

test('the same native components serve admitted CSR and SSR hosts', () => {
  assert.deepEqual(
    generateSolidAppSources(options),
    generateSolidAppSources({
      ...options,
      entryName: 'main',
      capabilities: { ssr: true, federation: false },
    }),
  );
});

test('unsupported entry requests fail before artifacts exist', () => {
  assert.throws(
    () => generateSolidAppSources({ ...options, entryName: 'admin' }),
    /main entry only/,
  );
});
