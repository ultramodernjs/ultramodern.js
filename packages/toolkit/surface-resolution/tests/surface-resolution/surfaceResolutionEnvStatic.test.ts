import { Effect } from 'effect';
import {
  createEnvStaticSurfaceResolutionProvider,
  type EnvStaticUnitConfig,
  parseSurfaceRef,
} from '../../src/surface-resolution';

type UnitOverrides = Partial<
  Omit<EnvStaticUnitConfig, 'port' | 'workerName'>
> & {
  port?: EnvStaticUnitConfig['port'];
  workerName?: EnvStaticUnitConfig['workerName'];
};

function createUnitConfig(overrides: UnitOverrides = {}): EnvStaticUnitConfig {
  const { port, workerName, ...rest } = {
    port: 3101,
    workerName: 'acme-checkout',
    ...overrides,
  };
  return {
    unitId: 'acme/checkout',
    buildMarker: 'checkout-build-1',
    sourceRevision: 'rev-1',
    baselineCohortId: 'cohort-2026-07',
    envSegment: 'CHECKOUT',
    mfName: 'verticalCheckout',
    ...(port === undefined ? {} : { port }),
    ...(workerName === undefined ? {} : { workerName }),
    surfaces: [
      {
        surfaceId: 'cart',
        kind: 'component',
        platforms: { browserMfManifest: true },
      },
      {
        surfaceId: 'checkout-api',
        kind: 'api',
        platforms: {
          nodeMfManifest: true,
          httpApi: { prefix: '/checkout' },
          cloudflareServiceBinding: {
            serviceBinding: 'CHECKOUT_BACKEND',
            dispatchNamespace: 'super-app',
          },
        },
      },
    ],
    ...rest,
  };
}

function ref(input: string) {
  const parsed = parseSurfaceRef(input);
  if (!parsed.ok) {
    throw new Error(`invalid test ref ${input}`);
  }
  return parsed.ref;
}

function createProvider(
  env: Record<string, string | undefined> = {},
  unitOverrides: UnitOverrides = {},
) {
  return createEnvStaticSurfaceResolutionProvider({
    env,
    units: [createUnitConfig(unitOverrides)],
  });
}

describe('createEnvStaticSurfaceResolutionProvider', () => {
  it('assembles ONE complete record covering browser, node, http, and binding locations from localhost fallbacks', () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider({
            VERTICAL_CHECKOUT_MF_MANIFEST: '   ',
          }).resolve(ref('acme/checkout#cart'), 'development'),
        ),
      );

      expect(result).toEqual({
        ok: true,
        unit: {
          unitId: 'acme/checkout',
          buildMarker: 'checkout-build-1',
          sourceRevision: 'rev-1',
          baselineCohortId: 'cohort-2026-07',
          surfaces: [
            {
              surfaceId: 'cart',
              kind: 'component',
              locations: [
                {
                  platform: 'browser-mf-manifest',
                  manifestUrl: 'http://localhost:3101/mf-manifest.json',
                },
              ],
            },
            {
              surfaceId: 'checkout-api',
              kind: 'api',
              locations: [
                {
                  platform: 'node-mf-manifest',
                  manifestRef: 'http://localhost:3101/backend-mf-manifest.json',
                },
                {
                  platform: 'http-api',
                  baseUrl: 'http://localhost:3101',
                  prefix: '/checkout',
                },
                {
                  platform: 'cloudflare-service-binding',
                  serviceBinding: 'CHECKOUT_BACKEND',
                  dispatchNamespace: 'super-app',
                },
              ],
            },
          ],
          compatibility: {
            status: 'compatible',
            baselineCohortId: 'cohort-2026-07',
            reason: 'static-identity-unverified',
          },
        },
      });
    }).pipe(Effect.runPromise));

  it('prefers configured manifest env values and strips the mfName@ remote-ref prefix', () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider({
            ULTRAMODERN_PUBLIC_URL_CHECKOUT: 'https://checkout.example.test',
            VERTICAL_CHECKOUT_MF_MANIFEST:
              'verticalCheckout@https://checkout.example.test/mf-manifest.json',
            VERTICAL_CHECKOUT_BACKEND_MF_MANIFEST:
              '/srv/checkout/backend-mf-manifest.json',
          }).resolve(ref('acme/checkout#cart'), 'production'),
        ),
      );

      expect(result).toMatchObject({
        ok: true,
        unit: {
          surfaces: [
            {
              locations: [
                {
                  platform: 'browser-mf-manifest',
                  manifestUrl: 'https://checkout.example.test/mf-manifest.json',
                },
              ],
            },
            {
              locations: [
                {
                  platform: 'node-mf-manifest',
                  manifestRef: '/srv/checkout/backend-mf-manifest.json',
                },
                expect.anything(),
                expect.anything(),
              ],
            },
          ],
        },
      });
    }).pipe(Effect.runPromise));

  it('derives browser manifest and http base from the public URL env, trimming trailing slashes', () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider({
            ULTRAMODERN_PUBLIC_URL_CHECKOUT: 'https://checkout.example.test//',
            VERTICAL_CHECKOUT_BACKEND_MF_MANIFEST:
              'https://checkout.example.test/backend-mf-manifest.json',
          }).resolve(ref('acme/checkout#cart'), 'production'),
        ),
      );

      expect(result).toMatchObject({
        ok: true,
        unit: {
          surfaces: [
            {
              locations: [
                {
                  manifestUrl: 'https://checkout.example.test/mf-manifest.json',
                },
              ],
            },
            {
              locations: [
                expect.anything(),
                {
                  baseUrl: 'https://checkout.example.test',
                  prefix: '/checkout',
                },
                expect.anything(),
              ],
            },
          ],
        },
      });
    }).pipe(Effect.runPromise));

  it('falls back to the Cloudflare workers.dev overlay when deploying to Cloudflare', () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider({
            MODERNJS_DEPLOY: 'cloudflare',
            ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN: 'acme-team',
            VERTICAL_CHECKOUT_BACKEND_MF_MANIFEST:
              'https://checkout.example.test/backend-mf-manifest.json',
          }).resolve(ref('acme/checkout#cart'), 'production'),
        ),
      );

      expect(result).toMatchObject({
        ok: true,
        unit: {
          surfaces: [
            {
              locations: [
                {
                  manifestUrl:
                    'https://acme-checkout.acme-team.workers.dev/mf-manifest.json',
                },
              ],
            },
            {
              locations: [
                expect.anything(),
                { baseUrl: 'https://acme-checkout.acme-team.workers.dev' },
                expect.anything(),
              ],
            },
          ],
        },
      });
    }).pipe(Effect.runPromise));

  it('returns unknown-unit for unconfigured units', () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider().resolve(ref('acme/billing#invoices'), 'production'),
        ),
      );
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'unknown-unit',
          ref: 'acme/billing#invoices',
          details: { knownUnits: ['acme/checkout'] },
        },
      });
    }).pipe(Effect.runPromise));

  it('returns unknown-surface for undeclared surfaces', () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider().resolve(ref('acme/checkout#missing'), 'production'),
        ),
      );
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'unknown-surface',
          details: { availableSurfaces: ['cart', 'checkout-api'] },
        },
      });
    }).pipe(Effect.runPromise));

  it('returns major-not-published for majors with no configured materialization', () =>
    Effect.gen(function* () {
      const provider = createProvider({}, { majors: [{ major: 1 }] });
      const actual = yield* Effect.promise(() =>
        Promise.resolve(
          provider.resolve(ref('acme/checkout#cart@v2'), 'production'),
        ),
      );
      expect(actual).toMatchObject({
        ok: false,
        error: {
          code: 'major-not-published',
          ref: 'acme/checkout#cart@v2',
          details: { publishedMajors: [1] },
        },
      });
    }).pipe(Effect.runPromise));

  it('serves a versioned ref ONLY from the major-specific materialization and stamps servedMajor', async () => {
    const provider = createProvider(
      {
        // Unversioned addresses exist but must never answer @v2.
        ULTRAMODERN_PUBLIC_URL_CHECKOUT: 'https://checkout.example.test',
        VERTICAL_CHECKOUT_BACKEND_MF_MANIFEST:
          'https://checkout.example.test/backend-mf-manifest.json',
        // Major-specific materialization under the default `_V2` segment.
        ULTRAMODERN_PUBLIC_URL_CHECKOUT_V2: 'https://checkout-v2.example.test',
        VERTICAL_CHECKOUT_V2_BACKEND_MF_MANIFEST:
          'https://checkout-v2.example.test/backend-mf-manifest.json',
      },
      { majors: [{ major: 2 }] },
    );

    const result = await provider.resolve(
      ref('acme/checkout#cart@v2'),
      'production',
    );
    expect(result).toMatchObject({
      ok: true,
      unit: {
        surfaces: [
          {
            surfaceId: 'cart',
            servedMajor: 2,
            locations: [
              {
                manifestUrl:
                  'https://checkout-v2.example.test/mf-manifest.json',
              },
            ],
          },
          {
            surfaceId: 'checkout-api',
            servedMajor: 2,
            locations: [
              {
                manifestRef:
                  'https://checkout-v2.example.test/backend-mf-manifest.json',
              },
              { baseUrl: 'https://checkout-v2.example.test' },
              expect.anything(),
            ],
          },
        ],
      },
    });
  });

  it('fails closed instead of serving unversioned locations when the configured major has no materialization inputs', () =>
    Effect.gen(function* () {
      const provider = createProvider(
        {
          ULTRAMODERN_PUBLIC_URL_CHECKOUT: 'https://checkout.example.test',
          VERTICAL_CHECKOUT_BACKEND_MF_MANIFEST:
            'https://checkout.example.test/backend-mf-manifest.json',
        },
        { majors: [{ major: 2 }] },
      );

      // The unit-level port must NOT leak into the major materialization, even
      // in a local environment.
      const actual = yield* Effect.promise(() =>
        Promise.resolve(
          provider.resolve(ref('acme/checkout#cart@v2'), 'development'),
        ),
      );
      expect(actual).toMatchObject({
        ok: false,
        error: { code: 'provider-unavailable' },
      });
    }).pipe(Effect.runPromise));

  it('honours per-major envSegment and port overrides in local environments', () =>
    Effect.gen(function* () {
      const provider = createProvider(
        {
          VERTICAL_CHECKOUT_LEGACY_MF_MANIFEST:
            'verticalCheckout@https://legacy.example.test/mf-manifest.json',
        },
        { majors: [{ major: 3, envSegment: 'CHECKOUT_LEGACY', port: 3999 }] },
      );

      const result = yield* Effect.promise(() =>
        Promise.resolve(
          provider.resolve(ref('acme/checkout#cart@v3'), 'development'),
        ),
      );
      expect(result).toMatchObject({
        ok: true,
        unit: {
          surfaces: [
            {
              servedMajor: 3,
              locations: [
                {
                  manifestUrl: 'https://legacy.example.test/mf-manifest.json',
                },
              ],
            },
            {
              locations: [
                {
                  manifestRef: 'http://localhost:3999/backend-mf-manifest.json',
                },
                { baseUrl: 'http://localhost:3999' },
                expect.anything(),
              ],
            },
          ],
        },
      });
    }).pipe(Effect.runPromise));

  it('fails closed in non-local environments instead of falling back to localhost', () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider().resolve(ref('acme/checkout#cart'), 'production'),
        ),
      );
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'provider-unavailable' },
      });
    }).pipe(Effect.runPromise));

  it('applies localhost fallbacks in both default local environments and honours localEnvironments overrides', () =>
    Effect.gen(function* () {
      const custom = createEnvStaticSurfaceResolutionProvider({
        env: {},
        units: [createUnitConfig()],
        localEnvironments: ['sandbox'],
      });
      const actual = yield* Effect.promise(() =>
        Promise.resolve(custom.resolve(ref('acme/checkout#cart'), 'sandbox')),
      );
      expect(actual).toMatchObject({ ok: true });
      // 'development' is no longer designated local once overridden.
      const actual2 = yield* Effect.promise(() =>
        Promise.resolve(
          custom.resolve(ref('acme/checkout#cart'), 'development'),
        ),
      );
      expect(actual2).toMatchObject({
        ok: false,
        error: { code: 'provider-unavailable' },
      });
    }).pipe(Effect.runPromise));

  it('fails the WHOLE record when any surface location is unassemblable (missing env, no port)', () =>
    Effect.gen(function* () {
      // Browser manifest for `cart` resolves via public URL, but the backend
      // manifest for `checkout-api` has neither env value nor port: no partial
      // record may be returned.
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider(
            {
              ULTRAMODERN_PUBLIC_URL_CHECKOUT: 'https://checkout.example.test',
            },
            { port: undefined },
          ).resolve(ref('acme/checkout#cart'), 'production'),
        ),
      );

      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'provider-unavailable',
          details: { manifestEnv: 'VERTICAL_CHECKOUT_BACKEND_MF_MANIFEST' },
        },
      });
    }).pipe(Effect.runPromise));

  it('fails a production Cloudflare deploy without public URLs', () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        Promise.resolve(
          createProvider(
            {
              MODERNJS_DEPLOY: 'cloudflare',
              VERTICAL_CHECKOUT_BACKEND_MF_MANIFEST:
                'https://checkout.example.test/backend-mf-manifest.json',
            },
            { workerName: undefined },
          ).resolve(ref('acme/checkout#cart'), 'production'),
        ),
      );

      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'provider-unavailable',
          details: { publicUrlEnv: 'ULTRAMODERN_PUBLIC_URL_CHECKOUT' },
        },
      });
    }).pipe(Effect.runPromise));
});
