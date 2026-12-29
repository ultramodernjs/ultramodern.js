import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import { parse } from '@babel/parser';
import { resolveRendererAdapter } from '@modern-js/ultramodern-app-tools';
import type { OctaneAppSources } from '../../../runtime/renderer-octane/src/plugin/create';

/** The Octane adapter's create support generates these sources. */
function generateOctaneAppSources(
  options: any,
): Pick<OctaneAppSources, 'artifacts'> {
  const adapter = resolveRendererAdapter('octane');
  if (adapter.kind !== 'native' || adapter.create === undefined)
    throw new Error('The octane adapter has no create support');
  return adapter.create.generateAppSources(options);
}

const options = {
  appId: 'octane-shell',
  title: 'Octane shell',
  sourceExtension: '.tsx',
  jsxImportSource: 'octane',
  capabilities: { ssr: false, federation: false },
};

function parseNativeRoutes(result: Pick<OctaneAppSources, 'artifacts'>) {
  return result.artifacts.map(artifact => ({
    path: artifact.path,
    program: parse(artifact.content, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx'],
    }).program,
  }));
}

test('the emitted server module preserves loader/action HTTP outcomes and request-local values', async () => {
  const artifact = generateOctaneAppSources(options).artifacts.find(
    source => source.path === 'src/routes/page.data.ts',
  );
  assert(artifact);
  const source = stripTypeScriptTypes(artifact.content, { mode: 'strip' });
  const { loader, action } = await import(
    `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  );
  const request = new Request('https://native.example/', {
    headers: { 'x-conformance-private': 'request-one' },
  });
  assert.deepEqual(loader({ request }), {
    message: 'Native loader value',
    privateValue: 'request-one',
  });
  assert.equal(
    loader({ request: new Request('https://native.example/') }).privateValue,
    null,
  );
  const redirect = loader({
    request: new Request('https://native.example/?case=redirect'),
  });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/about');
  assert.throws(
    () =>
      loader({
        request: new Request('https://native.example/?case=not-found'),
      }),
    error => error instanceof Response && error.status === 404,
  );
  assert.throws(
    () =>
      loader({ request: new Request('https://native.example/?case=error') }),
    /Native loader failure/,
  );
  const invalid = await action({
    request: new Request('https://native.example/', {
      method: 'POST',
      body: new URLSearchParams({ name: ' ' }),
    }),
  });
  assert.equal(invalid.status, 422);
  assert.deepEqual(await invalid.json(), {
    fieldErrors: { name: 'Name required' },
  });
  const saved = await action({
    request: new Request('https://native.example/', {
      method: 'POST',
      headers: { 'x-conformance-private': 'request-two' },
      body: new URLSearchParams({ name: 'Native customer' }),
    }),
  });
  assert.deepEqual(saved, {
    saved: 'Native customer',
    privateValue: 'request-two',
  });
  const savedRedirect = await action({
    request: new Request('https://native.example/', {
      method: 'POST',
      body: new URLSearchParams({
        name: 'Native customer',
        intent: 'redirect',
      }),
    }),
  });
  assert.equal(savedRedirect.status, 303);
  assert.equal(savedRedirect.headers.get('location'), '/about');
  assert.equal(
    savedRedirect.headers.get('set-cookie'),
    'conformance-saved=1; Path=/; SameSite=Lax',
  );
  await assert.rejects(
    action({
      request: new Request('https://native.example/', {
        method: 'POST',
        body: new URLSearchParams({ name: 'Native customer', intent: 'throw' }),
      }),
    }),
    /Native action failure/,
  );
});

test('user-supplied names remain data in TypeScript JSX', () => {
  const supplied = {
    ...options,
    appId: 'shell"; throw new Error("injected"); //',
    title: 'A "quoted" title\n</script><script>bad()</script>\u2028',
  };
  const routes = parseNativeRoutes(generateOctaneAppSources(supplied));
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

test('admitted CSR and SSR hosts receive the same native route sources', () => {
  assert.deepEqual(
    generateOctaneAppSources(options),
    generateOctaneAppSources({
      ...options,
      entryName: 'main',
      capabilities: { ssr: true, federation: false },
    }),
  );
});

test('unadmitted profiles and capabilities fail before emitting artifacts', () => {
  assert.throws(
    () => generateOctaneAppSources({ ...options, sourceExtension: '.tsrx' }),
    /admitted native template profile/,
  );
  assert.throws(
    () => generateOctaneAppSources({ ...options, jsxImportSource: 'react' }),
    /jsxImportSource: "octane"/,
  );
  assert.throws(
    () => generateOctaneAppSources({ ...options, entryName: 'admin' }),
    /main entry only/,
  );
  assert.throws(
    () =>
      generateOctaneAppSources({
        ...options,
        capabilities: { ssr: undefined, federation: false },
      }),
    /requires admitted capabilities/,
  );
});
