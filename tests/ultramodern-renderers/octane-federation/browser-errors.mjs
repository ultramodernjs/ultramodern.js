import assert from 'node:assert/strict';
import path from 'node:path';

/** Keep proof browser ownership independent of machine-wide CLI defaults.
 * @template {Record<string, string | undefined>} Env
 * @param {{env:Env,configPath:string,executable?:string,session:string}} options
 */
export function ownedBrowserInvocation({
  env,
  configPath,
  executable,
  session,
}) {
  assert(path.isAbsolute(configPath), 'Use an operation-owned absolute config');
  assert(
    typeof executable === 'string' && path.isAbsolute(executable),
    'Provide the intended browser executable explicitly',
  );
  assert(
    /^[A-Za-z0-9_-]+$/u.test(session),
    'Use a unique proof browser session',
  );
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith('AGENT_BROWSER_')) delete clean[key];
  }
  /** @type {{[K in keyof Env as K extends `AGENT_BROWSER_${string}` ? never : K]: Env[K]}} */
  const inherited = clean;
  return {
    args: [
      '--engine',
      'chrome',
      '--headed',
      'false',
      '--executable-path',
      executable,
      '--session',
      session,
    ],
    env: {
      ...inherited,
      AGENT_BROWSER_CONFIG: configPath,
      AGENT_BROWSER_ENGINE: 'chrome',
      AGENT_BROWSER_HEADED: 'false',
      AGENT_BROWSER_EXECUTABLE_PATH: executable,
      AGENT_BROWSER_SESSION: session,
    },
  };
}

/**
 * @typedef {{name?:string,message?:string,stack?:string,code?:string,cause?:Description,errors?:Description[],details?:string,circular?:true,truncated?:true,type?:string,value?:string}} Description
 * @typedef {{type:'error',message:string,filename:string,lineno:number,colno:number,error:Description}|{type:'unhandledrejection',reason:Description}} Diagnostic
 */

/** Read-only diagnostics installed before native application entries execute.
 * @param {Pick<Window,'addEventListener'> & {__octaneMFStartupErrors?:Diagnostic[]}} [target]
 */
export function installBrowserErrorDiagnostics(target = globalThis) {
  /** @type {Diagnostic[]} */
  const records = [];
  target.__octaneMFStartupErrors = records;
  /** @param {unknown} value @returns {value is Partial<Record<'cause'|'errors'|'name'|'message'|'stack'|'code',unknown>>} */
  const isRecord = value => value !== null && typeof value === 'object';
  /** @param {unknown} value @param {Set<object>} [seen] @returns {Description} */
  const describe = (value, depth = 0, seen = new Set()) => {
    if (!isRecord(value)) return { type: typeof value, value: String(value) };
    if (seen.has(value)) return { circular: true };
    if (depth >= 4) return { truncated: true };
    seen.add(value);
    /** @type {Description} */
    const result = {};
    /** @type {(keyof Pick<Description,"name"|"message"|"stack"|"code">)[]} */
    const keys = ['name', 'message', 'stack', 'code'];
    for (const key of keys) {
      try {
        const field = value[key];
        if (typeof field === 'string') result[key] = field;
      } catch {
        result[key] = '<unreadable>';
      }
    }
    try {
      if ('cause' in value)
        result.cause = describe(value.cause, depth + 1, seen);
      if (Array.isArray(value.errors))
        result.errors = value.errors
          .slice(0, 16)
          .map(error => describe(error, depth + 1, seen));
    } catch {
      result.details = '<unreadable>';
    }
    return result;
  };
  /** @param {Diagnostic} value */
  const record = value => {
    if (records.length < 64) records.push(value);
  };
  target.addEventListener('error', event => {
    record({
      type: 'error',
      message: event.message,
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
      error: describe(event.error),
    });
  });
  target.addEventListener('unhandledrejection', event => {
    record({ type: 'unhandledrejection', reason: describe(event.reason) });
  });
}

export const browserErrorDiagnosticsSource = `(${installBrowserErrorDiagnostics.toString()})(globalThis);`;

/**
 * @typedef {EventTarget & Pick<WebSocket,'send'|'close'|'readyState'>} DiagnosticSocket
 * @typedef {{targetInfos?:{type:string,url:string,targetId:string}[],sessionId?:string,exceptionDetails?:unknown,result?:{value?:unknown},frameTree?:{frame?:{url?:string}}}} CDPResult
 * @typedef {(error?:unknown,value?:CDPResult)=>void} Finish
 */

/** Install only on the exact blank target created by this proof's CLI session.
 * @param {{browser:(command:'get',key:'cdp-url')=>Promise<string>,targetURL:string,signal?:AbortSignal,WebSocketImpl?:{new(url:string):DiagnosticSocket,OPEN:number}}} options
 */
export async function installBrowserErrorDiagnosticsViaCDP({
  browser,
  targetURL,
  signal,
  WebSocketImpl = globalThis.WebSocket,
}) {
  if (!/^about:blank#/u.test(targetURL) || targetURL.length < 20)
    throw new Error(
      'Startup diagnostics require the exact owned blank target.',
    );
  signal?.throwIfAborted();
  const endpoint = new URL(await browser('get', 'cdp-url'));
  if (
    endpoint.protocol !== 'ws:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
    !endpoint.pathname.startsWith('/devtools/browser/')
  )
    throw new Error(
      'Startup diagnostics require the owned loopback browser CDP endpoint.',
    );
  const socket = new WebSocketImpl(endpoint.href);
  let sequence = 0;
  /** @type {string|undefined} */
  let sessionId;
  let targetId;
  let disposed = false;
  /** @param {(finish:Finish)=>()=>void} subscribe @param {string} label @returns {Promise<CDPResult>} */
  const wait = (subscribe, label) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => finish(new Error(`${label} timed out`)),
        5000,
      );
      const abort = () => finish(signal?.reason);
      let unsubscribe = () => {};
      /** @type {Finish} */
      function finish(error, value = {}) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        unsubscribe();
        if (error !== undefined) reject(error);
        else resolve(value);
      }
      unsubscribe = subscribe(finish);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted === true) abort();
    });
  /** @param {string} method @param {Record<string,unknown>} [params] @param {string} [attachedSession] */
  const command = (method, params = {}, attachedSession) => {
    const id = ++sequence;
    return wait(finish => {
      /** @param {Event} event */
      const message = event => {
        if (!(event instanceof MessageEvent)) return;
        /** @type {{id:number,error?:unknown,result?:CDPResult}} */
        let result;
        try {
          result = JSON.parse(String(event.data));
        } catch (error) {
          finish(error);
          return;
        }
        if (result.id !== id) return;
        if (result.error !== undefined)
          finish(new Error(`${method}: ${JSON.stringify(result.error)}`));
        else finish(undefined, result.result);
      };
      /** @param {Event} event */
      const failed = event =>
        finish(
          ('error' in event ? event.error : undefined) ??
            new Error(`${method}: CDP socket failed`),
        );
      const closed = () => finish(new Error(`${method}: CDP socket closed`));
      socket.addEventListener('message', message);
      socket.addEventListener('error', failed);
      socket.addEventListener('close', closed);
      const unsubscribe = () => {
        socket.removeEventListener('message', message);
        socket.removeEventListener('error', failed);
        socket.removeEventListener('close', closed);
      };
      try {
        socket.send(
          JSON.stringify({
            id,
            method,
            params,
            ...(attachedSession !== undefined
              ? { sessionId: attachedSession }
              : {}),
          }),
        );
      } catch (error) {
        unsubscribe();
        finish(error);
      }
      return unsubscribe;
    }, method);
  };
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      if (
        sessionId !== undefined &&
        signal?.aborted !== true &&
        socket.readyState === WebSocketImpl.OPEN
      )
        await command('Target.detachFromTarget', { sessionId });
    } finally {
      socket.close();
    }
  };
  try {
    await wait(finish => {
      const opened = () => finish();
      /** @param {Event} event */
      const failed = event =>
        finish(
          ('error' in event ? event.error : undefined) ??
            new Error('Diagnostic CDP connection failed'),
        );
      socket.addEventListener('open', opened);
      socket.addEventListener('error', failed);
      return () => {
        socket.removeEventListener('open', opened);
        socket.removeEventListener('error', failed);
      };
    }, 'Diagnostic CDP connection');
    const { targetInfos } = await command('Target.getTargets');
    const targets = [];
    for (const target of targetInfos ?? []) {
      if (target.type === 'page' && target.url === targetURL)
        targets.push(target);
    }
    if (targets.length !== 1 || targets[0] === undefined)
      throw new Error('The exact owned diagnostic target is not unique.');
    targetId = targets[0].targetId;
    ({ sessionId } = await command('Target.attachToTarget', {
      targetId,
      flatten: true,
    }));
    assert(
      typeof sessionId === 'string' && sessionId.length > 0,
      'Missing CDP session',
    );
    // This is a separate CDP attachment: the CLI enabling its own Page domain
    // does not activate new-document scripts registered on this session.
    await command('Page.enable', {}, sessionId);
    await command(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: browserErrorDiagnosticsSource },
      sessionId,
    );
  } catch (error) {
    try {
      await dispose();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Diagnostic CDP setup/cleanup failed',
      );
    }
    throw error;
  }
  // Keep the exact page session alive through navigation; its disposer owns
  // both the attachment and this separate WebSocket, never the browser itself.
  dispose.snapshot = async () => {
    signal?.throwIfAborted();
    if (
      disposed ||
      sessionId === undefined ||
      socket.readyState !== WebSocketImpl.OPEN
    )
      throw new Error('The owned diagnostic CDP session is unavailable.');
    const observed = await command(
      'Runtime.evaluate',
      {
        expression: 'globalThis.__octaneMFStartupErrors',
        returnByValue: true,
      },
      sessionId,
    );
    if (observed.exceptionDetails !== undefined)
      throw new Error(
        `Diagnostic snapshot failed: ${JSON.stringify(observed.exceptionDetails)}`,
      );
    if (!Array.isArray(observed.result?.value)) {
      let observedURL = '<unavailable>';
      try {
        const { frameTree } = await command('Page.getFrameTree', {}, sessionId);
        observedURL = frameTree?.frame?.url ?? '<missing frame URL>';
      } catch (error) {
        observedURL = `<unavailable: ${error instanceof Error ? error.message : String(error)}>`;
      }
      throw new Error(
        `The owned diagnostic snapshot is not an error list (target ${targetId}, observed URL ${observedURL}).`,
      );
    }
    return observed.result.value;
  };
  return dispose;
}
