import type { Metrics } from '@modern-js/types';

import { isRecord } from './envelope';
import type { TelemetryRegistry } from './registry';

type TelemetryMetricsTags = Record<string, unknown>;
type TelemetryMetricsPrefixOrTags = string | TelemetryMetricsTags;

function normalizeMetricsInput(
  prefixOrTags?: TelemetryMetricsPrefixOrTags,
  tags?: TelemetryMetricsTags,
) {
  if (typeof prefixOrTags === 'string') {
    return {
      prefix: prefixOrTags,
      tags: tags || {},
    };
  }

  if (isRecord(prefixOrTags)) {
    return {
      prefix: undefined,
      tags: prefixOrTags,
    };
  }

  return {
    prefix: undefined,
    tags: tags || {},
  };
}

function normalizeMetricName(name: string, prefix: string | undefined) {
  return prefix !== undefined && prefix.length > 0 ? `${prefix}.${name}` : name;
}

function toTelemetryMetricTags(tags: TelemetryMetricsTags) {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (value === undefined || value === null) {
      continue;
    }
    output[key] = String(value);
  }
  return output;
}

function getTraceContext(tags: TelemetryMetricsTags) {
  const {
    trace_id,
    traceId: trace,
    span_id,
    spanId: span,
    parent_span_id,
    parentSpanId: parent,
  } = tags;
  const traceId =
    typeof trace_id === 'string'
      ? trace_id
      : typeof trace === 'string'
        ? trace
        : undefined;
  const spanId =
    typeof span_id === 'string'
      ? span_id
      : typeof span === 'string'
        ? span
        : undefined;
  const parentSpanId =
    typeof parent_span_id === 'string'
      ? parent_span_id
      : typeof parent === 'string'
        ? parent
        : undefined;

  return {
    ...(traceId !== undefined ? { traceId } : {}),
    ...(spanId !== undefined ? { spanId } : {}),
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
  };
}

export const createTelemetryAwareMetrics = <T extends Metrics>(
  baseMetrics: T,
  registry: TelemetryRegistry,
): T => {
  const emitCounter: Metrics['emitCounter'] = (
    name,
    value,
    prefixOrTags,
    tags,
  ) => {
    const normalized = normalizeMetricsInput(prefixOrTags, tags);
    baseMetrics.emitCounter(name, value, normalized.prefix, normalized.tags);

    try {
      const metricName = normalizeMetricName(name, normalized.prefix);
      const traceContext = getTraceContext(normalized.tags);
      registry.enqueueMetric({
        name: metricName,
        value,
        unit: 'count',
        ...traceContext,
        tags: toTelemetryMetricTags(normalized.tags),
        attributes: normalized.tags,
      });
    } catch (_error) {
      // telemetry wrapping must never break request metrics.
    }
  };

  const emitTimer: Metrics['emitTimer'] = (name, value, prefixOrTags, tags) => {
    const normalized = normalizeMetricsInput(prefixOrTags, tags);
    baseMetrics.emitTimer(name, value, normalized.prefix, normalized.tags);

    try {
      const metricName = normalizeMetricName(name, normalized.prefix);
      const traceContext = getTraceContext(normalized.tags);
      registry.enqueueMetric({
        name: metricName,
        value,
        unit: 'ms',
        ...traceContext,
        tags: toTelemetryMetricTags(normalized.tags),
        attributes: normalized.tags,
      });
    } catch (_error) {
      // telemetry wrapping must never break request metrics.
    }
  };

  return {
    ...baseMetrics,
    emitCounter,
    emitTimer,
  };
};
