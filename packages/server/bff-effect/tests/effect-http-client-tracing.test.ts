import * as NodeSdk from '@effect/opentelemetry/NodeSdk';
import * as Effect from 'effect/Effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { makeEffectHttpApiClient } from '../src/effect-client';

type TraceSpanProcessor = Exclude<
  NodeSdk.Configuration['spanProcessor'],
  ReadonlyArray<unknown> | undefined
>;
type FinishedSpan = Parameters<TraceSpanProcessor['onEnd']>[0];

const TraceApi = HttpApi.make('TraceApi').add(
  HttpApiGroup.make('trace').add(
    HttpApiEndpoint.get('ping', '/ping', {
      success: Schema.Struct({ ok: Schema.Boolean }),
    }),
  ),
);

describe('makeEffectHttpApiClient tracing', () => {
  test('injects the emitted Effect client span instead of fabricated trace headers', () => {
    const finishedSpans: FinishedSpan[] = [];
    let outgoingTraceparent: string | null = null;
    const fabricatedTraceparent =
      '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01';
    const spanProcessor: TraceSpanProcessor = {
      onStart: () => {},
      onEnd: span => {
        finishedSpans.push(span);
      },
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    };

    const program = Effect.gen(function* () {
      const client = yield* makeEffectHttpApiClient(TraceApi, {
        baseUrl: 'http://effect-client.test',
        requestContext: {
          traceparent: fabricatedTraceparent,
        },
        transformClient: client =>
          client.pipe(
            HttpClient.mapRequest(request =>
              HttpClientRequest.setHeader(
                request,
                'traceparent',
                fabricatedTraceparent,
              ),
            ),
          ),
      });
      return yield* client.trace.ping();
    }).pipe(Effect.withSpan('bff-effect.trace.parent', { kind: 'server' }));
    const tracing = NodeSdk.layer(() => ({
      resource: {
        serviceName: 'bff-effect-trace-test',
      },
      spanProcessor,
    })).pipe(Layer.orDie);

    return program
      .pipe(
        Effect.provideService(FetchHttpClient.Fetch, (_input, init) => {
          outgoingTraceparent = new Headers(init?.headers).get('traceparent');
          return Promise.resolve(Response.json({ ok: true }));
        }),
        Effect.provide(tracing),
        Effect.runPromise,
      )
      .then(result => {
        expect(result).toEqual({ ok: true });
        const clientSpan = finishedSpans.find(
          span => span.name === 'GET /ping',
        );
        const parentSpan = finishedSpans.find(
          span => span.name === 'bff-effect.trace.parent',
        );
        if (clientSpan === undefined || parentSpan === undefined)
          throw new Error(
            'Expected both the outbound client and its parent span',
          );

        const clientContext = clientSpan.spanContext();
        const parentContext = parentSpan.spanContext();
        expect(outgoingTraceparent).toBe(
          `00-${clientContext.traceId}-${clientContext.spanId}-01`,
        );
        expect(outgoingTraceparent).not.toBe(fabricatedTraceparent);
        expect(clientSpan.parentSpanContext).toMatchObject({
          spanId: parentContext.spanId,
          traceId: parentContext.traceId,
        });
      });
  });
});
