import * as NodeSdk from '@effect/opentelemetry/NodeSdk';
import { defineEffectBff } from '@modern-js/bff-effect/effect';
import * as Effect from 'effect/Effect';
import { Headers, HttpTraceContext } from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { remoteEffectApi } from '../../shared/effect/api';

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

const traceSpans: TraceSpanSnapshot[] = [];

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

const traceSpanProcessor: TraceSpanProcessor = {
  onStart: () => {},
  onEnd: (span: FinishedSpan) => {
    traceSpans.push(toSpanSnapshot(span));
  },
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

const greetingsLayer = HttpApiBuilder.group(
  remoteEffectApi,
  'greetings',
  handlers => {
    const handledHello = handlers.handle('hello', () =>
      Effect.succeed({
        message: 'Hello from remote Effect API',
        runtime: 'remote' as const,
      }),
    );

    const handledTraceChild = handledHello.handle(
      'traceChild',
      ({ headers, request }) => {
        const locale = request.headers['accept-language'] ?? undefined;
        const parentSpan = Option.getOrUndefined(
          HttpTraceContext.w3c(Headers.fromInput(request.headers)),
        );
        return Effect.gen(function* () {
          yield* Effect.succeed('ok').pipe(
            Effect.withSpan('mf.remote.trace.db.query', {
              attributes: {
                'db.system': 'effect-test',
                'db.operation': 'select',
              },
              kind: 'client',
            }),
          );
          return {
            status: 'ok' as const,
            traceparent: headers.traceparent,
            ...(locale !== undefined && locale !== '' ? { locale } : {}),
          };
        }).pipe(
          Effect.withSpan('mf.remote.trace.run', {
            parent: parentSpan,
            kind: 'server',
          }),
        );
      },
    );

    const handledTraceSpans = handledTraceChild.handle(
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

const layer = HttpApiBuilder.layer(remoteEffectApi).pipe(
  Layer.provide(greetingsLayer),
  Layer.provide(
    NodeSdk.layer(() => ({
      spanProcessor: traceSpanProcessor,
      resource: {
        serviceName: 'modernjs-mf-remote-tests',
      },
    })).pipe(Layer.orDie),
  ),
);

export default defineEffectBff({
  api: remoteEffectApi,
  layer,
});
