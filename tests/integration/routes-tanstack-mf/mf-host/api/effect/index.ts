import * as NodeSdk from '@effect/opentelemetry/NodeSdk';
import { defineEffectBff } from '@modern-js/bff-effect/effect';
import { createRequestContextHeaders } from '@modern-js/runtime-extensions/request-context';
import * as Effect from 'effect/Effect';
import {
  FetchHttpClient,
  HttpClient,
  HttpClientResponse,
  HttpTraceContext,
} from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { hostEffectApi } from '../../shared/effect/api';

type TraceSpanProcessor = Exclude<
  NodeSdk.Configuration['spanProcessor'],
  ReadonlyArray<unknown> | undefined
>;

type FinishedSpan = Parameters<TraceSpanProcessor['onEnd']>[0];

type TraceSpanSnapshot = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
};

const decodeTraceChild = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    status: Schema.optional(Schema.Literal('ok')),
    locale: Schema.optional(Schema.String),
    traceparent: Schema.optional(Schema.String),
  }),
);

const traceSpans: TraceSpanSnapshot[] = [];
const remoteOrigin = process.env['MF_REMOTE_ORIGIN'] ?? 'http://localhost:3010';

function toSpanSnapshot(span: FinishedSpan): TraceSpanSnapshot {
  const spanContext = span.spanContext();
  const parentSpanId = span.parentSpanContext?.spanId;
  return {
    name: span.name,
    traceId: spanContext.traceId,
    spanId: spanContext.spanId,
    ...(parentSpanId !== undefined && parentSpanId !== ''
      ? { parentSpanId }
      : {}),
  };
}

function getTraceSpans(traceId?: string) {
  if (traceId === undefined || traceId === '') {
    return [...traceSpans];
  }
  return traceSpans.filter(span => span.traceId === traceId);
}

function toTraceparentHeader(span: {
  traceId: string;
  spanId: string;
  sampled: boolean;
}) {
  return `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`;
}

const traceSpanProcessor: TraceSpanProcessor = {
  onStart: () => {},
  onEnd: (span: FinishedSpan) => {
    traceSpans.push(toSpanSnapshot(span));
  },
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

const greetingsLayer = HttpApiBuilder.group(
  hostEffectApi,
  'greetings',
  handlers => {
    const handledHello = handlers.handle('hello', () =>
      Effect.succeed({
        message: 'Hello from host Effect API',
        runtime: 'host' as const,
      }),
    );

    const handledTraceRun = handledHello.handle('traceRun', ({ request }) => {
      const locale = request.headers['accept-language'];
      const parentSpan = Option.getOrUndefined(
        HttpTraceContext.w3c(request.headers),
      );

      return Effect.gen(function* () {
        const remoteResponse = yield* Effect.gen(function* () {
          const currentSpan = yield* Effect.currentSpan.pipe(Effect.orDie);
          const requestHeaders = createRequestContextHeaders({
            ...(locale !== undefined ? { locale } : {}),
            traceparent: toTraceparentHeader(currentSpan),
          });

          return yield* HttpClient.get(
            `${remoteOrigin}/remote-api/effect/trace/child`,
            {
              headers: requestHeaders,
            },
          ).pipe(
            // Keep the explicit remote.call span as the remote server's parent.
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.orDie,
          );
        }).pipe(
          Effect.withSpan('mf.host.trace.remote.call', {
            kind: 'client',
          }),
        );

        if (remoteResponse.status < 200 || remoteResponse.status >= 300) {
          return yield* Effect.die(
            new Error(
              `Remote trace call failed with status ${remoteResponse.status}`,
            ),
          );
        }

        const remoteBody = yield* decodeTraceChild(remoteResponse).pipe(
          Effect.orDie,
        );
        const remoteStatus = remoteBody.status ?? 'ok';
        const remoteLocale = remoteBody.locale;

        return {
          status: 'ok' as const,
          ...(remoteBody.traceparent !== undefined
            ? { traceparent: remoteBody.traceparent }
            : {}),
          remoteStatus,
          ...(locale !== undefined && locale !== '' ? { locale } : {}),
          ...(remoteLocale !== undefined && remoteLocale !== ''
            ? { remoteLocale }
            : {}),
        };
      }).pipe(
        Effect.withSpan('mf.host.trace.run', {
          ...(parentSpan !== undefined ? { parent: parentSpan } : {}),
          kind: 'server',
        }),
      );
    });

    const handledTraceSpans = handledTraceRun.handle(
      'traceSpans',
      ({ query }) =>
        Effect.succeed({
          spans: getTraceSpans(query.traceId),
        }),
    );

    return handledTraceSpans.handle('traceReset', () =>
      Effect.sync(() => {
        traceSpans.length = 0;
        return {
          ok: true,
        };
      }),
    );
  },
);

const layer = HttpApiBuilder.layer(hostEffectApi).pipe(
  Layer.provide(greetingsLayer.pipe(Layer.provide(FetchHttpClient.layer))),
  Layer.provide(
    NodeSdk.layer(() => ({
      spanProcessor: traceSpanProcessor,
      resource: {
        serviceName: 'modernjs-mf-host-tests',
      },
    })).pipe(Layer.orDie),
  ),
);

export default defineEffectBff({
  api: hostEffectApi,
  layer,
});
