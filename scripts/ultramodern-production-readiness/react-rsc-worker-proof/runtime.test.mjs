import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  leasePort,
  leasePorts,
} from '../renderer-mf-lifecycle-proof/port-lease.mjs';
import {
  assertNativeSsrHtml,
  browserProof,
  inspectOwnedProcessGroup,
  retireOwnedProcessGroup,
  startBridge,
} from './runtime.mjs';

const nativeCompositeMarkup = `
  <section id="rsc-composite">
    <p id="server-composite-output">server-rendered composite output</p>
    <span id="client-slot">client slot:<!-- -->slot-label-from-server</span>
    <span id="client-children">client child slot</span>
  </section>
`;

test('SSR qualification requires actual native composite and client slot markup', () => {
  const html = `<!doctype html><html><head></head><body>
    <div id="root">${nativeCompositeMarkup}</div>
    </body></html><script>self.__FLIGHT_DATA=['<!--$!-->'];</script>`;
  assert.doesNotThrow(() => assertNativeSsrHtml(html));
  // A resolved Fizz stream can retain pending markers and hidden HTML chunks.
  assert.doesNotThrow(() =>
    assertNativeSsrHtml(`
    <html><body><div id="root"><!--$?--><template id="B:0"></template><!--/$--></div>
    <div hidden id="S:0">${nativeCompositeMarkup}</div>
    <script>$RC('B:0','S:0');</script></body></html>
  `),
  );
});

// C51 closes its shell before streaming both nested native Fizz segments.
const lateFizzHtml = `<!doctype html><html><head></head><body>
  <div id="root"><!--$--><div id="root-layout"><nav>Composite</nav>
    <!--$?--><template id="modern-js-B:0"></template><!--/$-->
  </div><!--/$--></div></body></html>
  <script>(self.__FLIGHT_DATA||=[]).push(${JSON.stringify(nativeCompositeMarkup)});</script>
  <div hidden id="modern-js-S:0"><main id="composite-page">
    <!--$?--><template id="modern-js-B:1"></template><!--/$-->
  </main></div>
  <script>$RC=function(a,b){if(b=document.getElementById(b)){a=document.getElementById(a)}};$RC("modern-js-B:0","modern-js-S:0")</script>
  <div hidden id="modern-js-S:1">${nativeCompositeMarkup}</div>
  <script>$RC("modern-js-B:1","modern-js-S:1")</script>
  <script>(self.__FLIGHT_DATA||=[]).push(${JSON.stringify(nativeCompositeMarkup)});</script>
  </body></html>`;
const innerCompletion = '<script>$RC("modern-js-B:1","modern-js-S:1")</script>';

test('SSR qualification follows both C51 Fizz completions after the shell document closes', () => {
  assert.doesNotThrow(() => assertNativeSsrHtml(lateFizzHtml));
});

test('SSR qualification rejects unresolved, failed, and orphan late Fizz markup', () => {
  for (const html of [
    lateFizzHtml.replace(innerCompletion, ''),
    lateFizzHtml.replace('$RC("modern-js-B:0","modern-js-S:0")', ''),
    lateFizzHtml.replace(
      innerCompletion,
      '<script>$RX("modern-js-B:1","","server error")</script>',
    ),
    `${lateFizzHtml}<script>$RX("modern-js-B:1","","server error")</script>`,
    lateFizzHtml.replace('id="modern-js-S:1"', 'id="orphan-segment"'),
    lateFizzHtml.replace('<template id="modern-js-B:1"></template>', ''),
    `<html><body><div id="root"></div></body></html>${nativeCompositeMarkup}`,
    `<html><body><div id="root"><div hidden id="S:0">${nativeCompositeMarkup}</div></div></body></html>`,
    lateFizzHtml.replace('<!--$-->', '<!--$!-->'),
  ]) {
    assert.throws(() => assertNativeSsrHtml(html));
  }
});

test('SSR qualification requires executable direct Fizz completion calls', () => {
  const call = '$RC("modern-js-B:1","modern-js-S:1")';
  for (const inactive of [
    `<script>const flight = ${JSON.stringify(call)};</script>`,
    `<script>(self.__FLIGHT_DATA||=[]).push(${JSON.stringify(call)});</script>`,
    `<script>/*;${call}*/</script>`,
    `<script>//;${call}</script>`,
    `<script>function later(){${call}}</script>`,
    `<script type="application/json">${call}</script>`,
    `<script src="/unrelated.js">${call}</script>`,
    `<template><script>${call}</script></template>`,
    `<!--<script>${call}</script>-->`,
  ]) {
    assert.throws(
      () =>
        assertNativeSsrHtml(lateFizzHtml.replace(innerCompletion, inactive)),
      /unresolved Fizz boundary/u,
    );
  }
});

test('SSR qualification rejects ambiguous or consumed Fizz segments', () => {
  const root =
    '<html><body><div id="root"><!--$?--><template id="B:0"></template><!--/$--><!--$?--><template id="B:1"></template><!--/$--></div></body></html>';
  assert.throws(
    () =>
      assertNativeSsrHtml(
        `${root}<div hidden id="S:0">${nativeCompositeMarkup}</div><script>$RC("B:0","S:0")</script><script>$RC("B:1","S:0")</script>`,
      ),
    /consumed Fizz segment/u,
  );
  for (const html of [
    `${lateFizzHtml}<div hidden id="modern-js-S:1">${nativeCompositeMarkup}</div>`,
    `${lateFizzHtml}${innerCompletion}`,
    lateFizzHtml.replace(
      '<main id="composite-page">',
      '<main id="composite-page"><!--$?--><template id="modern-js-B:1"></template><!--/$-->',
    ),
    lateFizzHtml
      .replace(innerCompletion, '')
      .replace(
        '<div hidden id="modern-js-S:1">',
        `${innerCompletion}<div hidden id="modern-js-S:1">`,
      ),
  ]) {
    assert.throws(() => assertNativeSsrHtml(html));
  }
});

test('SSR qualification rejects the C50 empty error root even with native IDs in appended Flight', () => {
  // The actual C50 body ended here; these IDs existed only in its Flight tail.
  const html = `<!doctype html><html><head></head><body><div id="root"><!--$!--><template></template><!--/$--></div></body></html><script>(self.__FLIGHT_DATA||=[]).push('["$","p",null,{"id":"server-composite-output","children":"server-rendered composite output"}]');</script>`;
  assert.throws(() => assertNativeSsrHtml(html), /SSR error boundary/u);
  assert.throws(
    () => assertNativeSsrHtml(html.replace('<!--$!-->', '<!--$-->')),
    /native SSR markup for server-composite-output/u,
  );
});

test('SSR qualification cannot use inert or escaped Flight markup as native HTML', () => {
  for (const inert of [
    `<script>const markup = ${JSON.stringify(nativeCompositeMarkup)};</script>`,
    `<script>self.__FLIGHT_DATA=['\\u003cp id="server-composite-output"\\u003eserver-rendered composite output'];</script>`,
    `<!--${nativeCompositeMarkup}-->`,
    `<template><template>inert</template>${nativeCompositeMarkup}</template>`,
    `<textarea>${nativeCompositeMarkup}</textarea>`,
    `<style>${nativeCompositeMarkup}</style>`,
    `<title>${nativeCompositeMarkup}</title>`,
  ]) {
    assert.throws(
      () =>
        assertNativeSsrHtml(
          `<html><body><div id="root">${inert}</div></body></html>`,
        ),
      /native SSR markup for server-composite-output/u,
    );
  }
});

test('SSR qualification rejects missing body, root, native slots, and wrong server content', () => {
  for (const html of [
    `<div id="root">${nativeCompositeMarkup}</div>`,
    `<html><body>${nativeCompositeMarkup}</body></html>`,
    `<html><body><div id="root">${nativeCompositeMarkup.replace('id="client-slot"', 'id="other-slot"')}</div></body></html>`,
    `<html><body><div id="root">${nativeCompositeMarkup.replace('server-rendered composite output', 'wrong server output')}</div></body></html>`,
  ]) {
    assert.throws(() => assertNativeSsrHtml(html));
  }
});

/**
 * @typedef {{url?:string, method?:string, headers?:Record<string,string>, navigation?:boolean, status?:number, response?:boolean, detached?:boolean}} Packet
 * @param {{preload?:Packet[],click?:Packet[],errors?:['pageerror'|'console',string][],target?:string}} [options]
 */
function browserTrafficFixture({
  preload = [],
  click = [],
  errors = [],
  target = '/composite',
} = {}) {
  const origin = 'http://127.0.0.1:19100';
  const events = new EventEmitter();
  let location = 'about:blank';
  let actionValue = 0;
  let closed = false;
  /** @param {Packet} packet */
  const observe = ({
    url = target,
    method = 'GET',
    headers = { 'x-rsc-tree': 'true' },
    navigation = false,
    status = 200,
    response = true,
    detached = false,
  }) => {
    const request = {
      url: () => new URL(url, origin).href,
      method: () => method,
      headers: () => headers,
      isNavigationRequest: () => navigation,
    };
    events.emit('request', request);
    if (response)
      events.emit('response', {
        url: request.url,
        status: () => status,
        headers: () =>
          headers['x-rsc-action'] !== undefined
            ? { 'content-type': 'text/x-component' }
            : {},
        request: () => (detached ? { ...request } : request),
      });
  };
  const labels = new Map([
    ['#server-composite-output', 'server-rendered composite output'],
    ['#client-slot', 'client slot:slot-label-from-server'],
    ['#client-children', 'client child slot'],
  ]);
  /** @type {Awaited<ReturnType<Parameters<typeof browserProof>[0]['newPage']>>} */
  const page = {
    on(event, listener) {
      events.on(event, listener);
    },
    async goto(url) {
      location = url;
      observe({ url, headers: {}, navigation: true });
      preload.forEach(observe);
    },
    async waitForSelector(selector) {
      assert(selector === '#plain-page' || labels.has(selector));
    },
    async $eval(selector, evaluate) {
      if (selector === '[data-testid="link-composite"]')
        return evaluate({
          href: new URL(target, origin).href,
          textContent: 'Composite',
        });
      const textContent = labels.get(selector);
      assert(textContent !== undefined, `Unexpected selector: ${selector}`);
      return evaluate({ textContent });
    },
    async click(selector) {
      if (selector === '[data-testid="link-composite"]') {
        location = new URL(target, origin).href;
        click.forEach(observe);
        for (const [type, message] of errors) {
          events.emit(
            type,
            type === 'pageerror'
              ? new Error(message)
              : { type: () => 'error', text: () => message },
          );
        }
      } else {
        assert.equal(selector, '.server-increment');
        actionValue += 3;
        observe({
          method: 'POST',
          headers: { 'x-rsc-action': 'native-action-id' },
        });
      }
    },
    async waitForFunction(
      _predicate,
      _options = undefined,
      expected = undefined,
    ) {
      if (expected !== undefined) assert.equal(String(actionValue), expected);
    },
    url: () => location,
    async close() {
      closed = true;
    },
  };
  return {
    browser: { newPage: async () => page },
    origin,
    isClosed: () => closed,
  };
}

test('native browser proof accepts target Flight from viewport preload or click and records its delivery', async () => {
  for (const { preload, click } of [
    { preload: true, click: false },
    { preload: false, click: true },
    { preload: true, click: true },
  ]) {
    const fixture = browserTrafficFixture({
      target: '/composite?card=1',
      preload: preload ? [{}] : [],
      click: click ? [{}] : [],
    });
    const evidence = await browserProof(fixture.browser, fixture.origin);
    assert.equal(evidence.flight.url, `${fixture.origin}/composite?card=1`);
    assert.equal(evidence.flight.preload, preload);
    assert.equal(evidence.flight.click, click);
    assert.equal(
      evidence.flight.requestIndices.length,
      Number(preload) + Number(click),
    );
    assert.equal(
      evidence.flight.responseIndices.length,
      evidence.flight.requestIndices.length,
    );
    assert.equal(evidence.documentReloads, 0);
    assert.equal(evidence.navigationRequests.length, Number(click) + 2);
    assert.deepEqual(evidence.actionValues, [3, 6]);
    assert.deepEqual(evidence.errors, []);
    assert(fixture.isClosed());
  }
});

/** @param {unknown} value @returns {value is Record<string,unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object';
}

/** @param {unknown} error */
function browserFailure(error) {
  assert(error instanceof Error && 'browserEvidence' in error);
  const evidence = error.browserEvidence;
  assert(isRecord(evidence));
  const { requests, navigationRequests, errors, flightTarget } = evidence;
  assert(Array.isArray(requests) && Array.isArray(navigationRequests));
  return {
    message: error.message,
    requests,
    navigationRequests,
    errors,
    flightTarget,
  };
}

test('native browser proof cannot credit Flight for another URL, origin, method, or header', async () => {
  for (const packet of [
    { url: '/other' },
    { url: '/composite?card=other' },
    { url: 'http://another.invalid/composite' },
    { method: 'POST' },
    { headers: { 'x-rsc-tree': 'false' } },
    { headers: { 'x-rsc-tree': 'TRUE' } },
    { headers: {} },
    { navigation: true },
  ]) {
    const fixture = browserTrafficFixture({ preload: [packet] });
    await assert.rejects(
      () => browserProof(fixture.browser, fixture.origin),
      error => {
        const evidence = browserFailure(error);
        assert.match(evidence.message, /target did not request Flight/u);
        assert.equal(evidence.requests.length, 2);
        assert.equal(evidence.flightTarget, `${fixture.origin}/composite`);
        assert.deepEqual(evidence.navigationRequests, []);
        return true;
      },
    );
    assert(fixture.isClosed());
  }
  const foreignLink = browserTrafficFixture({
    target: 'http://another.invalid/composite',
  });
  await assert.rejects(() =>
    browserProof(foreignLink.browser, foreignLink.origin),
  );
  assert(foreignLink.isClosed());
});

test('native browser proof requires a successful response belonging to each observed target Flight request', async () => {
  for (const preload of [
    [{ response: false }],
    [{ detached: true }],
    [{ status: 500 }],
    [{}, { response: false }],
  ]) {
    const fixture = browserTrafficFixture({ preload });
    await assert.rejects(
      () => browserProof(fixture.browser, fixture.origin),
      error => {
        const evidence = browserFailure(error);
        assert.match(
          evidence.message,
          /target Flight requests did not all succeed/u,
        );
        assert.partialDeepStrictEqual(evidence.requests[1], {
          headers: { 'x-rsc-tree': 'true' },
        });
        return true;
      },
    );
    assert(fixture.isClosed());
  }
});

test('successful preloaded Flight does not excuse document reloads or browser runtime errors', async () => {
  const reloaded = browserTrafficFixture({
    preload: [{}],
    click: [{ headers: {}, navigation: true }],
  });
  await assert.rejects(
    () => browserProof(reloaded.browser, reloaded.origin),
    error => {
      const evidence = browserFailure(error);
      assert.match(evidence.message, /document reload/u);
      assert.partialDeepStrictEqual(evidence.navigationRequests[0], {
        navigation: true,
      });
      return true;
    },
  );
  assert(reloaded.isClosed());
  const failed = browserTrafficFixture({
    preload: [{}],
    errors: [
      ['pageerror', 'runtime failed'],
      ['console', 'console failed'],
    ],
  });
  await assert.rejects(
    () => browserProof(failed.browser, failed.origin),
    error => {
      const evidence = browserFailure(error);
      assert.match(evidence.message, /Browser reported runtime errors/u);
      assert.deepEqual(evidence.errors, ['runtime failed', 'console failed']);
      assert.equal(
        evidence.requests.filter(
          request =>
            isRecord(request) &&
            isRecord(request['headers']) &&
            typeof request['headers']['x-rsc-action'] === 'string' &&
            request['headers']['x-rsc-action'].length > 0,
        ).length,
        2,
      );
      return true;
    },
  );
  assert(failed.isClosed());
});

/** @param {unknown} error */
function failureMembership(error) {
  assert(
    error instanceof Error &&
      'membership' in error &&
      isRecord(error.membership),
  );
  const { before, after } = error.membership;
  return { before, after };
}

/** @param {unknown} snapshot */
function firstMember(snapshot) {
  assert(isRecord(snapshot));
  const { members } = snapshot;
  assert(Array.isArray(members));
  /** @type {unknown} */
  const first = members[0];
  assert(isRecord(first));
  return first;
}

const groupId = 91002;
const inspectionOptions = { effectiveUid: 501, observerPid: 91001 };
/** @param {string[]} members */
const processSnapshot = (...members) =>
  `91001 91001 501 S\n${members.map(member => `${member}\n`).join('')}`;

test('process group inspection filters the exact group and preserves zombie and live-thread states', () => {
  const snapshot = inspectOwnedProcessGroup(groupId, {
    ...inspectionOptions,
    snapshotImpl: () =>
      processSnapshot(
        '91004 91002 501 Zl',
        '91003 91002 501 Z+',
        '91005 91002 501 H',
        '91006 91002 501 X',
        '91007 91002 501 x',
        '92000 92000 502 R',
        '0 0 0 R',
      ),
  });
  assert.equal(snapshot.groupId, groupId);
  assert.equal(snapshot.effectiveUid, 501);
  assert.equal(snapshot.processCount, 8);
  assert(Number.isFinite(Date.parse(snapshot.inspectedAt)));
  assert.deepEqual(snapshot.members, [
    { pid: 91003, pgid: groupId, uid: 501, state: 'Z+', live: false },
    { pid: 91004, pgid: groupId, uid: 501, state: 'Zl', live: true },
    { pid: 91005, pgid: groupId, uid: 501, state: 'H', live: true },
    { pid: 91006, pgid: groupId, uid: 501, state: 'X', live: false },
    { pid: 91007, pgid: groupId, uid: 501, state: 'x', live: false },
  ]);
  assert.equal(snapshot.liveMemberCount, 2);
});

test('process group inspection rejects incomplete, malformed, and observer-free snapshots', () => {
  for (const output of [
    Buffer.from(processSnapshot()),
    processSnapshot().trimEnd(),
    processSnapshot('91003 91002 501'),
    processSnapshot('91003 91002 -2147483649 S'),
    processSnapshot('91003 91002 4294967296 S'),
    processSnapshot('91003 91002 -0 S'),
    processSnapshot('2147483648 91002 501 S'),
    processSnapshot('91003 2147483648 501 S'),
    processSnapshot('91003 91002 1.5 S'),
    processSnapshot('9007199254740992 91002 501 S'),
    processSnapshot('91003 91002 501 unknown'),
    processSnapshot('91003 91002 501 S', '91003 91002 501 Z'),
    '91003 91002 501 S\n',
    '91001 91001 502 S\n',
  ]) {
    assert.throws(() =>
      inspectOwnedProcessGroup(groupId, {
        ...inspectionOptions,
        snapshotImpl: () => output,
      }),
    );
  }
});

test('signed Darwin nobody UIDs in unrelated groups do not invalidate ownership inspection', () => {
  const snapshot = inspectOwnedProcessGroup(groupId, {
    ...inspectionOptions,
    snapshotImpl: () =>
      processSnapshot('91003 91002 501 S', '619 619 -2 S', '14088 14088 -2 S'),
  });
  assert.equal(snapshot.processCount, 4);
  assert.deepEqual(snapshot.members, [
    { pid: 91003, pgid: groupId, uid: 501, state: 'S', live: true },
  ]);
});

test('Darwin unavailable task states remain potentially live and retain group ownership', async () => {
  const snapshot = inspectOwnedProcessGroup(groupId, {
    ...inspectionOptions,
    snapshotImpl: () =>
      processSnapshot('91003 91002 501 ?s+', '92000 92000 502 ?'),
  });
  assert.deepEqual(snapshot.members, [
    { pid: 91003, pgid: groupId, uid: 501, state: '?s+', live: true },
  ]);
  assert.equal(snapshot.processCount, 3);
  assert.equal(snapshot.liveMemberCount, 1);
  const denied = Object.assign(new Error('Owned group signal denied'), {
    code: 'EPERM',
  });
  await assert.rejects(
    () =>
      retireOwnedProcessGroup(groupId, {
        ...inspectionOptions,
        snapshotImpl: () => processSnapshot('91003 91002 501 ?'),
        killImpl: () => {
          throw denied;
        },
      }),
    error => {
      assert(error instanceof Error);
      const { before } = failureMembership(error);
      assert.equal(error, denied);
      assert.equal(firstMember(before)['state'], '?');
      assert.partialDeepStrictEqual(before, { liveMemberCount: 1 });
      return true;
    },
  );
  await assert.rejects(
    () =>
      retireOwnedProcessGroup(groupId, {
        ...inspectionOptions,
        snapshotImpl: () => processSnapshot('91003 91002 502 ?'),
        killImpl: () => assert.fail('Foreign members must never be signalled'),
      }),
    /foreign member/u,
  );
});

test('invalid state diagnostics retain only the rejected numeric process row', () => {
  assert.throws(
    () =>
      inspectOwnedProcessGroup(groupId, {
        ...inspectionOptions,
        snapshotImpl: () => processSnapshot('91003 91002 501 S='),
      }),
    error => {
      assert(error instanceof Error);
      assert.equal(
        error.message,
        'Invalid owned process inspection state: {"pid":91003,"pgid":91002,"uid":501,"state":"S="}',
      );
      return true;
    },
  );
});

test('an unavailable Darwin state cannot prove retirement after a signal', {
  timeout: 5000,
}, async () => {
  let signals = 0;
  await assert.rejects(
    () =>
      retireOwnedProcessGroup(groupId, {
        ...inspectionOptions,
        snapshotImpl: () => processSnapshot('91003 91002 501 ?'),
        killImpl: () => {
          signals += 1;
        },
      }),
    error => {
      assert(error instanceof Error);
      const { before, after } = failureMembership(error);
      assert.match(error.message, /still contains live members/u);
      assert.equal(firstMember(before)['state'], '?');
      assert.equal(firstMember(after)['state'], '?');
      assert.partialDeepStrictEqual(after, { liveMemberCount: 1 });
      return true;
    },
  );
  assert.equal(signals, 1);
});

test('signed and unsigned uid_t presentations bind the same observer and group owner', () => {
  /** @type {[string, number][]} */
  const uids = [
    ['-2147483648', 2147483648],
    ['-2', 4294967294],
    ['-1', 4294967295],
    ['4294967294', 4294967294],
    ['4294967295', 4294967295],
  ];
  for (const [printedUid, effectiveUid] of uids) {
    const snapshot = inspectOwnedProcessGroup(groupId, {
      observerPid: 91001,
      effectiveUid,
      snapshotImpl: () =>
        `91001 91001 ${printedUid} S\n91003 91002 ${printedUid} S\n`,
    });
    assert.equal(snapshot.members[0]?.uid, effectiveUid);
    assert.equal(snapshot.effectiveUid, effectiveUid);
    assert.equal(snapshot.liveMemberCount, 1);
  }
});

test('a selected signed nobody UID remains a foreign member and cannot authorize a signal', async () => {
  await assert.rejects(
    () =>
      retireOwnedProcessGroup(groupId, {
        ...inspectionOptions,
        snapshotImpl: () => processSnapshot('91003 91002 -2 S'),
        killImpl: () => assert.fail('Foreign members must never be signalled'),
      }),
    error => {
      assert(error instanceof Error);
      const { before } = failureMembership(error);
      assert.match(error.message, /foreign member/u);
      assert.equal(firstMember(before)['uid'], 4294967294);
      assert.partialDeepStrictEqual(before, { effectiveUid: 501 });
      return true;
    },
  );
});

test('process group retirement retains inspection failures and never signals without authority', async () => {
  const denied = Object.assign(new Error('Process inspection denied'), {
    code: 'EPERM',
  });
  let signals = 0;
  await assert.rejects(
    () =>
      retireOwnedProcessGroup(groupId, {
        ...inspectionOptions,
        snapshotImpl: () => {
          throw denied;
        },
        killImpl: () => {
          signals += 1;
        },
      }),
    error => error === denied,
  );
  for (const member of ['91003 91002 502 S', '91003 91002 502 Z']) {
    await assert.rejects(
      () =>
        retireOwnedProcessGroup(groupId, {
          ...inspectionOptions,
          snapshotImpl: () => processSnapshot(member),
          killImpl: () => {
            signals += 1;
          },
        }),
      error => {
        assert(error instanceof Error);
        const { before } = failureMembership(error);
        assert.match(error.message, /foreign member/u);
        assert.equal(firstMember(before)['uid'], 502);
        return true;
      },
    );
  }
  for (const state of ['S', '?']) {
    await assert.rejects(
      () =>
        retireOwnedProcessGroup(groupId, {
          ...inspectionOptions,
          snapshotImpl: () => processSnapshot(`91002 91002 501 ${state}`),
          killImpl: () => {
            signals += 1;
          },
        }),
      /live leader/u,
    );
  }
  assert.equal(signals, 0);
});

test('process group retirement skips verified empty and plain-zombie groups', async () => {
  for (const members of [[], ['91002 91002 501 Z', '91003 91002 501 Z+']]) {
    const retirement = await retireOwnedProcessGroup(groupId, {
      ...inspectionOptions,
      snapshotImpl: () => processSnapshot(...members),
      killImpl: () =>
        assert.fail('A verified nonlive group must not be signalled'),
    });
    assert.equal(retirement.signaled, false);
    assert.equal(retirement.before.liveMemberCount, 0);
    assert(!('after' in retirement));
  }
});

test('process group retirement retains denied signals and the preceding observed membership', async () => {
  const denied = Object.assign(new Error('Owned group signal denied'), {
    code: 'EPERM',
  });
  let snapshots = 0;
  await assert.rejects(
    () =>
      retireOwnedProcessGroup(groupId, {
        ...inspectionOptions,
        snapshotImpl: () => {
          snapshots += 1;
          return processSnapshot('91003 91002 501 Zl');
        },
        killImpl: (pid, signal) => {
          assert.equal(pid, -groupId);
          assert.equal(signal, 'SIGKILL');
          throw denied;
        },
      }),
    error => {
      assert(error instanceof Error);
      const { before } = failureMembership(error);
      assert.equal(error, denied);
      assert.partialDeepStrictEqual(before, { liveMemberCount: 1 });
      assert.equal(firstMember(before)['state'], 'Zl');
      return true;
    },
  );
  assert.equal(snapshots, 1);
});

test('process group retirement requires fresh nonlive membership after a signal or ESRCH', {
  timeout: 10_000,
}, async () => {
  for (const signalCode of [undefined, 'ESRCH']) {
    for (const remainsLive of [false, true]) {
      let snapshots = 0;
      let signals = 0;
      const retire = () =>
        retireOwnedProcessGroup(groupId, {
          ...inspectionOptions,
          snapshotImpl: () => {
            snapshots += 1;
            return processSnapshot(
              ...(snapshots === 1 || remainsLive ? ['91003 91002 501 S'] : []),
            );
          },
          killImpl: (pid, signal) => {
            signals += 1;
            assert.equal(pid, -groupId);
            assert.equal(signal, 'SIGKILL');
            if (signalCode !== undefined)
              throw Object.assign(new Error(signalCode), { code: signalCode });
          },
        });
      if (remainsLive) {
        await assert.rejects(retire, error => {
          assert(error instanceof Error);
          const { before, after } = failureMembership(error);
          assert.match(error.message, /still contains live members/u);
          assert.partialDeepStrictEqual(before, {
            liveMemberCount: 1,
          });
          assert.partialDeepStrictEqual(after, {
            liveMemberCount: 1,
          });
          return true;
        });
      } else {
        const retirement = await retire();
        assert('after' in retirement);
        assert.equal(retirement.signaled, signalCode !== 'ESRCH');
        assert.equal(
          retirement.signalResult,
          signalCode !== undefined ? 'absent' : 'delivered',
        );
        assert.equal(retirement.before.liveMemberCount, 1);
        assert.equal(retirement.after.liveMemberCount, 0);
      }
      assert.equal(signals, 1);
      assert(snapshots >= 2);
    }
  }
});

test('post-signal inspection failures retain the original authority and never repeat the signal', async () => {
  for (const failure of ['inspection', 'parse', 'foreign']) {
    let snapshots = 0;
    let signals = 0;
    const denied = new Error('Post-signal inspection denied');
    await assert.rejects(
      () =>
        retireOwnedProcessGroup(groupId, {
          ...inspectionOptions,
          snapshotImpl: () => {
            snapshots += 1;
            if (snapshots === 1) return processSnapshot('91003 91002 501 S');
            if (failure === 'inspection') throw denied;
            if (failure === 'parse') return processSnapshot().trimEnd();
            return processSnapshot('91003 91002 502 S');
          },
          killImpl: () => {
            signals += 1;
          },
        }),
      error => {
        assert(error instanceof Error);
        const { before, after } = failureMembership(error);
        if (failure === 'inspection') assert.equal(error, denied);
        assert.equal(firstMember(before)['uid'], 501);
        if (failure === 'foreign') {
          assert.equal(firstMember(after)['uid'], 502);
        } else assert.equal(after, undefined);
        return true;
      },
    );
    assert.equal(signals, 1);
    assert.equal(snapshots, 2);
  }
});

test('delayed process exit is observed without repeating the successful signal', async () => {
  let snapshots = 0;
  let signals = 0;
  const retirement = await retireOwnedProcessGroup(groupId, {
    ...inspectionOptions,
    snapshotImpl: () => {
      snapshots += 1;
      return processSnapshot(...(snapshots <= 2 ? ['91003 91002 501 S'] : []));
    },
    killImpl: (pid, signal) => {
      signals += 1;
      assert.equal(pid, -groupId);
      assert.equal(signal, 'SIGKILL');
    },
  });
  assert.equal(signals, 1);
  assert.equal(snapshots, 3);
  assert('after' in retirement);
  assert.equal(retirement.observationCount, 2);
  assert.equal(retirement.before.liveMemberCount, 1);
  assert.equal(retirement.after.liveMemberCount, 0);
});

test('a real detached command exit retires without signalling an empty group', {
  timeout: 10_000,
}, async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0);'], {
    detached: true,
    stdio: 'ignore',
  });
  const [exitCode, terminatedBy] = await once(child, 'close');
  assert.equal(exitCode, 0);
  assert.equal(terminatedBy, null);
  assert(child.pid !== undefined);
  const retirement = await retireOwnedProcessGroup(child.pid);
  assert.equal(retirement.signaled, false);
  assert.equal(retirement.before.liveMemberCount, 0);
});

test('a real descendant survives its detached leader exit and is retired from the owned group', {
  timeout: 10_000,
}, async t => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
const descendant = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); require("node:fs").writeSync(3, "ready");'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
descendant.once('error', error => { throw error; });
descendant.stdio[3].once('data', ready => {
  if (ready.toString() !== 'ready') throw new Error('Invalid descendant readiness');
  require('node:fs').writeSync(1, JSON.stringify({ groupId: process.pid, descendantPid: descendant.pid }));
  descendant.unref();
  process.exit(0);
});`,
    ],
    { detached: true, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await closed;
    assert(child.pid !== undefined);
    await retireOwnedProcessGroup(child.pid);
  });
  const output = Buffer.concat(await Array.fromAsync(child.stdout)).toString();
  const [exitCode, terminatedBy] = await closed;
  assert.equal(exitCode, 0);
  assert.equal(terminatedBy, null);
  const ids = JSON.parse(output);
  assert.equal(ids.groupId, child.pid);
  assert(child.pid !== undefined);
  const retirement = await retireOwnedProcessGroup(child.pid);
  assert('after' in retirement);
  assert.equal(retirement.signaled, true);
  assert(
    retirement.before.members.some(
      member => member.pid === ids.descendantPid && member.live,
    ),
  );
  assert.equal(retirement.after.liveMemberCount, 0);
});

test('a naturally exited unreaped session leader is verified as zombie and skipped', {
  timeout: 10_000,
}, async t => {
  const holder = spawn(
    'python3',
    [
      '-c',
      `
import os, signal, sys
signal.signal(signal.SIGCHLD, signal.SIG_DFL)
child = os.fork()
if child == 0:
    os.setsid()
    os.write(1, (str(os.getpid()) + "\\n").encode())
    os._exit(0)
try:
    sys.stdin.buffer.read(1)
finally:
    os.waitpid(child, 0)
`,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const closed = once(holder, 'close');
  const pidLine = new Promise((resolve, reject) => {
    let output = '';
    let settled = false;
    /** @param {unknown} error @param {string} [line] */
    const settle = (error, line) => {
      if (settled) return;
      settled = true;
      t.signal.removeEventListener('abort', abort);
      if (error !== undefined) reject(error);
      else resolve(line);
    };
    const abort = () =>
      settle(
        t.signal.reason ?? new Error('Zombie fixture readiness interrupted'),
      );
    t.signal.addEventListener('abort', abort, { once: true });
    if (t.signal.aborted) abort();
    holder.once('error', error => settle(error));
    holder.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.includes('\n'))
        settle(undefined, output.slice(0, output.indexOf('\n')));
    });
    holder.stdout.once('end', () =>
      settle(new Error('Zombie fixture ended before its PID')),
    );
  });
  try {
    let childPid;
    try {
      childPid = Number(await pidLine);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        await closed.catch(() => {});
        t.skip('The natural zombie control requires installed python3');
        return;
      }
      throw error;
    }
    assert(Number.isSafeInteger(childPid) && childPid > 1);
    let snapshot;
    let zombieObserved = false;
    const deadline = Date.now() + 5000;
    do {
      snapshot = inspectOwnedProcessGroup(childPid);
      zombieObserved = snapshot.members.some(
        member => member.pid === childPid && member.state[0] === 'Z',
      );
      if (zombieObserved) break;
      assert(
        Date.now() < deadline,
        'The real fork child must reach its unreaped zombie state',
      );
      await delay(20, undefined, { signal: t.signal });
    } while (!zombieObserved && Date.now() < deadline);
    assert(!snapshot.members.some(member => member.pid === holder.pid));
    assert(
      snapshot.members.some(
        member =>
          member.pid === childPid &&
          member.pgid === childPid &&
          member.state[0] === 'Z' &&
          !member.live,
      ),
    );
    const retirement = await retireOwnedProcessGroup(childPid);
    assert.equal(retirement.signaled, false);
    assert.equal(retirement.before.liveMemberCount, 0);
  } finally {
    holder.stdin.end();
    const [exitCode, terminatedBy] = await closed.catch(error => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return [null, null];
      throw error;
    });
    if (holder.pid !== undefined) {
      assert.equal(exitCode, 0);
      assert.equal(terminatedBy, null);
    }
  }
});

/** @param {import('node:test').TestContext} t @param {string} url @param {http.RequestOptions & {body?:string|Buffer}} [options] */
async function openResponse(t, url, { body, ...options } = {}) {
  const request = http.request(url, { agent: false, ...options });
  t.after(() => {
    request.destroy();
  });
  /** @type {Promise<http.IncomingMessage>} */
  const response = new Promise((resolve, reject) => {
    request.once('response', resolve);
    request.once('error', reject);
  });
  request.end(body);
  return { request, response: await response };
}

/** @param {number} port @returns {Promise<net.Server>} */
const bindLoopback = port =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });

test('concurrent port leases never carry one port and stay bound until released', async t => {
  const sets = await Promise.all([leasePorts(8), leasePorts(8), leasePorts(8)]);
  t.after(() => Promise.all(sets.map(set => set.release())));
  const ports = sets.flatMap(set => set.ports);
  assert.equal(new Set(ports).size, ports.length);
  // A held lease is a real bound socket, so the kernel cannot offer its port
  // to anyone else - which is exactly what the released-then-bind shape could.
  for (const port of ports)
    await assert.rejects(bindLoopback(port), { code: 'EADDRINUSE' });
  for (const set of sets) {
    assert.equal(set.bound, true);
    await set.release();
    assert.equal(set.bound, false);
  }
});

test('a port lease is never released before its child binds', async t => {
  const lease = await leasePort();
  t.after(() => lease.release());
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import net from 'node:net';
const port = Number(process.argv[1]);
process.stdin.once('data', () => {
  const server = net.createServer();
  server.once('error', error => {
    process.stdout.write(JSON.stringify({ bound: false, code: error.code }) + '\\n');
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(JSON.stringify({ bound: true, port: server.address().port }) + '\\n');
    server.close();
  });
});
process.stdout.write('ready\\n');
`,
      String(lease.port),
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
  });
  const lines = (async function* read() {
    let buffered = '';
    for await (const chunk of child.stdout) {
      buffered += chunk;
      while (buffered.includes('\n')) {
        const end = buffered.indexOf('\n');
        yield buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
      }
    }
  })();
  assert.equal((await lines.next()).value, 'ready');
  // The child is up and waiting. While the lease is held nobody can take the
  // port, and only the release lets the child's bind succeed - which is the
  // ordering the released-then-bind shape could not guarantee.
  assert.equal(lease.bound, true);
  await assert.rejects(bindLoopback(lease.port), { code: 'EADDRINUSE' });
  await lease.release();
  child.stdin.end('bind\n');
  const result = await lines.next();
  assert.equal(result.done, false);
  assert.deepEqual(JSON.parse(result.value), {
    bound: true,
    port: lease.port,
  });
});

test('HTTP bridge uses the compiled origin port and releases it after native forwarding', {
  timeout: 5000,
}, async t => {
  const lease = await leasePort();
  t.after(() => lease.release());
  const { port } = lease;
  const nativeSnapshot = '{"native":"opaque snapshot bytes"}';
  let dispatchCalls = 0;
  await lease.release();
  const bridge = await startBridge(
    {
      async dispatchFetch(url, options) {
        dispatchCalls++;
        assert.equal(
          url,
          'https://octane-worker-proof.invalid/snapshot?locale=en',
        );
        assert.equal(options.method, 'POST');
        assert(options.body !== undefined);
        assert.equal(options.body.toString(), nativeSnapshot);
        assert.equal(
          options.headers['x-native-authority'],
          'compiled-publisher',
        );
        return new Response(nativeSnapshot, {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
    'octane-worker-proof',
    { port },
  );
  let closed = false;
  t.after(async () => {
    if (!closed) await bridge.close();
  });
  assert.equal(bridge.url, `http://127.0.0.1:${port}`);
  const { response } = await openResponse(
    t,
    `${bridge.url}/snapshot?locale=en`,
    {
      method: 'POST',
      headers: { 'x-native-authority': 'compiled-publisher' },
      body: nativeSnapshot,
    },
  );
  assert.equal(response.statusCode, 202);
  assert.equal(
    Buffer.concat(await Array.fromAsync(response)).toString(),
    nativeSnapshot,
  );
  assert.equal(dispatchCalls, 1);
  const [record] = bridge.evidence;
  assert(record !== undefined && !('bridgeError' in record));
  assert.equal(record.path, '/snapshot?locale=en');
  await bridge.close();
  closed = true;
  await assert.rejects(openResponse(t, bridge.url), { code: 'ECONNREFUSED' });
  const replacement = http.createServer();
  await new Promise((resolve, reject) => {
    replacement.once('error', reject);
    replacement.listen(port, '127.0.0.1', () => resolve(undefined));
  });
  await new Promise((resolve, reject) =>
    replacement.close(error =>
      error !== undefined ? reject(error) : resolve(undefined),
    ),
  );
});

test('HTTP bridge forwards native redirects for the browser to follow', async t => {
  /** @type {string[]} */
  const targetRequests = [];
  const target = http.createServer((incoming, outgoing) => {
    assert(incoming.url !== undefined);
    targetRequests.push(incoming.url);
    if (incoming.url === '/en/') {
      outgoing.writeHead(302, { location: '/en' });
      outgoing.end();
    } else {
      outgoing.end(`canonical page: ${incoming.url}`);
    }
  });
  await new Promise((resolve, reject) => {
    target.once('error', reject);
    target.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  t.after(async () => {
    target.closeAllConnections();
    await new Promise((resolve, reject) =>
      target.close(error =>
        error !== undefined ? reject(error) : resolve(undefined),
      ),
    );
  });
  const address = target.address();
  assert(address !== null && typeof address !== 'string');
  const targetOrigin = `http://127.0.0.1:${address.port}`;
  const bridge = await startBridge(
    {
      async dispatchFetch(input, options) {
        const url = new URL(input);
        assert.equal(options.method, 'GET');
        assert.equal(options.body, undefined);
        const init = {
          method: options.method,
          signal: options.signal,
          redirect: options.redirect,
        };
        return fetch(`${targetOrigin}${url.pathname}${url.search}`, init);
      },
    },
    'octane-worker-proof',
  );
  t.after(() => bridge.close());

  const redirect = await fetch(`${bridge.url}/en/`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/en');
  await redirect.arrayBuffer();
  assert.deepEqual(targetRequests, ['/en/']);

  const page = await fetch(`${bridge.url}/en/`);
  assert.equal(page.status, 200);
  assert.equal(page.url, `${bridge.url}/en`);
  assert.equal(await page.text(), 'canonical page: /en');
  assert.deepEqual(targetRequests, ['/en/', '/en/', '/en']);
  assert.deepEqual(
    bridge.evidence.map(record => {
      assert(!('bridgeError' in record));
      return { path: record.path, status: record.status };
    }),
    [
      { path: '/en/', status: 302 },
      { path: '/en/', status: 302 },
      { path: '/en', status: 200 },
    ],
  );
});

test('HTTP bridge rejects invalid compiled origin ports before dispatch', async t => {
  for (const port of [-1, 65536, 1.5, NaN, Infinity, '8080', null]) {
    await assert.rejects(
      async () => {
        const unexpectedBridge = await startBridge(
          {
            async dispatchFetch() {
              assert.fail('An invalid port must not dispatch');
            },
          },
          'octane-worker-proof',
          { port },
        );
        t.after(() => unexpectedBridge.close());
      },
      { code: 'ERR_ASSERTION' },
    );
  }
});

test('HTTP bridge refuses an occupied compiled port without dispatching', {
  timeout: 5000,
}, async t => {
  const owner = http.createServer();
  await new Promise((resolve, reject) => {
    owner.once('error', reject);
    owner.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  t.after(
    () =>
      new Promise((resolve, reject) =>
        owner.close(error =>
          error !== undefined ? reject(error) : resolve(undefined),
        ),
      ),
  );
  const address = owner.address();
  assert(address !== null && typeof address !== 'string');
  const { port } = address;
  await assert.rejects(
    async () => {
      const unexpectedBridge = await startBridge(
        {
          async dispatchFetch() {
            throw new Error('must not dispatch');
          },
        },
        'octane-worker-proof',
        { port },
      );
      t.after(() => unexpectedBridge.close());
    },
    { code: 'EADDRINUSE' },
  );
  assert.equal(owner.listening, true);
});

test('HTTP bridge preserves binary action requests and native response metadata', {
  timeout: 5000,
}, async t => {
  const requestBody = Buffer.from([0, 255, 128, 13, 10, 45, 0]);
  const responseBody = Buffer.from([255, 0, 129, 10, 13, 254]);
  const cookies = [
    'first=one; Path=/; HttpOnly',
    'second=two; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/',
  ];
  let dispatchCalls = 0;
  const bridge = await startBridge(
    {
      async dispatchFetch(url, options) {
        dispatchCalls += 1;
        assert.equal(typeof url, 'string');
        assert.equal(url, 'https://react-rsc-proof.invalid/action?value=%2F');
        assert.equal(options.method, 'POST');
        assert.deepEqual(options.body, requestBody);
        assert.equal(
          options.headers['content-type'],
          'application/octet-stream',
        );
        assert.equal(options.headers['x-rsc-action'], 'compiled-action-id');
        assert.equal(options.headers.cookie, 'request=kept');
        assert.equal(options.signal.aborted, false);
        const headers = new Headers({
          'content-type': 'application/octet-stream',
          'x-native-response': 'preserved',
        });
        for (const cookie of cookies) headers.append('set-cookie', cookie);
        return new Response(responseBody, {
          status: 207,
          statusText: 'Native Multi-Status',
          headers,
        });
      },
    },
    'react-rsc-proof',
  );
  t.after(() => bridge.close());

  const { response } = await openResponse(t, `${bridge.url}/action?value=%2F`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': requestBody.length,
      'x-rsc-action': 'compiled-action-id',
      cookie: 'request=kept',
    },
    body: requestBody,
  });
  assert.equal(response.statusCode, 207);
  assert.equal(response.statusMessage, 'Native Multi-Status');
  assert.equal(response.headers['content-type'], 'application/octet-stream');
  assert.equal(response.headers['x-native-response'], 'preserved');
  assert.deepEqual(response.headers['set-cookie'], cookies);
  assert.deepEqual(
    Buffer.concat(await Array.fromAsync(response)),
    responseBody,
  );
  assert.equal(dispatchCalls, 1);
  assert.equal(bridge.evidence.length, 1);
  const [record] = bridge.evidence;
  assert(record !== undefined && !('bridgeError' in record));
  assert.equal(record.requestByteLength, requestBody.length);
  assert.equal(
    record.requestSha256,
    createHash('sha256').update(requestBody).digest('hex'),
  );
  assert.equal(record.action, 'compiled-action-id');
  assert.equal(record.status, 207);
});

test('HTTP bridge delivers stream bytes before the native response finishes', {
  timeout: 5000,
}, async t => {
  const first = Buffer.from('first-flight-chunk');
  const last = Buffer.from('last-flight-chunk');
  /** @type {ReadableStreamDefaultController<Uint8Array>|undefined} */
  let streamController;
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;
      controller.enqueue(first);
    },
  });
  const bridge = await startBridge(
    {
      async dispatchFetch() {
        return new Response(stream, {
          headers: { 'content-type': 'text/x-component' },
        });
      },
    },
    'react-rsc-proof',
  );
  t.after(() => bridge.close());

  const { response } = await openResponse(t, `${bridge.url}/composite`, {
    headers: { 'x-rsc-tree': 'true' },
  });
  const iterator = response[Symbol.asyncIterator]();
  const received = [];
  let receivedLength = 0;
  while (receivedLength < first.length) {
    const chunk = await iterator.next();
    assert.equal(chunk.done, false);
    received.push(chunk.value);
    receivedLength += chunk.value.length;
  }
  assert.deepEqual(Buffer.concat(received), first);
  assert.equal(response.complete, false);
  const [record] = bridge.evidence;
  assert(record !== undefined && !('bridgeError' in record));
  assert.equal(record.tree, 'true');

  assert(streamController !== undefined);
  streamController.enqueue(last);
  streamController.close();
  while (true) {
    const chunk = await iterator.next();
    if (chunk.done === true) break;
    received.push(chunk.value);
  }
  assert.deepEqual(Buffer.concat(received), Buffer.concat([first, last]));
  assert.equal(response.complete, true);
  assert(!bridge.evidence.some(record => 'bridgeError' in record));
});

test('HTTP disconnect aborts the dispatched request and cancels its response stream', {
  timeout: 5000,
}, async t => {
  const aborted = Promise.withResolvers();
  const canceled = Promise.withResolvers();
  /** @type {AbortSignal|undefined} */
  let dispatchSignal;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('stream-is-open'));
    },
    cancel(reason) {
      canceled.resolve(reason);
    },
  });
  const bridge = await startBridge(
    {
      async dispatchFetch(_url, options) {
        dispatchSignal = options.signal;
        dispatchSignal.addEventListener(
          'abort',
          () => aborted.resolve(undefined),
          {
            once: true,
          },
        );
        return new Response(stream);
      },
    },
    'react-rsc-proof',
  );
  t.after(() => bridge.close());

  const { request, response } = await openResponse(t, bridge.url);
  response.once('error', () => {});
  const first = await response[Symbol.asyncIterator]().next();
  assert.equal(first.done, false);
  assert(dispatchSignal !== undefined);
  assert.equal(dispatchSignal.aborted, false);
  request.destroy();
  await aborted.promise;
  await canceled.promise;
  assert.equal(dispatchSignal.aborted, true);
  assert(!bridge.evidence.some(record => 'bridgeError' in record));
});

test('HTTP bridge preserves HEAD and stops accepting requests after closure', {
  timeout: 5000,
}, async t => {
  let dispatchCalls = 0;
  let closed = false;
  const bridge = await startBridge(
    {
      async dispatchFetch(_url, options) {
        dispatchCalls += 1;
        assert.equal(options.method, 'HEAD');
        assert.equal(Object.hasOwn(options, 'body'), false);
        return new Response(null, { status: 405, headers: { allow: 'POST' } });
      },
    },
    'react-rsc-proof',
  );
  t.after(async () => {
    if (!closed) await bridge.close();
  });

  const { response } = await openResponse(t, bridge.url, { method: 'HEAD' });
  assert.equal(response.statusCode, 405);
  assert.equal(response.headers.allow, 'POST');
  assert.equal(Buffer.concat(await Array.fromAsync(response)).length, 0);
  await bridge.close();
  closed = true;
  await assert.rejects(openResponse(t, bridge.url), { code: 'ECONNREFUSED' });
  assert.equal(dispatchCalls, 1);
});
