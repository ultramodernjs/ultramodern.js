import os from 'node:os';
import { fs, upath } from '@modern-js/utils';
import { Effect, Schema } from 'effect';
import {
  canonicalSerializeMicroVerticalReleaseEnvelope,
  createMicroVerticalReleaseEnvelope,
  type MicroVerticalReleaseEnvelope,
  type MicroVerticalReleaseSurfaces,
  type MicroVerticalReleaseTarget,
  SHELL_RELEASE_ENVELOPE_KIND,
  type StaticReleaseDocuments,
  type StaticReleaseMode,
  verifyMicroVerticalReleaseEnvelope,
} from '../src/release-envelope';
import {
  digestMicroVerticalReleaseEnvelopePayload,
  releaseEnvelopePayload,
  sha256,
} from '../src/release-envelope/canonical';
import { reactReleaseUi } from './renderer-release-fixture';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

const home = { entryName: 'main', urlPath: '/', entryPath: 'html/home.html' };
const post = {
  entryName: 'main',
  urlPath: '/en/blog/hello',
  entryPath: 'custom/post.html',
};
const page = { isSSG: true, isSSR: false, isSPA: true };
const identity = {
  unitId: 'site',
  buildMarker: 'site-42',
  sourceRevision: 'a'.repeat(40),
  releaseVersion: '1.0.0',
};
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-static-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function write(file: string, bytes: string) {
  const destination = path.join(root, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, bytes);
}

const resign = (envelope: MicroVerticalReleaseEnvelope) => ({
  ...envelope,
  envelopeDigest: digestMicroVerticalReleaseEnvelopePayload(
    releaseEnvelopePayload(envelope),
  ),
});

function fixture({
  mode = 'node',
  phase = 'build',
  hydrate = false,
  producer = false,
  consumer = false,
}: {
  mode?: StaticReleaseMode;
  phase?: StaticReleaseDocuments['phase'];
  hydrate?: boolean;
  producer?: boolean;
  consumer?: boolean;
} = {}) {
  const stagedCloudflare = phase === 'staged' && mode !== 'node';
  const prefix = stagedCloudflare ? 'public/' : '';
  const internal = stagedCloudflare ? 'server/' : '';
  const spec = `${internal}route.json`;
  const [first, second] =
    stagedCloudflare && mode === 'assets-only'
      ? (['public/index.html', 'public/en/blog/hello/index.html'] as const)
      : ([`${prefix}${home.entryPath}`, `${prefix}${post.entryPath}`] as const);
  const ssg = {
    version: 1,
    expected: [post, home],
    skipped: [],
    unresolved: [],
  };
  const routes = [
    { ...post, ...page, hydrate: false },
    { ...home, ...page, ...(hydrate ? {} : { hydrate: false }) },
  ];
  write(spec, JSON.stringify({ routes, ssg }));
  const module = 'static/main.mjs';
  write(
    first,
    `<h1>Home</h1>${hydrate ? `<script type="module" src="/${module}"></script>` : ''}`,
  );
  write(second, '<h1>Hello</h1>');
  const script = `${prefix}${module}`;
  const clientExecution = hydrate || producer || consumer ? [script] : [];
  if (clientExecution.length > 0) write(script, 'export const main = 1;');
  const privateFiles = [spec];
  const uiClient = [first, second];
  if (producer || consumer) {
    const manifest = `${producer ? prefix : internal}mf-manifest.json`;
    const entry = producer ? 'remoteEntry.js' : '';
    write(
      manifest,
      JSON.stringify({
        metaData: {
          publicPath: '/',
          remoteEntry: { name: entry, path: '', type: 'global' },
        },
        exposes: producer
          ? [{ path: './page', assets: { js: { sync: [module] } } }]
          : [],
        remotes: consumer
          ? [
              {
                federationContainerName: 'shop',
                moduleName: 'page',
                alias: 'item',
                entry: '/shop/mf-manifest.json',
              },
            ]
          : [],
      }),
    );
    if (producer) {
      uiClient.push(manifest);
      clientExecution.unshift(`${prefix}${entry}`);
      write(`${prefix}${entry}`, 'register();');
    } else {
      privateFiles.push(manifest);
    }
    if (consumer) {
      const routesManifest = `${internal}routes-manifest.json`;
      privateFiles.push(routesManifest);
      write(
        routesManifest,
        JSON.stringify({ routeAssets: { main: { assets: [module] } } }),
      );
    }
  }
  const marker: StaticReleaseDocuments = {
    mode,
    phase,
    producer,
    consumer,
    clientExecution,
    documents: [
      { ...home, hydrate },
      { ...post, hydrate: false },
    ],
  };
  const target: MicroVerticalReleaseTarget =
    mode === 'node' ? 'node' : 'cloudflare';
  uiClient.push(...clientExecution);
  uiClient.sort((a, b) => a.localeCompare(b));
  const input = {
    artifactRoot: root,
    target,
    identity,
    ui: reactReleaseUi(identity.buildMarker, 'site'),
    surfaces: { uiClient, ssr: [], apiBackend: [], staticDocuments: marker },
    artifacts: [
      ...privateFiles.map(logicalPath => ({
        logicalPath,
        runtime: `${target}-deployment`,
      })),
      ...uiClient.map(logicalPath => ({ logicalPath, runtime: 'browser' })),
    ],
  };
  return createMicroVerticalReleaseEnvelope(input).then(original => {
    // Recompute the digest so each rejection exercises the verifier's own
    // checks, independently of the creating process and canonical hash.
    function rejectSurface(
      surfaces: MicroVerticalReleaseSurfaces,
      reason: RegExp,
    ) {
      return expect(createMicroVerticalReleaseEnvelope({ ...input, surfaces }))
        .rejects.toThrow(reason)
        .then(() =>
          expect(
            verifyMicroVerticalReleaseEnvelope(
              resign({ ...original, surfaces }),
              { artifactRoot: root },
            ),
          ).rejects.toThrow(reason),
        );
    }
    const rejectMarker = (
      change: Partial<StaticReleaseDocuments>,
      reason: RegExp,
    ) =>
      rejectSurface(
        { ...input.surfaces, staticDocuments: { ...marker, ...change } },
        reason,
      );
    return {
      input,
      original,
      marker,
      rejectMarker,
      rejectSurface,
      spec,
      ssg,
      routes,
      first,
      second,
      script,
    };
  });
}

for (const mode of ['node', 'worker', 'assets-only'] as const) {
  for (const phase of ['build', 'staged'] as const) {
    it(`binds no-JS ${mode} ${phase} documents at their actual paths without inventing SSR`, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { original, marker, input, second } = yield* Effect.promise(
            () =>
              fixture({
                mode,
                phase,
              }),
          );
          expect(original.schemaVersion).toBe(6);
          expect(original.surfaces).toEqual(input.surfaces);
          expect(
            original.surfaces.staticDocuments?.documents[1]?.entryPath,
          ).toBe('custom/post.html');
          expect(
            Object.isFrozen(original.surfaces.staticDocuments?.documents[0]),
          ).toBe(true);
          expect(Object.isFrozen(marker.documents)).toBe(false);
          const serialized =
            canonicalSerializeMicroVerticalReleaseEnvelope(original);
          const verify = () =>
            verifyMicroVerticalReleaseEnvelope(JSON.parse(serialized), {
              artifactRoot: root,
              expectedTarget: input.target,
            });
          yield* Effect.promise(() =>
            expect(verify()).resolves.toEqual(original),
          );
          write(second, '<h1>Home</h1>');
          yield* Effect.promise(() =>
            expect(verify()).rejects.toThrow(
              /digest does not match final artifact bytes/,
            ),
          );
          fs.unlinkSync(path.join(root, second));
          yield* Effect.promise(() =>
            expect(verify()).rejects.toThrow(/does not exist/),
          );
        }),
      ));
  }
}

it.each(['hydrate', 'producer', 'consumer'] as const)(
  'requires truthful browser flags and execution references for %s',
  demand =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { original, rejectMarker, script } = yield* Effect.promise(() =>
          fixture({
            mode: 'worker',
            phase: 'staged',
            [demand]: true,
          }),
        );
        yield* Effect.promise(() =>
          expect(
            verifyMicroVerticalReleaseEnvelope(original, {
              artifactRoot: root,
            }),
          ).resolves.toEqual(original),
        );
        yield* Effect.promise(() =>
          rejectMarker({ clientExecution: [] }, /clientExecution/),
        );
        if (demand !== 'hydrate') {
          yield* Effect.promise(() =>
            rejectMarker({ [demand]: false }, /browser federation flags/),
          );
          yield* Effect.promise(() =>
            rejectMarker(
              { [demand]: false, clientExecution: [] },
              /browser federation flags/,
            ),
          );
        }
        fs.unlinkSync(path.join(root, script));
        yield* Effect.promise(() =>
          expect(
            verifyMicroVerticalReleaseEnvelope(original, {
              artifactRoot: root,
            }),
          ).rejects.toThrow(/does not exist/),
        );
      }),
    ),
);

it('rejects unsafe, unsorted, duplicate and unbound browser execution paths', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { rejectMarker, script, first, input, rejectSurface } =
        yield* Effect.promise(() =>
          fixture({
            hydrate: true,
          }),
        );
      yield* Effect.promise(() =>
        rejectMarker({ clientExecution: [first] }, /UI\/client module/),
      );
      yield* Effect.promise(() =>
        rejectMarker({ clientExecution: ['private.mjs'] }, /UI\/client module/),
      );
      yield* Effect.promise(() =>
        rejectMarker({ clientExecution: [script, script] }, /duplicate/),
      );
      yield* Effect.promise(() =>
        rejectMarker({ clientExecution: [script, 'aaa.js'] }, /sorted/),
      );
      yield* Effect.promise(() =>
        rejectMarker({ clientExecution: ['../other.js'] }, /normalized/),
      );
      yield* Effect.promise(() =>
        rejectSurface(
          {
            ...input.surfaces,
            uiClient: input.surfaces.uiClient.filter(file => file !== script),
          },
          /UI\/client module/,
        ),
      );
      write(script, '');
      yield* Effect.promise(() =>
        expect(createMicroVerticalReleaseEnvelope(input)).rejects.toThrow(
          /invalid browser file/,
        ),
      );
    }),
  ));

it('rejects stale document identities, flags and order even after recomputing the envelope digest', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { marker, rejectMarker, rejectSurface, input, second } =
        yield* Effect.promise(() => fixture());
      const [a, b] = marker.documents;
      if (a === undefined || b === undefined)
        throw new Error('Expected two documents');
      yield* Effect.promise(() =>
        rejectMarker({ documents: [] }, /at least one document/),
      );
      for (const documents of [
        [a],
        [b, a],
        [a, a],
        [a, { ...b, entryName: 'forged' }],
        [a, { ...b, entryPath: home.entryPath }],
        [a, { ...b, urlPath: '/stale' }],
        [a, { ...b, hydrate: true }],
      ])
        yield* Effect.promise(() =>
          rejectMarker({ documents }, /route.json.ssg/),
        );
      yield* Effect.promise(() =>
        rejectMarker(
          { documents: [{ ...a, entryPath: '../escape.html' }, b] },
          /normalized/,
        ),
      );
      yield* Effect.promise(() =>
        rejectSurface(
          {
            ...input.surfaces,
            uiClient: input.surfaces.uiClient.filter(file => file !== second),
          },
          /bind static document/,
        ),
      );
    }),
  ));

it('requires the private route spec and rejects missing, partial, mixed or forged proof on disk', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { original, input, spec, routes, ssg } = yield* Effect.promise(() =>
        fixture(),
      );
      const unbound = input.artifacts.filter(file => file.logicalPath !== spec);
      yield* Effect.promise(() =>
        expect(
          createMicroVerticalReleaseEnvelope({ ...input, artifacts: unbound }),
        ).rejects.toThrow(/bound private file/),
      );
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(
            resign({
              ...original,
              artifacts: original.artifacts.filter(
                file => file.logicalPath !== spec,
              ),
            }),
            { artifactRoot: root },
          ),
        ).rejects.toThrow(/bound private file/),
      );
      for (const proof of [
        { routes },
        {
          routes,
          ssg: {
            ...ssg,
            unresolved: [{ entryName: 'main', urlPath: '/:slug' }],
          },
        },
        { routes: routes.slice(1), ssg },
        {
          routes: routes.slice(1),
          ssg: {
            ...ssg,
            skipped: [{ entryName: post.entryName, urlPath: post.urlPath }],
          },
        },
        { routes: [...routes, { urlPath: '/api', isApi: true }], ssg },
        {
          routes: [
            ...routes,
            { urlPath: '/live', isSSR: true, bundle: 'bundles/live.js' },
          ],
          ssg,
        },
        { routes: routes.map(route => ({ ...route, isSSR: true })), ssg },
        {
          routes: routes.map(route => ({ ...route, worker: 'worker/live.js' })),
          ssg,
        },
        { routes: routes.map(route => ({ ...route, hydrate: true })), ssg },
      ]) {
        const bytes = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(proof);
        write(spec, bytes);
        const artifacts = original.artifacts.map(file =>
          file.logicalPath === spec
            ? {
                ...file,
                byteLength: Buffer.byteLength(bytes),
                sha256: sha256(bytes),
              }
            : file,
        );
        yield* Effect.promise(() =>
          expect(createMicroVerticalReleaseEnvelope(input)).rejects.toThrow(
            /route.json/,
          ),
        );
        yield* Effect.promise(() =>
          expect(
            verifyMicroVerticalReleaseEnvelope(
              resign({ ...original, artifacts }),
              {
                artifactRoot: root,
              },
            ),
          ).rejects.toThrow(/route.json/),
        );
      }
    }),
  ));

it('keeps shell, live SSR, API and backend federation separate from static UI', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { input, rejectSurface } = yield* Effect.promise(() => fixture());
      yield* Effect.promise(() =>
        expect(
          createMicroVerticalReleaseEnvelope({
            ...input,
            kind: SHELL_RELEASE_ENVELOPE_KIND,
          }),
        ).rejects.toThrow(/unknown field "staticDocuments"/),
      );
      for (const change of [
        { uiClient: [] },
        { ssr: ['bundles/live.js'] },
        { apiBackend: ['api/index.js'] },
        {
          backendFederation: {
            manifest: 'backend.json',
            container: 'backend.cjs',
          },
        },
      ])
        yield* Effect.promise(() =>
          rejectSurface({ ...input.surfaces, ...change }, /UI-only/),
        );
      yield* Effect.promise(() =>
        rejectSurface(
          { uiClient: input.surfaces.uiClient, ssr: [], apiBackend: [] },
          /surfaces.ssr/,
        ),
      );
      yield* Effect.promise(() =>
        expect(
          createMicroVerticalReleaseEnvelope({
            ...input,
            identity: { ...identity, sourceRevision: 'workspace' },
          }),
        ).rejects.toThrow(/not promotable/),
      );
      yield* Effect.promise(() =>
        expect(
          createMicroVerticalReleaseEnvelope({
            ...input,
            ui: reactReleaseUi('other', 'site'),
          }),
        ).rejects.toThrow(/buildMarker/),
      );
    }),
  ));

it('enforces schema v6 and canonical binding of the exact static shape', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { input, marker, original, rejectMarker } = yield* Effect.promise(
        () => fixture(),
      );
      const verify = (value: unknown) =>
        verifyMicroVerticalReleaseEnvelope(value, { artifactRoot: root });
      yield* Effect.promise(() =>
        expect(verify({ ...original, schemaVersion: 5 })).rejects.toThrow(
          /schemaVersion must be 6/,
        ),
      );
      const changed = {
        ...input.surfaces,
        staticDocuments: { ...marker, phase: 'staged' },
      };
      yield* Effect.promise(() =>
        expect(verify({ ...original, surfaces: changed })).rejects.toThrow(
          /canonical payload/,
        ),
      );
      for (const change of [
        { complete: true },
        { producer: 'false' },
        { consumer: 0 },
        { phase: 'dist' },
        { mode: 'cloudflare' },
        { documents: [{ ...home, hydrate: false, live: false }] },
        { documents: [{ ...home, hydrate: 'false' }] },
        { documents: [home] },
      ])
        yield* Effect.promise(() =>
          rejectMarker(
            change as Partial<StaticReleaseDocuments>,
            /staticDocuments/,
          ),
        );
      yield* Effect.promise(() =>
        rejectMarker({ mode: 'worker' }, /does not match target/),
      );
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(original, {
            artifactRoot: root,
            expectedTarget: 'cloudflare',
          }),
        ).rejects.toThrow(/staging target/),
      );
    }),
  ));

it('cannot substitute staged Worker, assets-only and dist path layouts or redirect verification to a backup', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { rejectMarker, original, first } = yield* Effect.promise(() =>
        fixture({
          mode: 'assets-only',
          phase: 'staged',
        }),
      );
      yield* Effect.promise(() =>
        rejectMarker({ mode: 'node' }, /does not match target/),
      );
      yield* Effect.promise(() =>
        rejectMarker({ mode: 'worker' }, /ENOENT|bind static document/),
      );
      yield* Effect.promise(() =>
        rejectMarker({ phase: 'build' }, /bound private file/),
      );
      fs.copyFileSync(path.join(root, first), path.join(root, 'backup.html'));
      write(first, '<h1>Wrong</h1>');
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(original, {
            artifactRoot: root,
            logicalPathForArtifact: file => {
              if (file.logicalPath === first) file.logicalPath = 'backup.html';
              return file.logicalPath;
            },
          }),
        ).rejects.toThrow(/cannot be remapped/),
      );
    }),
  ));

it('rejects symbolic links even to unchanged in-root module, HTML and route bytes', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { input, original, spec, first, script } = yield* Effect.promise(
        () =>
          fixture({
            hydrate: true,
          }),
      );
      const alias = path.join(root, 'alias');
      fs.symlinkSync(root, alias, 'junction');
      yield* Effect.promise(() =>
        expect(
          createMicroVerticalReleaseEnvelope({ ...input, artifactRoot: alias }),
        ).rejects.toThrow(/invalid artifact root/),
      );
      yield* Effect.promise(() =>
        expect(
          verifyMicroVerticalReleaseEnvelope(original, { artifactRoot: alias }),
        ).rejects.toThrow(/invalid artifact root/),
      );
      for (const file of [script, first, spec]) {
        const full = path.join(root, file);
        fs.renameSync(full, `${full}.real`);
        fs.symlinkSync(`${full}.real`, full);
        yield* Effect.promise(() =>
          expect(createMicroVerticalReleaseEnvelope(input)).rejects.toThrow(
            /must be a file|bound private file/,
          ),
        );
        yield* Effect.promise(() =>
          expect(
            verifyMicroVerticalReleaseEnvelope(original, {
              artifactRoot: root,
            }),
          ).rejects.toThrow(/filesystem binding/),
        );
        fs.unlinkSync(full);
        fs.renameSync(`${full}.real`, full);
      }
    }),
  ));
