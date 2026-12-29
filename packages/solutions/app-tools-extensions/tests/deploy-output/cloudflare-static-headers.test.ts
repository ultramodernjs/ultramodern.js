import os from 'node:os';
import { fs, upath } from '@modern-js/utils';
import { Effect } from 'effect';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { DEFAULT_COMPATIBILITY_DATE } from '../../src/cloudflare/constants';
import type {
  CloudflarePublication,
  CloudflarePublicationFile,
} from '../../src/cloudflare/publication';
import { createStaticHeaders } from '../../src/cloudflare/static-headers';
import type { CloudflareWorkerSecurityConfig } from '../../src/config';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

function file(
  kind: CloudflarePublicationFile['kind'],
  name: string,
): CloudflarePublicationFile {
  return {
    kind,
    sourcePath: name,
    logicalPath: `${kind === 'private' ? 'server' : 'public'}/${name}`,
    sha256: '',
  };
}

const producer = [
  file('federation', 'mf-manifest.json'),
  file('federation', 'federation/v2/container.mjs'),
  file('federation-css', 'mf-route-css.json'),
  file('browser', 'exposed/Route.js'),
  file('browser', 'static/js/async/Widget.js'),
  file('browser', 'theme/blue sky.css'),
  file('browser', 'static/fonts/title.woff2'),
  file('public', 'legacy.js'),
];
const publication: CloudflarePublication = {
  mode: 'assets-only',
  declaredPublicAssets: [],
  files: [
    file('private', 'route.json'),
    file('document', 'index.html'),
    file('document', 'en/blog/index.html'),
    file('document', 'static/js/docs/index.html'),
    file('public', 'help.js.html'),
    file('declared', 'data.json'),
    ...producer,
  ],
};

const render = (security: CloudflareWorkerSecurityConfig) =>
  createStaticHeaders({ deploy: { worker: { security } } }, publication);

it('serves preview noindex and producer CORS, not production noindex or document CORS', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'modern-headers-'),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          fs.rmSync(directory, { recursive: true, force: true }),
        ),
      );
      for (const { kind, sourcePath } of publication.files) {
        if (kind === 'private') continue;
        const target = path.join(directory, sourcePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, sourcePath);
      }
      fs.writeFileSync(
        path.join(directory, '_headers'),
        render({
          noindex: {
            previewHostnames: ['Review.Example.com', 'site.team.workers.dev'],
          },
        })!,
      );
      const mf = new Miniflare(
        convertV4MiniflareOptions({
          compatibilityDate: DEFAULT_COMPATIBILITY_DATE,
          cf: false,
          host: '127.0.0.1',
          port: 0,
          modules: true,
          // Miniflare requires a module even when only the asset router runs.
          script: `export default { fetch() { throw new Error('unexpected Worker dispatch') } }`,
          assets: {
            directory,
            routerConfig: { has_user_worker: false },
            assetConfig: {
              html_handling: 'auto-trailing-slash',
              not_found_handling: 'none',
            },
          },
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => mf.dispose()));
      for (const host of [
        'http://127.0.0.1:8787',
        'http://localhost:9000',
        'http://[::1]:8000',
        'https://site.workers.dev',
        'https://site.team.workers.dev',
        'https://rev-1-site.team.workers.dev',
        'https://review.example.com',
      ]) {
        const r = yield* Effect.promise(() =>
          mf.dispatchFetch(`${host}/en/blog/?from=preview`),
        );
        expect(yield* Effect.promise(() => r.text())).toBe(
          'en/blog/index.html',
        );
        expect(r.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      }
      const origin = 'https://www.example.com';
      const home = yield* Effect.promise(() => mf.dispatchFetch(`${origin}/`));
      expect(yield* Effect.promise(() => home.text())).toBe('index.html');
      expect(home.headers.get('referrer-policy')).toBe(
        'strict-origin-when-cross-origin',
      );
      expect(home.headers.get('x-content-type-options')).toBe('nosniff');
      expect(home.headers.get('permissions-policy')).toContain('camera=()');
      expect(home.headers.get('content-security-policy-report-only')).toContain(
        "default-src 'self'",
      );
      expect(home.headers.has('content-security-policy')).toBe(false);
      expect(home.headers.has('x-robots-tag')).toBe(false);
      expect(home.headers.has('access-control-allow-origin')).toBe(false);
      for (const resource of [
        '/en/blog/',
        '/static/js/docs/',
        '/help.js',
        '/data.json',
      ]) {
        const r = yield* Effect.promise(() =>
          mf.dispatchFetch(origin + resource, { method: 'HEAD' }),
        );
        expect(r.status).toBe(200);
        expect(r.headers.has('x-robots-tag')).toBe(false);
        expect(r.headers.has('access-control-allow-origin')).toBe(false);
      }
      for (const { sourcePath } of producer) {
        const r = yield* Effect.promise(() =>
          mf.dispatchFetch(`${origin}/${sourcePath}?v=42`),
        );
        expect(yield* Effect.promise(() => r.text())).toBe(sourcePath);
        expect(r.headers.get('access-control-allow-origin')).toBe('*');
        expect(r.headers.get('access-control-allow-methods')).toBe(
          'GET, HEAD, OPTIONS',
        );
        expect(r.headers.get('access-control-allow-headers')).toBe('*');
        expect(r.headers.has('content-security-policy-report-only')).toBe(
          false,
        );
      }
      const missing = yield* Effect.promise(() =>
        mf.dispatchFetch(`${origin}/missing`),
      );
      expect(missing.status).toBe(404);
      const { body } = missing;
      if (body !== null) yield* Effect.promise(() => body.cancel());
    }).pipe(Effect.scoped),
  ));

it('renders the Worker’s configured CSP and only the requested preview host', () => {
  const text = render({
    headers: { referrerPolicy: false, permissionsPolicy: 'camera=()' },
    contentSecurityPolicy: {
      mode: 'enforce',
      directives: { 'object-src': false },
      frameAncestors: ["'self'", 'https://portal.example'],
      additionalConnectSrc: ['https://api.example'],
      reportUri: 'https://reports.example/csp',
    },
    noindex: {
      workersDev: false,
      localhost: false,
      previewHostnames: ['stage.example'],
    },
    cors: { assets: false },
  });
  expect(text).toContain('Permissions-Policy: camera=()');
  expect(text).toContain('Content-Security-Policy: ');
  expect(text).toContain("frame-ancestors 'self' https://portal.example");
  expect(text).toContain('https://api.example');
  expect(text).toContain('report-uri https://reports.example/csp');
  expect(text).toContain(
    'https://stage.example/*\n  X-Robots-Tag: noindex, nofollow',
  );
  expect(text).not.toMatch(
    /object-src|Report-Only|Referrer-Policy|localhost|workers\.dev|Access-Control/u,
  );
});

it('keeps asset CORS independent of disabled security defaults and omits an empty file', () => {
  const text = render({ enabled: false });
  expect(text).toContain('Access-Control-Allow-Origin: *');
  expect(text).not.toMatch(/Robots|Policy|Options/u);
  expect(render({ enabled: false, cors: { assets: false } })).toBeUndefined();
  expect(
    render({
      noindex: false,
      contentSecurityPolicy: { mode: 'off' },
      headers: {
        referrerPolicy: false,
        contentTypeOptions: false,
        permissionsPolicy: false,
      },
      cors: { assets: false },
    }),
  ).toBeUndefined();
});

it.each([
  '_headers',
  '_redirects',
  '_routes.json',
  '_worker.js',
  '.assetsignore',
  'wrangler.json',
])('does not silently replace or deploy a conflicting %s', name => {
  expect(() =>
    createStaticHeaders(
      {},
      {
        ...publication,
        files: [file('declared', name)],
      },
    ),
  ).toThrow(name);
});

it.each([
  { cors: { allowedOrigins: ['https://app.example'] } },
  { cors: { allowedMethods: ['POST'] } },
  { cors: { allowedHeaders: ['authorization'] } },
  { headers: { permissionsPolicy: 'camera=()\r\n  X-Injected: yes' } },
  { headers: { referrerPolicy: 'invalid\0value' } },
  { contentSecurityPolicy: { reportUri: 'https://example/:splat' } },
  { contentSecurityPolicy: { directives: { 'script-src\n/*': "'self'" } } },
  {
    contentSecurityPolicy: { additionalConnectSrc: ['\nhttps://api.example'] },
  },
  { noindex: { previewHostnames: ['*.preview.example'] } },
  { noindex: { previewHostnames: ['example.com:8080'] } },
  { noindex: { previewHostnames: ['example.com/\n/*'] } },
])('rejects policy the assets router cannot express safely: %j', security => {
  expect(() => render(security)).toThrow(/assets-only/u);
});

it('rejects dynamic security rather than stringifying or silently dropping it', () => {
  const dynamic = () => 'no-referrer';
  for (const security of [
    { headers: dynamic },
    { headers: { referrerPolicy: dynamic } },
    { contentSecurityPolicy: { nonce: dynamic } },
    { contentSecurityPolicy: { directives: { 'script-src': dynamic } } },
    { cookies: { mutateSetCookie: true } },
    { noindex: dynamic },
    { cors: dynamic },
  ]) {
    expect(() => render(security as CloudflareWorkerSecurityConfig)).toThrow(
      /assets-only/u,
    );
  }
});

it('cannot turn a literal file name into a wildcard CORS selector', () => {
  expect(() =>
    createStaticHeaders(
      {},
      {
        ...publication,
        files: [file('browser', 'unsafe/*.js')],
      },
    ),
  ).toThrow(/wildcard in asset path/u);
});

it('fits the last Wrangler rule and line character, but rejects overflow', () => {
  const permissionsPolicy = 'x'.repeat(2000 - '  Permissions-Policy: '.length);
  const files = Array.from({ length: 94 }, (_, i) =>
    file('browser', `static/${i}.js`),
  );
  const headers = createStaticHeaders(
    { deploy: { worker: { security: { headers: { permissionsPolicy } } } } },
    { ...publication, files },
  );
  expect(headers?.trim().split('\n\n')).toHaveLength(100);
  expect(headers).toContain(permissionsPolicy);
  expect(() =>
    createStaticHeaders(
      {},
      {
        ...publication,
        files: [...files, file('federation', 'mf-manifest.json')],
      },
    ),
  ).toThrow(/100/u);
  expect(() =>
    render({ contentSecurityPolicy: { additionalImgSrc: ['x'.repeat(2000)] } }),
  ).toThrow(/2000/u);
});
