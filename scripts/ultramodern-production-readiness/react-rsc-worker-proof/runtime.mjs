import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256 } from './contract.mjs';

const processSnapshot = () =>
  execFileSync(
    '/bin/ps',
    ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'uid=', '-o', 'stat='],
    {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    },
  );

/** @typedef {{pid:number,pgid:number,uid:number,state:string,live:boolean}} ProcessMember */
/** @param {number} groupId
 * @param {{snapshotImpl?:()=>unknown,effectiveUid?:number,observerPid?:number}} [options]
 */
export function inspectOwnedProcessGroup(
  groupId,
  {
    snapshotImpl = processSnapshot,
    effectiveUid = process.geteuid?.(),
    observerPid = process.pid,
  } = {},
) {
  assert(Number.isSafeInteger(groupId) && groupId > 1);
  assert(
    typeof effectiveUid === 'number' &&
      Number.isSafeInteger(effectiveUid) &&
      effectiveUid >= 0 &&
      effectiveUid <= 0xffff_ffff,
  );
  const inspectedAt = new Date().toISOString();
  const output = snapshotImpl();
  assert(
    typeof output === 'string' && output.endsWith('\n'),
    'Owned process inspection must return a complete snapshot',
  );
  /** @type {Map<number,ProcessMember>} */
  const processes = new Map();
  for (const line of output.trim().split('\n')) {
    const fields = line.trim().split(/\s+/u);
    assert.equal(fields.length, 4, 'Invalid owned process inspection row');
    assert(
      fields.slice(0, 2).every(field => /^\d+$/u.test(field)),
      'Invalid owned process inspection identifier',
    );
    const pid = Number(fields[0]);
    const pgid = Number(fields[1]);
    assert(
      [pid, pgid].every(
        value =>
          Number.isSafeInteger(value) && value >= 0 && value <= 0x7fff_ffff,
      ),
      'Invalid owned process inspection identifier',
    );
    assert(
      fields[2] !== undefined &&
        /^-?(?:0|[1-9]\d*)$/u.test(fields[2]) &&
        fields[2] !== '-0',
      'Invalid owned process inspection UID',
    );
    const printedUid = Number(fields[2]);
    assert(
      Number.isSafeInteger(printedUid) &&
        printedUid >= -0x8000_0000 &&
        printedUid <= 0xffff_ffff,
      'Invalid owned process inspection UID',
    );
    // Darwin ps prints its unsigned 32-bit uid_t using a signed format.
    const uid = printedUid < 0 ? printedUid + 0x1_0000_0000 : printedUid;
    // Darwin reports `?` when task state cannot be read during inspection.
    // That is potentially live, never evidence authorizing a cleanup skip.
    assert(
      fields[3] !== undefined &&
        /^[?DHIRSTUWXZtx][A-Za-z+<>-]*$/u.test(fields[3]),
      `Invalid owned process inspection state: ${JSON.stringify({
        pid,
        pgid,
        uid,
        state: fields[3],
      })}`,
    );
    assert(!processes.has(pid), 'Duplicate owned process inspection row');
    processes.set(pid, {
      pid,
      pgid,
      uid,
      state: fields[3],
      // A Linux exited leader can still have live threads (the `l` flag).
      live:
        !['Z', 'X', 'x'].includes(fields[3].charAt(0)) ||
        fields[3].includes('l'),
    });
  }
  assert.equal(
    processes.get(observerPid)?.uid,
    effectiveUid,
    'Owned process inspection must include its actual observer',
  );
  const members = [...processes.values()]
    .filter(member => member.pgid === groupId)
    .sort((left, right) => left.pid - right.pid);
  const snapshot = {
    groupId,
    effectiveUid,
    inspectedAt,
    processCount: processes.size,
    members,
    liveMemberCount: members.filter(member => member.live).length,
  };
  if (members.some(member => member.uid !== effectiveUid)) {
    const error = new Error('Owned process group contains a foreign member');
    throw Object.assign(error, { membership: { before: snapshot } });
  }
  return snapshot;
}

/** @param {number} groupId @param {NonNullable<Parameters<typeof inspectOwnedProcessGroup>[1]> & {killImpl?:(pid:number,signal:NodeJS.Signals)=>unknown}} [options] */
export async function retireOwnedProcessGroup(
  groupId,
  { killImpl = process.kill, ...inspectionOptions } = {},
) {
  const before = inspectOwnedProcessGroup(groupId, inspectionOptions);
  if (before.members.some(member => member.pid === groupId && member.live)) {
    const error = new Error('Closed owned process group has a live leader');
    throw Object.assign(error, { membership: { before } });
  }
  if (before.liveMemberCount === 0) return { before, signaled: false };
  let signalResult = 'delivered';
  try {
    killImpl(-groupId, 'SIGKILL');
  } catch (error) {
    if (typeof error !== 'object' || error === null) throw error;
    if (!('code' in error) || error.code !== 'ESRCH') {
      Object.assign(error, {
        membership: { before },
        cleanupSignal: 'SIGKILL',
      });
      throw error;
    }
    signalResult = 'absent';
  }
  const deadline = performance.now() + 2000;
  let observationCount = 0;
  for (;;) {
    let after;
    try {
      after = inspectOwnedProcessGroup(groupId, inspectionOptions);
    } catch (error) {
      if (typeof error !== 'object' || error === null) throw error;
      const prior = 'membership' in error ? error.membership : undefined;
      const observed =
        typeof prior === 'object' && prior !== null && 'before' in prior
          ? prior.before
          : undefined;
      throw Object.assign(error, {
        membership: {
          before,
          ...(observed !== undefined ? { after: observed } : {}),
        },
      });
    }
    observationCount += 1;
    const retirement = {
      before,
      after,
      signaled: signalResult === 'delivered',
      signalResult,
      observationCount,
    };
    if (after.members.some(member => member.pid === groupId && member.live)) {
      const error = new Error('Retired owned process group has a live leader');
      throw Object.assign(error, { membership: retirement });
    }
    if (after.liveMemberCount === 0) return retirement;
    if (performance.now() >= deadline) {
      const error = new Error(
        'Owned process group still contains live members',
      );
      throw Object.assign(error, { membership: retirement });
    }
    await delay(25);
  }
}

/** @typedef {{method:string|undefined,path:string|undefined,tree:string|string[]|null,action:string|string[]|null,requestByteLength:number,requestSha256:string,status?:number,contentType?:string|null}} BridgeRecord */
/** @param {{dispatchFetch:(url:string,options:{method:string|undefined,headers:http.IncomingHttpHeaders,body?:Buffer,signal:AbortSignal,redirect:'manual'})=>Promise<Pick<Response,'status'|'statusText'|'headers'|'body'>>}} runtime
 * @param {string} workerName
 * @param {{port?:unknown}} [options]
 */
export async function startBridge(runtime, workerName, { port = 0 } = {}) {
  assert(
    typeof port === 'number' &&
      Number.isSafeInteger(port) &&
      port >= 0 &&
      port <= 65535,
  );
  /** @type {(BridgeRecord|{bridgeError:string})[]} */
  const evidence = [];
  const server = http.createServer(async (incoming, outgoing) => {
    const controller = new AbortController();
    incoming.once('aborted', () => controller.abort());
    outgoing.once('close', () => {
      if (!outgoing.writableEnded) controller.abort();
    });
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      /** @type {BridgeRecord} */
      const record = {
        method: incoming.method,
        path: incoming.url,
        tree: incoming.headers['x-rsc-tree'] ?? null,
        action: incoming.headers['x-rsc-action'] ?? null,
        requestByteLength: body.length,
        requestSha256: sha256(body),
      };
      evidence.push(record);
      const response = await runtime.dispatchFetch(
        `https://${workerName}.invalid${incoming.url ?? '/'}`,
        {
          method: incoming.method,
          headers: incoming.headers,
          ...(body.length > 0 ? { body } : {}),
          signal: controller.signal,
          // The browser must receive redirects and update its own URL.
          redirect: 'manual',
        },
      );
      record.status = response.status;
      record.contentType = response.headers.get('content-type');
      outgoing.statusCode = response.status;
      outgoing.statusMessage = response.statusText;
      response.headers.forEach((value, key) => {
        if (key !== 'set-cookie') outgoing.setHeader(key, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) outgoing.setHeader('set-cookie', cookies);
      if (response.body !== null) {
        await response.body.pipeTo(Writable.toWeb(outgoing), {
          signal: controller.signal,
        });
      } else {
        outgoing.end();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      evidence.push({
        bridgeError: error instanceof Error ? error.message : String(error),
      });
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end('workerd proof bridge failed');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  return {
    url: `http://127.0.0.1:${address.port}`,
    evidence,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close(error =>
          error !== undefined ? reject(error) : resolve(undefined),
        ),
      );
    },
  };
}

// Qualify this fixture's serialized SSR markup without decoding Flight.
/** @param {string} html */
export function assertNativeSsrHtml(html) {
  /** @param {string} opening */
  const attributes = opening =>
    new Map(
      [
        ...opening.matchAll(
          /\s([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`=]+)))?/gu,
        ),
      ].map(match => {
        assert(match[1] !== undefined);
        return [match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? ''];
      }),
    );
  /** @typedef {{boundary:string,segment:string,offset:number}} Completion */
  /** @type {(Completion|{boundary:string,failed:true,offset:number})[]} */
  const instructions = [];
  /** @type {[number,number][]} */
  const inertRanges = [];
  let markup = html.replace(
    /<(script|style|textarea|title)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/giu,
    (element, /** @type {string} */ tag, /** @type {number} */ offset) => {
      if (tag.toLowerCase() === 'script') {
        const opening = /^<script\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/iu.exec(
          element,
        )?.[0];
        assert(opening !== undefined);
        const attrs = attributes(opening);
        const type = attrs.get('type')?.toLowerCase() ?? '';
        if (
          attrs.has('src') ||
          !['', 'text/javascript', 'application/javascript'].includes(type)
        ) {
          return ' '.repeat(element.length);
        }
        const script = element
          .slice(opening.length)
          .replace(/<\/script\s*>$/iu, '');
        // Fizz emits a direct call, optionally after defining its completion helper.
        // Mask literals and comments before checking that the call is top-level.
        const call = /(?:^|[;}])\s*(\$R[CX]\([\s\S]*\))\s*;?\s*$/u.exec(script);
        if (call?.[1] !== undefined) {
          const callIndex = script.indexOf(call[1], call.index);
          const code = script.replace(
            /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu,
            value => ' '.repeat(value.length),
          );
          const depth = { '(': 0, '[': 0, '{': 0 };
          for (const character of code.slice(0, callIndex)) {
            if (character === '(' || character === '[' || character === '{')
              depth[character] += 1;
            else if (character === ')') depth['('] -= 1;
            else if (character === ']') depth['['] -= 1;
            else if (character === '}') depth['{'] -= 1;
          }
          if (
            code.slice(callIndex, callIndex + 3) === call[1].slice(0, 3) &&
            Object.values(depth).every(value => value === 0)
          ) {
            const complete =
              /^\$RC\(\s*(["'])([\w.-]*B:[\da-z]+)\1\s*,\s*(["'])([\w.-]*S:[\da-z]+)\3\s*\)$/iu.exec(
                call[1],
              );
            const failed =
              /^\$RX\(\s*(["'])([\w.-]*B:[\da-z]+)\1(?:\s*,[\s\S]*)?\)$/iu.exec(
                call[1],
              );
            if (complete?.[2] !== undefined && complete[4] !== undefined) {
              instructions.push({
                boundary: complete[2],
                segment: complete[4],
                offset,
              });
            }
            if (failed?.[2] !== undefined)
              instructions.push({ boundary: failed[2], failed: true, offset });
          }
        }
      }
      return ' '.repeat(element.length);
    },
  );
  assert(
    !/<(?:script|style|textarea|title)\b/iu.test(markup),
    'Real workerd HTML has an unclosed inert element',
  );
  markup = markup.replace(
    /<!--[\s\S]*?-->/gu,
    (comment, /** @type {number} */ offset) => {
      inertRanges.push([offset, offset + comment.length]);
      return ['<!--$!-->', '<!--$?-->', '<!--/$-->'].includes(comment)
        ? comment
        : `<!--${' '.repeat(comment.length - 7)}-->`;
    },
  );
  /** @type {Map<string,{offset:number}>} */
  const boundaries = new Map();
  let templateDepth = 0;
  let templateStart;
  let templateOpening;
  /** @type {[number,number][]} */
  const inertTemplates = [];
  for (const match of markup.matchAll(
    /<\/?template\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu,
  )) {
    if (match[0].startsWith('</')) {
      assert(templateDepth > 0, 'Real workerd HTML has an unmatched template');
      templateDepth -= 1;
      if (templateDepth === 0) {
        assert(templateOpening !== undefined && templateStart !== undefined);
        const id = attributes(templateOpening).get('id');
        const empty =
          html
            .slice(templateStart + templateOpening.length, match.index)
            .trim() === '';
        inertRanges.push([templateStart, match.index + match[0].length]);
        const pending = /<!--\$\?-->\s*$/u.test(markup.slice(0, templateStart));
        if (
          empty &&
          pending &&
          id !== undefined &&
          /^[\w.-]*B:[\da-z]+$/iu.test(id ?? '')
        ) {
          assert(
            !boundaries.has(id),
            'Real workerd HTML repeats a Fizz boundary',
          );
          boundaries.set(id, { offset: templateStart });
        } else {
          inertTemplates.push([templateStart, match.index + match[0].length]);
        }
      }
    } else {
      if (templateDepth === 0) {
        templateStart = match.index;
        templateOpening = match[0];
      }
      templateDepth += 1;
    }
  }
  assert.equal(templateDepth, 0, 'Real workerd HTML has an unclosed template');
  for (const [start, end] of inertTemplates.reverse()) {
    inertRanges.push([start, end]);
    markup =
      markup.slice(0, start) + ' '.repeat(end - start) + markup.slice(end);
  }
  /** @type {Map<string,Completion>} */
  const completions = new Map();
  for (const instruction of instructions) {
    if (
      inertRanges.some(
        ([start, end]) =>
          instruction.offset >= start && instruction.offset < end,
      )
    )
      continue;
    assert(
      !('failed' in instruction),
      'Real workerd HTML contains an SSR error boundary',
    );
    assert(
      !completions.has(instruction.boundary),
      'Real workerd HTML repeats a Fizz completion',
    );
    completions.set(instruction.boundary, instruction);
  }
  assert(
    !markup.includes('<!--$!-->'),
    'Real workerd HTML contains an SSR error boundary',
  );
  const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/iu.exec(markup);
  assert(body?.[1] !== undefined, 'Real workerd HTML lacks an actual body');
  const bodyStart = body.index + body[0].indexOf('>') + 1;
  const bodyEnd = bodyStart + body[1].length;
  /** @typedef {{id:string|undefined,hidden:boolean,start:number,contentStart:number}} Opening */
  /** @typedef {Opening & {end:number,contentEnd:number}} Div */
  /** @type {Opening[]} */
  const divStack = [];
  const roots = [];
  /** @type {Map<string,Div>} */
  const segments = new Map();
  for (const match of markup.matchAll(
    /<\/?div\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu,
  )) {
    if (match[0].startsWith('</')) {
      const opening = divStack.pop();
      assert(opening, 'Real workerd HTML has an unmatched div');
      const div = {
        ...opening,
        end: match.index + match[0].length,
        contentEnd: match.index,
      };
      if (div.id === 'root' && div.start >= bodyStart && div.end <= bodyEnd)
        roots.push(div);
      if (
        div.hidden &&
        div.id !== undefined &&
        /^[\w.-]*S:[\da-z]+$/iu.test(div.id ?? '')
      ) {
        assert(
          !segments.has(div.id),
          'Real workerd HTML repeats a Fizz segment',
        );
        segments.set(div.id, div);
      }
    } else {
      const attrs = attributes(match[0]);
      divStack.push({
        id: attrs.get('id'),
        hidden: attrs.has('hidden'),
        start: match.index,
        contentStart: match.index + match[0].length,
      });
    }
  }
  assert.equal(divStack.length, 0, 'Real workerd HTML has an unclosed div');
  assert.equal(
    roots.length,
    1,
    'Real workerd HTML lacks a unique native root element',
  );
  /** @param {Div} div */
  const visibleContent = div => {
    let cursor = div.contentStart;
    let result = '';
    const nested = [...segments.values()]
      .filter(
        segment =>
          segment.start >= div.contentStart && segment.end <= div.contentEnd,
      )
      .sort((left, right) => left.start - right.start);
    for (const segment of nested) {
      if (segment.start < cursor) continue;
      result += markup.slice(cursor, segment.start);
      cursor = segment.end;
    }
    return result + markup.slice(cursor, div.contentEnd);
  };
  /** @type {Set<string>} */
  const resolving = new Set();
  /** @type {Set<string>} */
  const consumedSegments = new Set();
  /** @param {string} content @returns {string} */
  const resolve = content =>
    content.replace(
      /<template\b(?:[^"'<>]|"[^"]*"|'[^']*')*>\s*<\/template\s*>/giu,
      opening => {
        const id = attributes(opening.slice(0, opening.indexOf('>'))).get('id');
        assert(
          id !== undefined,
          'Real workerd HTML has an unresolved Fizz boundary',
        );
        const boundary = boundaries.get(id);
        const completion = completions.get(id);
        const segment =
          completion === undefined
            ? undefined
            : segments.get(completion.segment);
        assert(
          boundary !== undefined &&
            completion !== undefined &&
            segment !== undefined,
          'Real workerd HTML has an unresolved Fizz boundary',
        );
        assert(
          boundary.offset < completion.offset &&
            segment.end <= completion.offset,
          'Real workerd HTML completes a Fizz boundary before its markup',
        );
        assert(
          !resolving.has(id),
          'Real workerd HTML has cyclic Fizz segments',
        );
        assert(
          !consumedSegments.has(completion.segment),
          'Real workerd HTML reuses a consumed Fizz segment',
        );
        consumedSegments.add(completion.segment);
        resolving.add(id);
        const resolved = resolve(visibleContent(segment));
        resolving.delete(id);
        return resolved;
      },
    );
  assert(roots[0] !== undefined);
  const root = resolve(visibleContent(roots[0])).replace(
    /<!--[\s\S]*?-->/gu,
    '',
  );
  for (const [tag, id, text] of [
    ['p', 'server-composite-output', 'server-rendered composite output'],
    ['span', 'client-slot', 'client slot:slot-label-from-server'],
    ['span', 'client-children', 'client child slot'],
  ]) {
    assert(
      new RegExp(
        `<${tag}\\b[^>]*\\sid=["']${id}["'][^>]*>\\s*${text}\\s*</${tag}\\s*>`,
        'u',
      ).test(root),
      `Real workerd HTML lacks native SSR markup for ${id}`,
    );
  }
}

/** @typedef {Record<string,string>} HeadersRecord */
/**
 * @typedef {{url():string, headers():HeadersRecord}} NetworkMessage
 * @typedef {NetworkMessage & {method():string, isNavigationRequest():boolean}} BrowserRequest
 * @typedef {{
 *   pageerror: unknown,
 *   console: {type():string, text():string},
 *   request: BrowserRequest,
 *   response: NetworkMessage & {status():number, request():BrowserRequest}
 * }} PageEvents
 * @typedef {{
 *   on<K extends keyof PageEvents>(event:K, listener:(value:PageEvents[K])=>void):void,
 *   goto(url:string, options:{waitUntil:'networkidle0',timeout:number}):Promise<unknown>,
 *   waitForSelector(selector:string):Promise<unknown>,
 *   $eval<T>(selector:string, read:(element:Pick<Element,'textContent'> & {href?:string})=>T):Promise<T>,
 *   click(selector:string):Promise<void>,
 *   url():string,
 *   waitForFunction(test:()=>boolean):Promise<unknown>,
 *   waitForFunction(test:(value:string)=>boolean, options:Record<string,never>, expected:string):Promise<unknown>,
 *   close():Promise<void>
 * }} ProofPage
 */

/** @param {{newPage():Promise<ProofPage>}} browser @param {string} url */
export async function browserProof(browser, url) {
  const page = await browser.newPage();
  /** @type {string[]} */
  const errors = [];
  /** @type {{url:string,method:string,navigation:boolean,headers:HeadersRecord}[]} */
  const requests = [];
  /** @type {{url:string,status:number,headers:HeadersRecord,method:string,requestHeaders:HeadersRecord,requestIndex:number|undefined}[]} */
  const responses = [];
  /** @type {WeakMap<object,number>} */
  const requestIndices = new WeakMap();
  /** @type {URL|undefined} */
  let flightTarget;
  /** @type {number|undefined} */
  let beforeNavigation;
  page.on('pageerror', error =>
    errors.push(
      typeof error === 'object' && error !== null && 'message' in error
        ? String(error.message)
        : String(error),
    ),
  );
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('request', request => {
    requestIndices.set(request, requests.length);
    requests.push({
      url: request.url(),
      method: request.method(),
      navigation: request.isNavigationRequest(),
      headers: request.headers(),
    });
  });
  page.on('response', response =>
    responses.push({
      url: response.url(),
      status: response.status(),
      headers: response.headers(),
      method: response.request().method(),
      requestHeaders: response.request().headers(),
      requestIndex: requestIndices.get(response.request()),
    }),
  );
  try {
    await page.goto(`${url}/`, { waitUntil: 'networkidle0', timeout: 60_000 });
    await page.waitForSelector('#plain-page');
    flightTarget = new URL(
      await page.$eval('[data-testid="link-composite"]', element => {
        if (!('href' in element) || typeof element.href !== 'string')
          throw new Error('Expected native link');
        return element.href;
      }),
    );
    assert.equal(flightTarget.origin, new URL(url).origin);
    flightTarget.hash = '';
    const targetUrl = flightTarget.href;
    const clickIndex = requests.length;
    beforeNavigation = clickIndex;
    await page.click('[data-testid="link-composite"]');
    await page.waitForSelector('#server-composite-output');
    await page.waitForSelector('#client-slot');
    await page.waitForSelector('#client-children');
    assert.equal(new URL(page.url()).pathname, '/composite');
    assert.equal(
      await page.$eval(
        '#server-composite-output',
        element => element.textContent,
      ),
      'server-rendered composite output',
    );
    assert.equal(
      await page.$eval('#client-slot', element => element.textContent),
      'client slot:slot-label-from-server',
    );
    assert.equal(
      await page.$eval('#client-children', element => element.textContent),
      'client child slot',
    );
    const navigationRequests = requests.slice(beforeNavigation);
    assert(
      !navigationRequests.some(request => request.navigation),
      'Native Link navigation performed a document reload',
    );
    // Native viewport preloading may deliver Flight before the click.
    const flightRequestIndices = requests.flatMap((request, index) =>
      request.url === targetUrl &&
      request.method === 'GET' &&
      request.headers['x-rsc-tree'] === 'true' &&
      !request.navigation
        ? [index]
        : [],
    );
    assert(
      flightRequestIndices.length > 0,
      'Native Link target did not request Flight',
    );
    const flightResponseIndices = responses.flatMap((response, index) =>
      response.requestIndex !== undefined &&
      flightRequestIndices.includes(response.requestIndex)
        ? [index]
        : [],
    );
    assert(
      flightRequestIndices.every(requestIndex =>
        flightResponseIndices.some(
          index => responses[index]?.requestIndex === requestIndex,
        ),
      ) &&
        flightResponseIndices.every(index => {
          const response = responses[index];
          return (
            response !== undefined &&
            response.url === targetUrl &&
            response.method === 'GET' &&
            response.requestHeaders['x-rsc-tree'] === 'true' &&
            response.status === 200
          );
        }),
      'Native Link target Flight requests did not all succeed',
    );
    for (const expected of ['3', '6']) {
      await page.waitForFunction(() => {
        const button = document.querySelector('.server-increment');
        return (
          button !== null && 'disabled' in button && button.disabled === false
        );
      });
      await page.click('.server-increment');
      await page.waitForFunction(
        value =>
          document.querySelector('#action-result')?.textContent?.trim() ===
          value,
        {},
        expected,
      );
    }
    const actionResponses = responses.filter(response =>
      Boolean(response.requestHeaders['x-rsc-action']),
    );
    assert.equal(
      actionResponses.length,
      2,
      'Expected two genuine compiled server actions',
    );
    for (const response of actionResponses) {
      assert.equal(response.method, 'POST');
      assert.equal(response.status, 200);
      assert(response.headers['content-type']?.includes('text/x-component'));
      assert((response.requestHeaders['x-rsc-action']?.length ?? 0) > 0);
    }
    const actionId = actionResponses[0]?.requestHeaders['x-rsc-action'];
    assert(actionId !== undefined);
    assert.deepEqual(errors, [], 'Browser reported runtime errors');
    return {
      nativeNavigation: true,
      documentReloads: 0,
      serverComposite: true,
      clientSlots: 2,
      actionValues: [3, 6],
      actionId,
      flight: {
        url: flightTarget.href,
        preload: flightRequestIndices.some(index => index < clickIndex),
        click: flightRequestIndices.some(index => index >= clickIndex),
        requestIndices: flightRequestIndices,
        responseIndices: flightResponseIndices,
      },
      navigationRequests: requests.slice(beforeNavigation),
      requests,
      responses,
      errors,
    };
  } catch (error) {
    if (typeof error !== 'object' || error === null) throw error;
    Object.assign(error, {
      browserEvidence: {
        requests,
        responses,
        errors,
        ...(flightTarget !== undefined
          ? { flightTarget: flightTarget.href }
          : {}),
        ...(beforeNavigation === undefined
          ? {}
          : { navigationRequests: requests.slice(beforeNavigation) }),
      },
    });
    throw error;
  } finally {
    await page.close();
  }
}

/** @param {string} url @param {string} actionId @param {AbortSignal} [signal] */
export async function nativeFailureProof(url, actionId, signal) {
  const evidence = [];
  for (const method of ['GET', 'HEAD', 'PUT']) {
    const response = await fetch(url, {
      method,
      headers: { 'x-rsc-action': actionId, 'x-rsc-tree': 'true' },
      signal: AbortSignal.any([
        ...(signal !== undefined ? [signal] : []),
        AbortSignal.timeout(60_000),
      ]),
    });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(
      bytes.toString(),
      method === 'HEAD' ? '' : 'Method not allowed',
    );
    evidence.push({
      method,
      status: response.status,
      allow: 'POST',
      sha256: sha256(bytes),
    });
  }
  /** @type {[string,Uint8Array<ArrayBuffer>,number][]} */
  const cases = [
    ['malformed', new Uint8Array([255]), 400],
    ['oversized', new Uint8Array(1024 * 1024 + 1), 413],
  ];
  for (const [label, body, expected] of cases) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'x-rsc-action': actionId, 'content-type': 'text/plain' },
      body,
      signal: AbortSignal.any([
        ...(signal !== undefined ? [signal] : []),
        AbortSignal.timeout(60_000),
      ]),
    });
    assert.equal(response.status, expected, `Native ${label} action rejection`);
    const bytes = Buffer.from(await response.arrayBuffer());
    evidence.push({ label, status: response.status, sha256: sha256(bytes) });
  }
  return evidence;
}
