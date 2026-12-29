import { BrowserSmokeError } from './contract.mjs';
import { joinUrl, waitForTarget } from './http-validate.mjs';
import { assertLocalTargetPorts } from './targets.mjs';

/**
 * @typedef {import('./http-validate.mjs').FetchImpl} FetchImpl
 * @typedef {import('./http-validate.mjs').ReadyTarget & Omit<Parameters<StartServer>[0], 'port'> & {port?:number,app:{kind:string},routes:{distributedSsr?:string,effectReadiness?:string}}} Target
 * @typedef {typeof import('./bootstrap.mjs').startServer} StartServer
 * @typedef {ReturnType<StartServer>} Server
 * @typedef {{options:import('./bootstrap.mjs').StartOptions & {retryDelayMs?:number,timeoutMs?:number},servers:Server[],serversByAppId:Map<string,Server>,startServerImpl:StartServer}} NodeContext
 * @typedef {{fetchImpl:FetchImpl,shell:Target,verticals:Target[]}} Probe
 */

/**
 * @param {string} url
 * @param {FetchImpl} fetchImpl
 * @param {RequestInit} [init]
 */
async function fetchOk(url, fetchImpl, init) {
  try {
    const response = await fetchImpl(url, init);
    return { ok: response.ok, response };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      ok: false,
    };
  }
}

/**
 * @param {string} html
 * @param {string} appId
 * @param {string} status
 */
function boundaryStatus(html, appId, status) {
  return [...html.matchAll(/<[a-z][^>]*data-modern-distributed-ssr-[^>]+>/giu)]
    .map(match => match[0])
    .some(
      tag =>
        tag.includes(`data-modern-distributed-ssr-boundary="${appId}::`) &&
        tag.includes(`data-modern-distributed-ssr-status="${status}"`),
    );
}

/** @param {Probe & NodeContext} input */
async function validateNodeFailureIsolation({
  fetchImpl,
  options,
  servers,
  serversByAppId,
  shell,
  startServerImpl,
  verticals,
}) {
  assertLocalTargetPorts(verticals);
  const assertions = [];
  for (const [index, target] of verticals.entries()) {
    const unrelated = verticals[(index + 1) % verticals.length];
    if (unrelated === undefined) {
      throw new BrowserSmokeError(
        'failure isolation requires an unrelated MicroVertical',
      );
    }
    const server = serversByAppId.get(target.app.id);
    if (server === undefined) {
      throw new BrowserSmokeError(
        `Node failure isolation has no owned server for ${target.app.id}`,
      );
    }
    await server.stop();
    serversByAppId.delete(target.app.id);
    const serverIndex = servers.indexOf(server);
    if (serverIndex !== -1) {
      servers.splice(serverIndex, 1);
    }

    const unavailable = await fetchOk(
      joinUrl(target.baseUrl, target.routes.mfManifest),
      fetchImpl,
    );
    const shellDuringFailure = await fetchOk(
      joinUrl(shell.baseUrl, shell.routes.ssr),
      fetchImpl,
    );
    const unrelatedDuringFailure = await fetchOk(
      joinUrl(
        unrelated.baseUrl,
        unrelated.routes.effectReadiness ?? unrelated.routes.ssr,
      ),
      fetchImpl,
    );

    const restarted = startServerImpl(target, options);
    servers.push(restarted);
    serversByAppId.set(target.app.id, restarted);
    await waitForTarget(target, {
      fetchImpl,
      requireManifest: true,
      ...(options.retryDelayMs !== undefined
        ? { retryDelayMs: options.retryDelayMs }
        : {}),
      serverExit: restarted.exited,
      serverLogPath: restarted.logPath,
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    });
    const recovered = await fetchOk(
      joinUrl(target.baseUrl, target.routes.mfManifest),
      fetchImpl,
    );
    const shellAfterRecovery = await fetchOk(
      joinUrl(shell.baseUrl, shell.routes.ssr),
      fetchImpl,
    );
    assertions.push({
      appId: target.app.id,
      outageError: unavailable.error,
      shellHealthyDuringFailure: shellDuringFailure.ok,
      unrelatedAppId: unrelated.app.id,
      unrelatedHealthyDuringFailure: unrelatedDuringFailure.ok,
      recovered: recovered.ok,
      shellHealthyAfterRecovery: shellAfterRecovery.ok,
      status:
        !unavailable.ok &&
        shellDuringFailure.ok &&
        unrelatedDuringFailure.ok &&
        recovered.ok &&
        shellAfterRecovery.ok
          ? 'pass'
          : 'fail',
      type: 'failure-isolation',
    });
  }
  return assertions;
}

/** @param {Target} shell
 * @param {string} appId
 * @param {boolean} failed
 * @param {FetchImpl} fetchImpl */
async function setWorkerdBindingFailure(shell, appId, failed, fetchImpl) {
  const response = await fetchImpl(
    joinUrl(shell.baseUrl, '/_ultramodern-proof/service-binding-fault'),
    {
      body: JSON.stringify({ appId, failed }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    },
  );
  if (!response.ok) {
    throw new BrowserSmokeError(
      `workerd failure control returned HTTP ${response.status} for ${appId}`,
    );
  }
}

/** @param {Probe} input */
async function validateWorkerdFailureIsolation({
  fetchImpl,
  shell,
  verticals,
}) {
  const assertions = [];
  for (const [index, target] of verticals.entries()) {
    const unrelated = verticals[(index + 1) % verticals.length];
    if (unrelated === undefined) {
      throw new BrowserSmokeError(
        'failure isolation requires an unrelated MicroVertical',
      );
    }
    await setWorkerdBindingFailure(shell, target.app.id, true, fetchImpl);
    let failureHtml = '';
    let shellDuringFailure;
    let unrelatedDuringFailure;
    try {
      shellDuringFailure = await fetchOk(
        joinUrl(shell.baseUrl, shell.routes.distributedSsr ?? shell.routes.ssr),
        fetchImpl,
      );
      if (shellDuringFailure.response !== undefined) {
        failureHtml = await shellDuringFailure.response.text();
      }
      unrelatedDuringFailure = await fetchOk(
        joinUrl(
          unrelated.baseUrl,
          unrelated.routes.effectReadiness ?? unrelated.routes.ssr,
        ),
        fetchImpl,
      );
    } finally {
      await setWorkerdBindingFailure(shell, target.app.id, false, fetchImpl);
    }

    const recoveredResponse = await fetchImpl(
      joinUrl(shell.baseUrl, shell.routes.distributedSsr ?? shell.routes.ssr),
    );
    const recoveredHtml = await recoveredResponse.text();
    const degradedTarget = boundaryStatus(
      failureHtml,
      target.app.id,
      'degraded',
    );
    const unrelatedReady = boundaryStatus(
      failureHtml,
      unrelated.app.id,
      'ready',
    );
    const recovered = boundaryStatus(recoveredHtml, target.app.id, 'ready');
    assertions.push({
      appId: target.app.id,
      degradedTarget,
      recovered,
      shellHealthyDuringFailure: shellDuringFailure?.ok === true,
      unrelatedAppId: unrelated.app.id,
      unrelatedBoundaryReady: unrelatedReady,
      unrelatedHealthyDuringFailure: unrelatedDuringFailure?.ok === true,
      status:
        shellDuringFailure?.ok === true &&
        degradedTarget &&
        unrelatedReady &&
        unrelatedDuringFailure?.ok === true &&
        recoveredResponse.ok &&
        recovered
          ? 'pass'
          : 'fail',
      type: 'failure-isolation',
    });
  }
  return assertions;
}

/** @param {NodeContext & {fetchImpl?:FetchImpl,platform?:string|undefined,targets:Target[]}} input */
async function validateFailureIsolation({
  fetchImpl = fetch,
  options,
  platform,
  servers,
  serversByAppId,
  startServerImpl,
  targets,
}) {
  const shell = targets.find(target => target.app.kind === 'shell');
  const verticals = targets.filter(target => target.app.kind === 'vertical');
  if (shell === undefined || verticals.length < 2) {
    throw new BrowserSmokeError(
      'failure isolation requires one shell and at least two MicroVerticals',
    );
  }
  return platform === 'workerd'
    ? validateWorkerdFailureIsolation({ fetchImpl, shell, verticals })
    : validateNodeFailureIsolation({
        fetchImpl,
        options,
        servers,
        serversByAppId,
        shell,
        startServerImpl,
        verticals,
      });
}

export { validateFailureIsolation };
