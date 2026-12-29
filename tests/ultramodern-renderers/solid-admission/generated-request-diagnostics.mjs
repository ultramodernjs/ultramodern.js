/**
 * @typedef {{url(): string, method(): string, resourceType(): string, failure(): {errorText:string} | null | undefined}} ObservedRequest
 * @typedef {{request(): ObservedRequest, headers(): Record<string,string>, status():number}} ObservedResponse
 * @typedef {{on(name:'request'|'requestfinished'|'requestfailed', listener:(request:ObservedRequest)=>void):void, on(name:'response', listener:(response:ObservedResponse)=>void):void}} RequestPage
 * @typedef {{id:number, startedAtMs:number, startedPhase:string, responseAtMs?:number, responseStatus?:number|undefined, responseHeaders?:Record<string,string>|undefined}} Owner
 * @typedef {{status?:number, headers?:Record<string,string>, failure?:string|undefined}} Details
 * @typedef {'request'|'response'|'finished'|'failed'} Kind
 * @typedef {Owner & Details & {page:string,phase:string,kind:Kind,timeMs:number,method:string,type:string,url:string}} RequestEvent
 */
/** Observe browser traffic without changing requests or application lifecycles. */
export function createRequestDiagnostics({
  limit = 128,
  abnormalLimit = 32,
  now = () => performance.now(),
} = {}) {
  const started = now();
  /** @type {WeakMap<ObservedRequest,Owner>} */
  const requests = new WeakMap();
  /** @type {RequestEvent[]} */
  const events = [];
  /** @type {RequestEvent[]} */
  const abnormal = [];
  let sequence = 0;
  let dropped = 0;
  let droppedAbnormal = 0;
  let phase = 'startup';

  /**
   * @param {string} page
   * @param {Kind} kind
   * @param {ObservedRequest} request
   * @param {Details} details
   */
  function record(page, kind, request, details = {}) {
    const timeMs = Math.round(now() - started);
    let owner = requests.get(request);
    if (owner === undefined) {
      owner = { id: ++sequence, startedAtMs: timeMs, startedPhase: phase };
      requests.set(request, owner);
    }
    if (kind === 'response') {
      owner.responseAtMs = timeMs;
      owner.responseStatus = details.status;
      owner.responseHeaders = details.headers;
    }
    const event = {
      ...owner,
      page,
      phase,
      kind,
      timeMs,
      method: request.method(),
      type: request.resourceType(),
      url: request.url().slice(0, 2048),
      ...details,
    };
    events.push(event);
    if (events.length > limit) {
      events.shift();
      dropped++;
    }
    // Keep the first abnormal outcomes independently of subsequent traffic.
    if (
      kind === 'failed' ||
      (details.status !== undefined && details.status >= 400)
    ) {
      if (abnormal.length < abnormalLimit) abnormal.push(event);
      else droppedAbnormal++;
    }
  }

  return {
    /** @param {string} value */
    phase(value) {
      phase = value;
    },
    /**
     * @param {RequestPage} page
     * @param {string} label
     */
    attach(page, label) {
      page.on('request', request => record(label, 'request', request));
      page.on('response', response => {
        const headers = response.headers();
        record(label, 'response', response.request(), {
          status: response.status(),
          headers: Object.fromEntries(
            ['content-type', 'content-length', 'transfer-encoding'].flatMap(
              name =>
                headers[name] === undefined
                  ? []
                  : [[name, headers[name].slice(0, 256)]],
            ),
          ),
        });
      });
      page.on('requestfinished', request => record(label, 'finished', request));
      page.on('requestfailed', request =>
        record(label, 'failed', request, {
          failure: request.failure()?.errorText.slice(0, 512),
        }),
      );
    },
    snapshot() {
      return {
        dropped,
        events: events.map(event => structuredClone(event)),
        droppedAbnormal,
        abnormal: abnormal.map(event => structuredClone(event)),
      };
    },
  };
}
