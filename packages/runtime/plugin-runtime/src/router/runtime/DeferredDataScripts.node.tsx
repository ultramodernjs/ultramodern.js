import { serializeJson, storage } from '@modern-js/runtime-utils/node';
import type { StaticHandlerContext } from '@modern-js/runtime-utils/router';
import { useEffect, useMemo, useRef } from 'react';
import { ROUTER_DATA_JSON_ID } from '../../core/constants';
import {
  isDeferredDataLike,
  isDeferredKeys,
  isRecord,
  toErrorInfo,
} from '../../core/server/stream/deferredScript';
import { serializeErrors } from '../../core/server/utils';
import { createModernInline, runWindowFnStr } from './constants';

const modernInline = createModernInline(ROUTER_DATA_JSON_ID);

/**
 * DeferredDataScripts only renders in server side,
 * it doesn't need to be hydrated in client side.
 */
const DeferredDataScripts = (props?: {
  nonce?: string;
  useJsonScript?: boolean;
  context: StaticHandlerContext;
}) => {
  const staticContext = props?.context;
  const useJsonScript = props?.useJsonScript === true;
  const hydratedRef = useRef(false);

  useEffect(() => {
    hydratedRef.current = true;
  }, []);
  const deferredScripts = useMemo(() => {
    if (staticContext == null) return null;

    const requestStorage = storage.useContext();
    const { activeDeferreds } = requestStorage;
    if (activeDeferreds === undefined) {
      throw new Error('Missing active deferreds in request storage');
    }

    const payload = serializeJson({
      loaderData: staticContext.loaderData,
      errors: serializeErrors(staticContext.errors),
    });

    const initialScripts = Array.from(activeDeferreds.entries()).map(
      ([routeId, deferredData]) => {
        if (
          !isDeferredDataLike(deferredData) ||
          !('deferredKeys' in deferredData) ||
          !isDeferredKeys(deferredData.deferredKeys)
        ) {
          throw new Error(`Invalid deferred data for route ${routeId}`);
        }
        const pendingKeys = new Set(deferredData.pendingKeys);
        requestStorage.deferredScriptKeys?.set(
          routeId,
          Array.from(pendingKeys),
        );
        const { deferredKeys } = deferredData;
        const deferredKeyPromiseManifests = deferredKeys.map((key: string) => {
          if (pendingKeys.has(key)) {
            return {
              key,
              routerDataFnName: 's',
              routerDataFnArgs: [serializeJson(routeId), serializeJson(key)],
            };
          } else {
            const trackedPromise = deferredData.data[key];
            if (!isRecord(trackedPromise)) {
              throw new Error(`Invalid deferred promise for ${key}`);
            }
            const { _error } = trackedPromise;
            if (typeof _error !== 'undefined') {
              const error = toErrorInfo(_error);

              return {
                key,
                routerDataFnName: 'p',
                routerDataFnArgs: [
                  serializeJson(undefined),
                  serializeJson(error),
                ],
              };
            } else {
              const { _data } = trackedPromise;
              if (typeof _data === 'undefined') {
                throw new Error(
                  `The deferred data for ${key} was not resolved, did you forget to return data from a deferred promise`,
                );
              }

              return {
                key,
                routerDataFnName: 'p',
                routerDataFnArgs: [serializeJson(_data)],
              };
            }
          }
        });

        return {
          routeId,
          args: JSON.stringify([routeId, deferredKeyPromiseManifests]),
        };
      },
    );

    return {
      json: useJsonScript ? payload : null,
      inline: useJsonScript
        ? modernInline
        : `window._ROUTER_DATA = ${payload};\n${modernInline}`,
      initialScripts,
    };
  }, []);

  if (deferredScripts === null || hydratedRef.current) return null;

  return (
    <>
      {deferredScripts.json !== null && (
        <script
          type="application/json"
          id={ROUTER_DATA_JSON_ID}
          nonce={props?.nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: deferredScripts.json }}
        />
      )}
      <script
        async
        nonce={props?.nonce}
        data-script-src="modern-inline"
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: deferredScripts.inline }}
      />
      {deferredScripts.initialScripts.map(({ routeId, args }) => (
        <script
          async
          key={routeId}
          data-script-src="modern-run-window-fn"
          data-fn-name="mergeLoaderData"
          data-fn-args={args}
          nonce={props?.nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: runWindowFnStr }}
        />
      ))}
    </>
  );
};

export default DeferredDataScripts;
