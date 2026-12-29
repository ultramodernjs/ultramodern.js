/**
 * @typedef {{requestId:string,timestamp:number}} Timing
 * @typedef {{status:number, protocol?:string|undefined, fromServiceWorker?:boolean|undefined, fromDiskCache?:boolean|undefined, connectionReused?:boolean|undefined}} ResponseFacts
 * @typedef {{errorText:string,canceled?:boolean|undefined,blockedReason?:string|undefined,corsErrorStatus?:{corsError:string,failedParameter:string}|undefined,type?:string|undefined}} Failure
 * @typedef {{
 * on(name:'Network.requestWillBeSent', listener:(event:Timing & {request:{url:string}})=>void):void,
 * on(name:'Network.responseReceived', listener:(event:Timing & {response:ResponseFacts & {headers:Record<string,unknown>}})=>void):void,
 * on(name:'Network.dataReceived', listener:(event:Timing & {dataLength:number,encodedDataLength:number})=>void):void,
 * on(name:'Network.loadingFailed', listener:(event:Timing & Failure)=>void):void,
 * on(name:'Network.loadingFinished', listener:(event:Timing & {encodedDataLength:number})=>void):void,
 * send(command:'Network.enable'):Promise<unknown>
 * }} NetworkSession
 * @typedef {{requestId:string,url:string,started:number,chunks:number,dataLength:number,encodedDataLength:number,lastDataAt?:number,response?:ResponseFacts & {at:number,headers:Record<string,string>},failure?:Failure & {at:number},finished?:{at:number,encodedDataLength:number}}} Evidence
 * @typedef {{requestId:string,terminal:true}|{requestId:string,timedOut:true}} Terminal
 * @typedef {{trueEof:boolean,chunks:number,bytes:number,status:number,contentType:string|null,elapsedMs:number}} Facts
 * @typedef {Facts & {wireLines:string[]}} Wire
 * @typedef {Facts & {wireFrameKeys?:string[][],frameTypes?:string[],completeFrames?:number,frameError?:string|undefined}} Transport
 * @typedef {{on(name:'requestfailed', listener:(request:{url():string,failure():{errorText:string}|null})=>void):void, goto(url:string, options:{waitUntil:'domcontentloaded',timeout:number}):Promise<unknown>,evaluate(fn:()=>Promise<Wire>):Promise<Wire>}} ProbePage
 */
/** Passive Network events only: never enable Fetch interception or read bodies.
 * @template {{context():{newCDPSession(target:P):Promise<NetworkSession>}}} P
 * @param {P} page
 */
export async function observeDeferredLoaderNetwork(page) {
  const session = await page.context().newCDPSession(page);
  /** @type {Map<string,Evidence>} */
  const requests = new Map();
  /** @type {Set<(id:string)=>void>} */
  const terminalListeners = new Set();
  let dropped = 0;
  session.on('Network.requestWillBeSent', event => {
    const url = new URL(event.request.url);
    if (
      url.searchParams.get('case') !== 'deferred' ||
      !url.searchParams.has('__loader')
    )
      return;
    if (requests.size === 16 && !requests.has(event.requestId)) {
      const oldest = requests.keys().next();
      if (oldest.done !== true) requests.delete(oldest.value);
      dropped++;
    }
    requests.set(event.requestId, {
      requestId: event.requestId,
      url: event.request.url.slice(0, 2048),
      started: event.timestamp,
      chunks: 0,
      dataLength: 0,
      encodedDataLength: 0,
    });
  });
  session.on('Network.responseReceived', event => {
    const request = requests.get(event.requestId);
    if (request === undefined) return;
    const { response } = event;
    /** @type {Record<string,string>} */
    const headers = {};
    for (const [name, value] of Object.entries(response.headers)) {
      if (
        [
          'content-type',
          'content-length',
          'transfer-encoding',
          'content-encoding',
        ].includes(name.toLowerCase())
      )
        headers[name.toLowerCase()] = String(value).slice(0, 256);
    }
    request.response = {
      at: event.timestamp,
      status: response.status,
      protocol: response.protocol,
      fromServiceWorker: response.fromServiceWorker,
      fromDiskCache: response.fromDiskCache,
      connectionReused: response.connectionReused,
      headers,
    };
  });
  session.on('Network.dataReceived', event => {
    const request = requests.get(event.requestId);
    if (request === undefined) return;
    request.chunks++;
    request.dataLength += event.dataLength;
    request.encodedDataLength += event.encodedDataLength;
    request.lastDataAt = event.timestamp;
  });
  session.on('Network.loadingFailed', event => {
    const request = requests.get(event.requestId);
    if (request === undefined) return;
    request.failure = {
      at: event.timestamp,
      errorText: event.errorText,
      canceled: event.canceled,
      blockedReason: event.blockedReason,
      corsErrorStatus: event.corsErrorStatus,
      type: event.type,
    };
    for (const notify of terminalListeners) notify(event.requestId);
  });
  session.on('Network.loadingFinished', event => {
    const request = requests.get(event.requestId);
    if (request !== undefined) {
      request.finished = {
        at: event.timestamp,
        encodedDataLength: event.encodedDataLength,
      };
      for (const notify of terminalListeners) notify(event.requestId);
    }
  });
  await session.send('Network.enable');
  // The session belongs to this page and closes with its owning browser.
  return {
    /** @returns {Promise<Terminal | {missing:true}>} */
    waitForTerminal(timeoutMs = 1500) {
      const request = [...requests.values()].at(-1);
      if (request === undefined) return Promise.resolve({ missing: true });
      if (request.failure !== undefined || request.finished !== undefined)
        return Promise.resolve({
          requestId: request.requestId,
          terminal: true,
        });
      return new Promise(resolve => {
        /** @param {Terminal} result */
        const finish = result => {
          clearTimeout(timer);
          terminalListeners.delete(notify);
          resolve(result);
        };
        /** @param {string} requestId */
        const notify = requestId => {
          if (requestId === request.requestId)
            finish({ requestId, terminal: true });
        };
        const timer = setTimeout(
          () => finish({ requestId: request.requestId, timedOut: true }),
          timeoutMs,
        );
        terminalListeners.add(notify);
      });
    },
    snapshot: () => ({
      dropped,
      requests: structuredClone([...requests.values()]),
    }),
  };
}

/** Diagnostic only: real TCP/Chromium loader consumption without app scripts.
 * @template {ProbePage & {context():{newCDPSession(target:P):Promise<NetworkSession>}}} P
 * @param {{newContext(options:{javaScriptEnabled:false}):Promise<{newPage():Promise<P>,close():Promise<void>}>}} browser
 * @param {string} origin
 * @param {{evaluationTimeoutMs?:number,terminalTimeoutMs?:number,decodeFrame?:(line:string)=>{type:string}}} [options]
 */
export async function probeRawDeferredLoader(
  browser,
  origin,
  { evaluationTimeoutMs = 12000, terminalTimeoutMs = 1500, decodeFrame } = {},
) {
  const context = await browser.newContext({ javaScriptEnabled: false });
  /** @type {Promise<void>|undefined} */
  let closing;
  const close = () => (closing ??= context.close());
  /** @type {{url:string,error:string|undefined}[]} */
  const failures = [];
  let result;
  try {
    const page = await context.newPage();
    const network = await observeDeferredLoaderNetwork(page);
    page.on('requestfailed', request =>
      failures.push({
        url: request.url(),
        error: request.failure()?.errorText,
      }),
    );
    // A same-origin ordinary SSR document gives fetch its real browser origin;
    // disabling page JavaScript prevents entry, hydration and router activation.
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 15000 });
    /** @type {Wire | {error:string}} */
    let outcome;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    try {
      outcome = await Promise.race([
        page.evaluate(async () => {
          const started = performance.now();
          const response = await fetch(
            '/?case=deferred&__loader=index_page&__ssrDirect=true',
            { signal: AbortSignal.timeout(10000) },
          );
          const bodyStream = response.body;
          if (bodyStream === null)
            throw new Error('Raw loader response has no body');
          const reader = bodyStream.getReader();
          const decoder = new TextDecoder();
          let body = '';
          let chunks = 0;
          let bytes = 0;
          for (;;) {
            const item = await reader.read();
            if (item.done) break;
            chunks++;
            bytes += item.value.byteLength;
            if (bytes > 65536)
              throw new Error('Raw loader diagnostic exceeded 64 KiB');
            body += decoder.decode(item.value, { stream: true });
          }
          body += decoder.decode();
          const facts = {
            status: response.status,
            contentType: response.headers.get('content-type'),
            elapsedMs: Math.round(performance.now() - started),
            trueEof: true,
            chunks,
            bytes,
          };
          return { ...facts, wireLines: body.trim().split('\n') };
        }),
        /** @type {Promise<never>} */
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Raw loader diagnostic evaluation timed out'));
            // Closing this owned context interrupts a hung renderer/evaluation.
            // The same close Promise is awaited in the outer finally.
            void close();
          }, evaluationTimeoutMs);
        }),
      ]);
    } catch (error) {
      // Preserve the original acceptance failure and report this independent
      // diagnostic outcome; no application errors are filtered or accepted.
      outcome = { error: String(error).slice(0, 2048) };
    } finally {
      clearTimeout(timer);
    }
    /** @type {Transport | {error:string}} */
    let transport;
    if ('wireLines' in outcome) {
      const { wireLines, ...facts } = outcome;
      transport = facts;
      try {
        transport.wireFrameKeys = wireLines.map(line =>
          Object.keys(JSON.parse(line)),
        );
        if (decodeFrame !== undefined) {
          const frames = wireLines.map(decodeFrame);
          transport.frameTypes = frames.map(frame => frame.type);
          transport.completeFrames = frames.filter(
            frame => frame.type === 'complete',
          ).length;
        }
      } catch (error) {
        transport.frameError = String(error).slice(0, 2048);
      }
    } else transport = outcome;
    const terminal = await network.waitForTerminal(terminalTimeoutMs);
    result = {
      transport,
      terminal,
      failures: structuredClone(failures),
      network: network.snapshot(),
    };
  } finally {
    await close();
  }
  // Keep cleanup-caused failures distinct from the same pre-close boundary as
  // the CDP snapshot; never let a live array mutate the transport evidence.
  return { ...result, cleanupFailures: failures.slice(result.failures.length) };
}
