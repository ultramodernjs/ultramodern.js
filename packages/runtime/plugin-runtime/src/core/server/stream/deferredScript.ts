import type { DeferredData } from '@modern-js/runtime-utils/browser';
import { runRouterDataFnStr } from '../../../router/runtime/constants';
import { shouldRedactServerError } from '../utils';

export type DeferredDataLike = Pick<DeferredData, 'data' | 'pendingKeys'>;

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch] ?? ch);
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export function isDeferredKeys(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(key => typeof key === 'string');
}

export function isDeferredDataLike(v: unknown): v is DeferredDataLike {
  if (!isRecord(v)) return false;
  const { pendingKeys, data } = v;
  return isDeferredKeys(pendingKeys) && isRecord(data);
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'function' ||
      (typeof value === 'object' && value !== null)) &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

export function toErrorInfo(error: unknown): {
  message: string;
  stack?: string;
} {
  if (shouldRedactServerError()) {
    return { message: 'Unexpected Server Error' };
  }

  if (isRecord(error)) {
    const { message, stack } = error;
    return {
      message: String(message ?? error),
      ...(typeof stack === 'string' ? { stack } : {}),
    };
  }
  return { message: String(error) };
}

export function buildDeferredDataScript(
  nonce: string | undefined,
  args: unknown[],
): string {
  const payload = JSON.stringify(args);
  const escaped = escapeAttr(payload);
  const nonceAttr =
    nonce !== undefined && nonce !== '' ? ` nonce="${nonce}"` : '';
  return `<script async${nonceAttr} data-fn-name="r" data-script-src="modern-run-router-data-fn" data-fn-args='${escaped}' suppressHydrationWarning>${runRouterDataFnStr}</script>`;
}

function getSerializedKeys(
  routeId: string,
  value: DeferredDataLike,
  deferredScriptKeys: Map<string, string[]> | undefined,
): string[] {
  return deferredScriptKeys !== undefined
    ? (deferredScriptKeys.get(routeId) ?? [])
    : value.pendingKeys;
}

/**
 * Whether `enqueueFromEntries` would emit any resolver script for `entries`.
 */
export function hasDeferredResolvers(
  entries: Array<[string, unknown]>,
  deferredScriptKeys: Map<string, string[]> | undefined,
): boolean {
  return entries.some(
    ([routeId, value]) =>
      isDeferredDataLike(value) &&
      getSerializedKeys(routeId, value, deferredScriptKeys).some(key =>
        isPromiseLike(value.data[key]),
      ),
  );
}

export function enqueueFromEntries(
  entries: Array<[string, unknown]>,
  deferredScriptKeys: Map<string, string[]> | undefined,
  nonce: string | undefined,
  emit: (script: string) => void,
): Promise<void> {
  const pendingResolvers: Promise<void>[] = [];

  entries.forEach(([routeId, value]) => {
    if (!isDeferredDataLike(value)) return;
    const serializedKeys = getSerializedKeys(
      routeId,
      value,
      deferredScriptKeys,
    );
    serializedKeys.forEach((key: string) => {
      const tracked = value.data[key];
      if (isPromiseLike(tracked)) {
        pendingResolvers.push(
          Promise.resolve(tracked).then(
            (val: unknown) => {
              emit(buildDeferredDataScript(nonce, [routeId, key, val]));
            },
            (err: unknown) => {
              emit(
                buildDeferredDataScript(nonce, [
                  routeId,
                  key,
                  undefined,
                  toErrorInfo(err),
                ]),
              );
            },
          ),
        );
      }
    });
  });

  return Promise.all(pendingResolvers).then(() => undefined);
}
