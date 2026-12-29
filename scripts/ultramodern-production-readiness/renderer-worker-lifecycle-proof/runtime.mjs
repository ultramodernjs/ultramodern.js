import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  candidateHeader,
  controlHeader,
  defaultRoutes,
  receiptHeader,
  validateCandidateBinding,
  validateRoutes,
  validateToken,
} from './contract.mjs';

/**
 * @typedef {import('./contract.mjs').Route} Route
 * @typedef {import('./contract.mjs').Candidate} Candidate
 * @typedef {{ready:Promise<unknown>,dispose():Promise<void>,dispatchFetch(url:string,init:RequestInit):Promise<Response>}} Provider
 * @typedef {{id:string,mapAlreadyOwned:boolean,events:{sequence:number,type:string}[],snapshots:{phase:string,owner:unknown,binding:unknown,bindingsIdentity:boolean,contextIdentity:boolean,executionContext:boolean,method:string,requestHeader:string|null,nativeRequestHeader?:unknown,nativeLoaderContextIdentity?:boolean}[],setupReleased:boolean,deferredReleased:boolean,producerStarts:number,producerResolutions:number,producerCancellationCalls:number,producerCleanups:number,requestSignalAborts:number,sourceCancels:number,sourceErrors:number,sourceCompletions:number,requestCleanups:number,nativeTerminals:{status:string}[],renderErrors:string[],waitUntilCompletions:number}} Observation
 * @typedef {ReturnType<typeof byteEvidence>} Bytes
 * @typedef {{id:string,url:string,chunks:Bytes[],status?:number,statusText?:string,headers?:string[][],setCookies?:string[],progressiveShell?:Bytes,completedBody?:Bytes,abortReads?:{error?:string,done?:boolean,body?:Bytes}[],abortDeliveryTerminal?:string,cancellation?:string,ownershipCleanupError?:string,ownershipCleanup?:string}} ResponseEvidence
 * @typedef {{id:string,controller:AbortController,evidence:ResponseEvidence,reader?:ReadableStreamDefaultReader<Uint8Array>}} Owned
 * @typedef {Owned & {response:Promise<Response>}} Dispatch
 * @typedef {Dispatch & {reader:ReadableStreamDefaultReader<Uint8Array>}} Open
 * @typedef {Route & {diagnostics:{url:string,status:number,headers:string[][],body:Bytes}[],responses:ResponseEvidence[],observations:Observation[]}} Form
 * @typedef {Candidate & {schema:string,schemaVersion:number,status:string,token:string,workerName:string,dispatchForms:Form[],assertionCount:number,failure?:{name:string,message:string}}} Evidence
 */

/** @param {Buffer} bytes */
function byteEvidence(bytes) {
  return {
    byteLength: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    base64: bytes.toString('base64'),
    text: bytes.toString('utf8'),
  };
}

/** @param {string} html */
function nativeMarkup(html) {
  return html
    .replace(
      /<(script|style|textarea|title|template)\b[^>]*>[\s\S]*?<\/\1\s*>/giu,
      '',
    )
    .replace(/<!--[\s\S]*?-->/gu, '');
}

/** @template T @param {string} label @param {Promise<T>} promise @param {number} timeoutMs */
async function bounded(label, promise, timeoutMs) {
  let timer;
  try {
    /** @type {[Promise<T>, Promise<never>]} */
    const pending = [
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`Worker lifecycle deadline exceeded: ${label}`)),
          timeoutMs,
        );
      }),
    ];
    return await Promise.race(pending);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run only with the authenticated, installed Miniflare instance owned by the
 * calling producer. This helper creates no provider, build, bridge, or process.
 * Its receipts are additive: the producer retains the existing C2 executions.
 */
/** @param {{miniflare:Provider,miniflareClass?:abstract new (...args:never[])=>Provider,workerName:string,token:string,candidateBinding:Candidate,routes?:Route[],timeoutMs?:number,onObservation?:(evidence:Evidence)=>unknown}} options */
export async function verifyWorkerLifecycle({
  miniflare,
  miniflareClass,
  workerName,
  token,
  candidateBinding,
  routes = defaultRoutes,
  timeoutMs = 15_000,
  onObservation,
}) {
  const candidate = validateCandidateBinding(candidateBinding);
  validateToken(token);
  const routeInputs = validateRoutes(routes);
  // `constructor.name` is not robust: the installed `miniflare` package ships
  // its `Miniflare` export under a minified/bundled internal name (observed
  // as `_Miniflare`). Check against the exact class the caller imported, and
  // fall back to the provider's public API surface when the caller did not
  // pass its `Miniflare` reference through.
  if (miniflareClass !== undefined) {
    assert(
      miniflare instanceof miniflareClass,
      'Use the actual installed Miniflare provider',
    );
  } else {
    assert(
      miniflare !== null &&
        typeof miniflare === 'object' &&
        typeof miniflare.dispatchFetch === 'function' &&
        typeof miniflare.ready?.then === 'function' &&
        typeof miniflare.dispose === 'function',
      'Use the actual installed Miniflare provider',
    );
  }
  assert.equal(typeof miniflare.dispatchFetch, 'function');
  assert.equal(typeof workerName, 'string');
  assert(/^[a-zA-Z0-9_-]+$/u.test(workerName));
  assert(
    Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 60_000,
  );
  assert(onObservation === undefined || typeof onObservation === 'function');
  const candidateText = JSON.stringify(candidate);
  /** @type {Evidence} */
  const evidence = {
    schema: 'bleedingdev.ultramodern.renderer-worker-lifecycle-proof',
    schemaVersion: 1,
    status: 'running',
    ...candidate,
    token,
    workerName,
    dispatchForms: [],
    assertionCount: 0,
  };
  /** @type {Set<Owned>} */
  const active = new Set();
  /** @param {unknown} actual @param {unknown} expected @param {string} [message] */
  const equal = (actual, expected, message) => {
    assert.deepEqual(actual, expected, message);
    evidence.assertionCount += 1;
  };
  /** @param {unknown} condition @param {string} message @returns {asserts condition} */
  function check(condition, message) {
    assert(condition, message);
    evidence.assertionCount += 1;
  }
  const publish = async () => {
    await onObservation?.(evidence);
  };
  // Miniflare's entry worker gzips compressible responses for clients that
  // accept gzip, and workerd's encoder holds bytes until the body ends. Ask
  // for identity so progressive SSR bytes reach the reader as they stream.
  /** @param {string} [id] */
  const headers = id => ({
    'accept-encoding': 'identity',
    // Node's fetch user agent reads as a bot, and native SSR answers bots
    // only after all content is ready instead of streaming the shell.
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    [controlHeader]: token,
    [candidateHeader]: candidateText,
    ...(id !== undefined && id !== '' ? { 'x-lifecycle-request': id } : {}),
  });
  /** @param {Route} route @param {string} [id] @param {string} [action] */
  const urlFor = (route, id, action) => {
    const url = new URL(route.urlPath, `https://${workerName}.invalid`);
    if (id !== undefined && id !== '')
      url.searchParams.set('lifecycleRequest', id);
    if (action !== undefined && action !== '')
      url.searchParams.set('lifecycleControl', action);
    return url.href;
  };

  /** @overload @param {Route} route @param {Form} form @returns {Promise<Observation[]>} */
  /** @overload @param {Route} route @param {Form} form @param {'setup'|'deferred'} action @param {string} id @returns {Promise<void>} */
  /** @param {Route} route @param {Form} form @param {string} [action] @param {string} [id] */
  async function diagnostic(route, form, action = 'observe', id) {
    const url = urlFor(route, id, action);
    const response = await bounded(
      `diagnostic ${action}`,
      miniflare.dispatchFetch(url, {
        method: 'POST',
        headers: headers(),
        signal: AbortSignal.timeout(timeoutMs),
      }),
      timeoutMs,
    );
    const bytes = Buffer.from(
      await bounded(
        `diagnostic ${action} body`,
        response.arrayBuffer(),
        timeoutMs,
      ),
    );
    form.diagnostics.push({
      url,
      status: response.status,
      headers: [...response.headers],
      body: byteEvidence(bytes),
    });
    equal(
      response.status,
      200,
      `Real workerd diagnostic failed: ${bytes.toString('utf8')}`,
    );
    const observation = JSON.parse(bytes.toString('utf8'));
    equal(observation.candidateBinding, candidate);
    equal(observation.token, token);
    equal(observation.dispatchForm, route.dispatchForm);
    await publish();
    if (action !== 'observe') return;
    assert(Array.isArray(observation.observations));
    return observation.observations;
  }

  /** @param {Route} route @param {Form} form @param {(records:Observation[])=>boolean} predicate @param {string} label */
  async function observeUntil(route, form, predicate, label) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const packet = await diagnostic(route, form);
      if (predicate(packet)) return packet;
      check(
        performance.now() < deadline,
        `Real workerd did not observe ${label}`,
      );
      await delay(25);
    }
  }

  /** @param {Route} route @param {Form} form @param {string} id @returns {Dispatch} */
  function dispatch(route, form, id) {
    const controller = new AbortController();
    /** @type {ResponseEvidence} */
    const responseEvidence = { id, url: urlFor(route, id), chunks: [] };
    const operation = { id, controller, evidence: responseEvidence };
    active.add(operation);
    form.responses.push(responseEvidence);
    const response = bounded(
      `response ${id}`,
      miniflare.dispatchFetch(responseEvidence.url, {
        method: 'POST',
        headers: {
          ...headers(id),
          'content-type': 'text/plain; charset=utf-8',
        },
        body: token + ':' + id + ':request:α🌐',
        signal: controller.signal,
      }),
      timeoutMs,
    );
    // A failed pending dispatch remains observable without unhandled rejection noise.
    response.catch(() => {});
    return Object.assign(operation, { response });
  }

  /** @param {Dispatch} operation @param {Route} route @returns {Promise<Open>} */
  async function open(operation, route) {
    const response = await operation.response;
    operation.evidence.status = response.status;
    operation.evidence.statusText = response.statusText;
    operation.evidence.headers = [...response.headers];
    equal(
      response.status,
      207,
      'The native response status changed in actual workerd execution',
    );
    equal(response.statusText, 'Lifecycle Multi-Status');
    check(
      response.headers.get('content-type')?.startsWith('text/html;'),
      'Native HTML MIME was not preserved',
    );
    equal(
      response.headers.get('x-lifecycle-response'),
      token + ':' + operation.id,
    );
    check(
      typeof response.headers.getSetCookie === 'function',
      'Installed provider must expose repeated cookies',
    );
    operation.evidence.setCookies = response.headers.getSetCookie();
    equal(
      operation.evidence.setCookies,
      [
        'lifecycle_first=' + operation.id + '; Path=/; HttpOnly',
        'lifecycle_second=' +
          operation.id +
          '; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/',
      ],
      'Repeated Set-Cookie fields were folded or dropped',
    );
    const receipt = response.headers.get(receiptHeader);
    check(
      typeof receipt === 'string' && receipt.length > 0,
      'The executing fixture receipt is absent',
    );
    equal(JSON.parse(decodeURIComponent(receipt)), {
      candidateBinding: candidate,
      token,
      dispatchForm: route.dispatchForm,
      id: operation.id,
    });
    check(response.body, 'The actual worker returned no native SSR body');
    return Object.assign(operation, { reader: response.body.getReader() });
  }

  /** @param {Open} operation */
  async function readShell(operation) {
    let bytes = Buffer.alloc(0);
    const shell = token + ':' + operation.id + ':shell:α🌐</p>';
    const pending = operation.id + ':pending</p>';
    while (
      !nativeMarkup(bytes.toString('utf8')).includes(shell) ||
      !nativeMarkup(bytes.toString('utf8')).includes(pending)
    ) {
      const result = await bounded(
        `progressive shell ${operation.id}`,
        operation.reader.read(),
        timeoutMs,
      );
      assert.equal(result.done, false, 'Native SSR ended before its shell');
      evidence.assertionCount += 1;
      const chunk = Buffer.from(result.value);
      operation.evidence.chunks.push(byteEvidence(chunk));
      bytes = Buffer.concat([bytes, chunk]);
      check(bytes.length <= 1024 * 1024, 'Unexpected lifecycle shell size');
    }
    const markup = nativeMarkup(bytes.toString('utf8'));
    check(
      markup.includes(token + ':' + operation.id + ':shell:α🌐'),
      'First bytes contain no native SSR request markup',
    );
    check(
      markup.includes('id="lifecycle-pending"'),
      'React did not deliver its genuine pending Suspense shell',
    );
    check(
      !markup.includes('id="lifecycle-deferred"'),
      'Deferred work completed before progressive bytes were observed',
    );
    operation.evidence.progressiveShell = byteEvidence(bytes);
    await publish();
  }

  /** @param {Open} operation */
  async function finish(operation) {
    for (;;) {
      const result = await bounded(
        `body completion ${operation.id}`,
        operation.reader.read(),
        timeoutMs,
      );
      if (result.done) break;
      operation.evidence.chunks.push(byteEvidence(Buffer.from(result.value)));
      check(
        operation.evidence.chunks.reduce(
          (size, chunk) => size + chunk.byteLength,
          0,
        ) <=
          1024 * 1024,
        'Unexpected lifecycle response size',
      );
    }
    const bytes = Buffer.concat(
      operation.evidence.chunks.map(chunk =>
        Buffer.from(chunk.base64, 'base64'),
      ),
    );
    operation.evidence.completedBody = byteEvidence(bytes);
    const markup = nativeMarkup(bytes.toString('utf8'));
    check(
      markup.includes('id="lifecycle-deferred"'),
      'Native deferred SSR markup is absent',
    );
    check(
      markup.includes(token + ':' + operation.id + ':deferred:α🌐'),
      'Deferred SSR lost its request-owned value',
    );
    check(
      !bytes.toString('utf8').includes('<!--$!-->'),
      'Native SSR returned an error boundary',
    );
    operation.reader.releaseLock();
    active.delete(operation);
    await publish();
  }

  /** @param {Open} operation */
  async function observeAbortDelivery(operation) {
    operation.evidence.abortReads = [];
    for (;;) {
      let result;
      try {
        result = await bounded(
          'request abort delivery',
          operation.reader.read(),
          timeoutMs,
        );
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        operation.evidence.abortReads.push({ error: error.message });
        if (error.message.startsWith('Worker lifecycle deadline exceeded:'))
          throw error;
        operation.evidence.abortDeliveryTerminal = 'error';
        return;
      }
      operation.evidence.abortReads.push({
        done: result.done,
        ...(result.value !== undefined
          ? { body: byteEvidence(Buffer.from(result.value)) }
          : {}),
      });
      if (result.done) {
        operation.evidence.abortDeliveryTerminal = 'eof';
        return;
      }
      check(
        operation.evidence.abortReads.reduce(
          (size, read) => size + (read.body?.byteLength ?? 0),
          0,
        ) <=
          1024 * 1024,
        'Unexpected native abort response size',
      );
    }
  }

  /** @param {Observation} observation @param {boolean} completed @param {string} dispatchForm */
  function assertSnapshots(observation, completed, dispatchForm) {
    equal(
      observation.mapAlreadyOwned,
      false,
      'Overlapping native requests share their loader Map',
    );
    for (const snapshot of observation.snapshots) {
      equal(
        snapshot.owner,
        observation.id,
        'Another request overwrote native loader state across an await',
      );
      equal(
        snapshot.binding,
        token,
        'The actual worker binding was lost across an await',
      );
      equal(
        snapshot.bindingsIdentity,
        true,
        'Worker options replaced the native bindings object',
      );
      equal(
        snapshot.contextIdentity,
        true,
        'Worker options replaced the native execution context',
      );
      equal(
        snapshot.executionContext,
        true,
        'The actual worker execution context is absent',
      );
      equal(snapshot.method, 'POST');
      equal(snapshot.requestHeader, observation.id);
      if (dispatchForm === 'request-handler') {
        equal(
          snapshot.nativeRequestHeader,
          observation.id,
          'Native SSR context lost its request header across an await',
        );
        equal(
          snapshot.nativeLoaderContextIdentity,
          true,
          'Native SSR context replaced its request loader Map',
        );
      }
    }
    const phases = new Set(
      observation.snapshots.map(snapshot => snapshot.phase),
    );
    for (const phase of [
      'before-setup-await',
      'after-setup-await',
      'before-deferred-await',
    ])
      check(
        phases.has(phase),
        `Request ${observation.id} did not observe ${phase}`,
      );
    if (completed)
      for (const phase of ['after-deferred-await', 'deferred-render'])
        check(
          phases.has(phase),
          `Request ${observation.id} did not observe ${phase}`,
        );
  }

  /** @param {Route} route @param {Observation} observation @param {boolean} completed */
  function assertSettled(route, observation, completed) {
    assertSnapshots(observation, completed, route.dispatchForm);
    equal(observation.producerStarts, 1);
    equal(
      observation.producerCleanups,
      1,
      'The actual active deferred producer did not clean up exactly once',
    );
    equal(
      observation.requestCleanups,
      1,
      'The native delivered request did not clean up exactly once',
    );
    equal(
      observation.waitUntilCompletions,
      1,
      'The actual execution context did not settle registered work',
    );
    equal(observation.producerResolutions, completed ? 1 : 0);
    if (completed) {
      equal(observation.requestSignalAborts, 0);
      equal(observation.sourceCancels, 0);
      equal(observation.sourceErrors, 0);
      equal(observation.sourceCompletions, 1);
      equal(observation.renderErrors, []);
    } else {
      check(
        observation.producerCancellationCalls >= 1,
        'Cancellation did not reach the actual active producer',
      );
      const signalSettledNativeReact =
        observation.requestSignalAborts === 1 &&
        (observation.sourceErrors > 0 ||
          (observation.renderErrors.length > 0 &&
            observation.sourceCompletions > 0));
      check(
        observation.sourceCancels > 0 || signalSettledNativeReact,
        'Cancellation did not reach the native render stream',
      );
    }
    if (route.dispatchForm === 'request-handler')
      equal(
        observation.nativeTerminals,
        [{ status: completed ? 'complete' : 'cancelled' }],
        'The native renderer did not emit exactly one matching terminal',
      );
  }

  try {
    for (const route of routeInputs) {
      /** @type {Form} */
      const form = {
        ...route,
        diagnostics: [],
        responses: [],
        observations: [],
      };
      evidence.dispatchForms.push(form);
      const pendingFirst = dispatch(route, form, 'overlap_a');
      const pendingSecond = dispatch(route, form, 'overlap_b');
      const beforeRelease = await observeUntil(
        route,
        form,
        records =>
          ['overlap_a', 'overlap_b'].every(id =>
            records.some(record => record.id === id),
          ),
        'both overlapping requests before setup release',
      );
      for (const observation of beforeRelease) {
        equal(observation.setupReleased, false);
        equal(observation.requestCleanups, 0);
      }
      await diagnostic(route, form, 'setup', pendingSecond.id);
      const second = await open(pendingSecond, route);
      await readShell(second);
      await diagnostic(route, form, 'setup', pendingFirst.id);
      const first = await open(pendingFirst, route);
      await readShell(first);
      const held = await diagnostic(route, form);
      for (const observation of held) {
        assertSnapshots(observation, false, route.dispatchForm);
        equal(observation.producerStarts, 1);
        equal(
          observation.deferredReleased,
          false,
          'Progressive bytes were credited after producer completion',
        );
        equal(
          observation.producerCleanups,
          0,
          'Deferred producer was cleaned up before streamed delivery',
        );
        equal(
          observation.requestCleanups,
          0,
          'Native request cleanup ran before deferred rendering completed',
        );
        equal(observation.nativeTerminals, []);
      }
      await diagnostic(route, form, 'deferred', second.id);
      await finish(second);
      await observeUntil(
        route,
        form,
        records =>
          records.find(record => record.id === second.id)?.requestCleanups ===
          1,
        'second delivered response cleanup',
      );
      const stillHeld = (await diagnostic(route, form)).find(
        record => record.id === first.id,
      );
      assert(stillHeld);
      equal(
        stillHeld.producerCleanups,
        0,
        'One request cleaned up another still-pending producer',
      );
      equal(
        stillHeld.requestCleanups,
        0,
        'One request cleaned up another still-pending request',
      );
      await diagnostic(route, form, 'deferred', first.id);
      await finish(first);
      const completed = await observeUntil(
        route,
        form,
        records =>
          records
            .filter(record => record.id.startsWith('overlap_'))
            .every(
              record =>
                record.requestCleanups === 1 &&
                record.waitUntilCompletions === 1,
            ),
        'overlap cleanup',
      );
      for (const observation of completed)
        assertSettled(route, observation, true);
      /** @param {string} id */
      const completionSequence = id => {
        const event = completed
          .find(record => record.id === id)
          ?.events.find(event => event.type === 'producer-resolved');
        assert(event, `Missing producer resolution for ${id}`);
        return event.sequence;
      };
      check(
        completionSequence(second.id) < completionSequence(first.id),
        'Deferred overlap did not preserve controlled completion order',
      );
      for (const operation of [first, second]) {
        assert(operation.evidence.completedBody);
        const other = operation === first ? second : first;
        check(
          !nativeMarkup(operation.evidence.completedBody.text).includes(
            token + ':' + other.id + ':',
          ),
          'Native SSR bytes contain another overlapping request value',
        );
      }

      for (const cancellation of ['request-abort', 'body-cancel']) {
        const pendingOperation = dispatch(route, form, cancellation);
        await observeUntil(
          route,
          form,
          records => records.some(record => record.id === pendingOperation.id),
          `${cancellation} request entry`,
        );
        await diagnostic(route, form, 'setup', pendingOperation.id);
        const operation = await open(pendingOperation, route);
        await readShell(operation);
        const before = (await diagnostic(route, form)).find(
          record => record.id === operation.id,
        );
        assert(before);
        equal(before.producerCleanups, 0);
        equal(before.requestCleanups, 0);
        equal(before.producerResolutions, 0);
        operation.evidence.cancellation = cancellation;
        if (cancellation === 'request-abort') {
          operation.controller.abort(
            new Error('Controlled real workerd request abort'),
          );
          await observeAbortDelivery(operation);
        } else {
          await bounded(
            'native response body cancellation',
            operation.reader.cancel(
              'Controlled real workerd body cancellation',
            ),
            timeoutMs,
          );
        }
        const records = await observeUntil(
          route,
          form,
          records => {
            const observation = records.find(
              record => record.id === operation.id,
            );
            return (
              observation?.requestCleanups === 1 &&
              observation.producerCleanups === 1 &&
              observation.waitUntilCompletions === 1
            );
          },
          `${cancellation} reaching the active workerd producer and cleanup`,
        );
        const observation = records.find(record => record.id === operation.id);
        assert(observation);
        assertSettled(route, observation, false);
        equal(
          observation.deferredReleased,
          false,
          'Abort only completed an already-released producer',
        );
        if (cancellation === 'request-abort')
          equal(
            observation.requestSignalAborts,
            1,
            'The host AbortController never reached the actual workerd Request.signal',
          );
        else
          equal(
            observation.sourceCancels,
            1,
            'Body cancellation never reached the actual native React source',
          );
        operation.reader.releaseLock();
        active.delete(operation);
        await publish();
      }
      form.observations = await diagnostic(route, form);
      equal(form.observations.length, 4);
      for (const observation of form.observations)
        assertSettled(
          route,
          observation,
          observation.id.startsWith('overlap_'),
        );
    }
    evidence.status = 'passed';
    await publish();
    return evidence;
  } catch (error) {
    evidence.status = 'failed';
    const cause = error instanceof Error ? error : new Error(String(error));
    evidence.failure = { name: cause.name, message: cause.message };
    Object.assign(cause, { workerLifecycleEvidence: evidence });
    await publish();
    throw cause;
  } finally {
    for (const operation of active) {
      operation.controller.abort(
        new Error('Worker lifecycle helper ownership cleanup'),
      );
      if (operation.reader !== undefined) {
        try {
          await bounded(
            'owned response cleanup',
            operation.reader.cancel(
              'Worker lifecycle helper ownership cleanup',
            ),
            timeoutMs,
          );
        } catch (error) {
          operation.evidence.ownershipCleanupError =
            error instanceof Error ? error.message : String(error);
        }
        try {
          operation.reader.releaseLock();
        } catch {}
      } else {
        // The parent owns provider disposal, including any still-pending response.
        operation.evidence.ownershipCleanup =
          'request-aborted-parent-disposes-provider';
      }
    }
  }
}
