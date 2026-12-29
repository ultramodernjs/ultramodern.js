const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const { resolvePackage } = require('./resolve-package.cjs');
const [, , fixture, expectedVersion] = process.argv;
assert(fixture, 'Expected fixture directory');
assert(expectedVersion, 'Expected the qualified ws version');
const fixtureRequire = createRequire(path.join(fixture, 'package.json'));
const WebSocket = fixtureRequire('isomorphic-ws');
const NativeWebSocket = fixtureRequire('ws');
assert.equal(
  WebSocket,
  NativeWebSocket,
  'Node wrapper must expose the actual ws implementation',
);
const { version } = resolvePackage(fixtureRequire, 'ws').manifest;
assert.equal(version, expectedVersion);
assert.equal(
  resolvePackage(fixtureRequire, 'isomorphic-ws').manifest.peerDependencies.ws,
  '*',
);
const timeout = setTimeout(() => {
  console.error('websocket runtime timeout');
  process.exit(1);
}, 10000);
/** @typedef {import('node:events').EventEmitter & {send(data: string): void, ping(data: string): void, close(code: number, reason: string): void, terminate(): void}} Socket */
/** @type {Socket | undefined} */
let client;
/** @type {import('node:events').EventEmitter & {clients: Set<Socket>, address(): import('node:net').AddressInfo | string | null, close(callback?: (error?: Error) => void): void}} */
const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
(async () => {
  await once(server, 'listening');
  const connection = once(server, 'connection');
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  assert(client !== undefined && client instanceof WebSocket);
  const [peer] = await connection;
  assert(peer instanceof WebSocket);
  await once(client, 'open');
  const serverMessage = once(peer, 'message');
  client.send('client-to-server');
  const [received] = await serverMessage;
  assert.equal(received.toString(), 'client-to-server');
  const clientMessage = once(client, 'message');
  peer.send('server-to-client');
  assert.equal((await clientMessage)[0].toString(), 'server-to-client');
  const serverPong = once(peer, 'pong');
  peer.ping('server-ping');
  assert.equal((await serverPong)[0].toString(), 'server-ping');
  const clientPong = once(client, 'pong');
  client.ping('client-ping');
  assert.equal((await clientPong)[0].toString(), 'client-ping');
  const serverClose = once(peer, 'close');
  const clientClose = once(client, 'close');
  client.close(1000, 'qualified');
  for (const closed of await Promise.all([serverClose, clientClose])) {
    assert.equal(closed[0], 1000);
    assert.equal(closed[1].toString(), 'qualified');
  }
  await new Promise((resolve, reject) =>
    server.close(error =>
      error !== undefined ? reject(error) : resolve(undefined),
    ),
  );
  console.log(
    JSON.stringify({
      version,
      wrapperIdentity: true,
      bidirectionalSend: true,
      bidirectionalPingPong: true,
      close: { code: 1000, reason: 'qualified' },
    }),
  );
})()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    clearTimeout(timeout);
    client?.terminate();
    for (const peer of server.clients) peer.terminate();
    server.close();
  });
