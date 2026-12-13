// M08 audit, main a594358. Run ONLY in the designated remote disposable container:
// pnpm --filter napcat-test run test --run m08WsProtocolAudit.test.ts
// Red assertions are intentional findings, not test.fails/skip. No accounts or external endpoints.
// The network barrel re-exports HTTP adapters; mock only its enum boundary.
// Vitest has no @/napcat-protocol alias: import its type-only-dependent leaves relatively.
// StreamBasic must load before OneBotAction because those two modules form a runtime cycle.
import '../napcat-onebot/action/stream/StreamBasic';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { OB11WebSocketServerAdapter } from '../napcat-onebot/network/websocket-server';
import { OB11WebSocketClientAdapter } from '../napcat-onebot/network/websocket-client';
import { OneBotAction, type OneBotRequestToolkit } from '../napcat-onebot/action/OneBotAction';
import type { WebsocketClientConfig, WebsocketServerConfig } from '../napcat-onebot/config/config';
import { BaseAction, createActionMap } from '../napcat-protocol/action';
import { NapCatProtocolMessageEvent } from '../napcat-protocol/event/NapCatProtocolEvent';

vi.mock('@/napcat-onebot/network/index', () => ({
  OB11NetworkReloadType: { Normal: 0, ConfigChange: 1, NetWorkReload: 2, NetWorkClose: 3, NetWorkOpen: 4 },
}));

type Packet = Record<string, any>;
type ReverseInternals = {
  connection: WebSocket | null;
  handleMessage: (message: RawData) => Promise<void>;
};
const sockets = new Set<WebSocket>();
const servers = new Set<WebSocketServer>();
const adapters: Array<OB11WebSocketServerAdapter | OB11WebSocketClientAdapter> = [];
const extraIntervals = new Set<ReturnType<typeof setInterval>>();

function deferred<T> () {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(_resolve => { resolve = _resolve; });
  return { promise, resolve };
}

async function bounded<T> (promise: Promise<T>, label: string, timeout = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(label)), timeout); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function track (socket: WebSocket) {
  sockets.add(socket);
  socket.on('error', () => {}); // individual probes assert the relevant error separately
  return socket;
}
function inbox (socket: WebSocket) {
  const packets: Packet[] = [];
  socket.on('message', data => packets.push(JSON.parse(data.toString())));
  return {
    packets,
    async take (predicate: (packet: Packet) => boolean) {
      const find = () => packets.find(predicate);
      const end = Date.now() + 2000;
      while (!find() && Date.now() < end) await pause(5);
      const packet = find();
      if (!packet) throw new Error(`Missing expected WS packet; received ${JSON.stringify(packets)}`);
      packets.splice(packets.indexOf(packet), 1);
      return packet;
    },
  };
}

async function opened (socket: WebSocket) {
  if (socket.readyState === WebSocket.OPEN) return;
  await bounded(new Promise<void>((resolve, reject) => {
    const onOpen = () => { socket.off('error', onError); resolve(); };
    const onError = (error: Error) => { socket.off('open', onOpen); reject(error); };
    socket.once('open', onOpen);
    socket.once('error', onError);
  }), 'WS open timeout');
}

async function closed (socket: WebSocket) {
  if (socket.readyState === WebSocket.CLOSED) return;
  await bounded(new Promise<void>(resolve => socket.once('close', () => resolve())), 'WS close timeout');
}

async function listening (server: WebSocketServer) {
  if (server.address()) return;
  await bounded(new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  }), 'WS listen timeout');
}

function url (server: WebSocketServer) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback TCP listener');
  return `ws://127.0.0.1:${address.port}`;
}

function fixture () {
  const logger = { log: vi.fn(), logError: vi.fn(), logWarn: vi.fn(), logDebug: vi.fn() };
  const core = { context: { logger }, selfInfo: { uin: '12345', uid: 'audit-only', online: true } };
  class AuditAction extends OneBotAction<Record<string, unknown>, unknown> {
    run = vi.fn(async (payload: Record<string, unknown>, _req: OneBotRequestToolkit): Promise<unknown> => payload);
    async _handle (payload: Record<string, unknown>, _name: string, _config: unknown, req: OneBotRequestToolkit) {
      return this.run(payload, req);
    }
  }
  const action = new AuditAction({} as never, core as never);
  const actions = new Map([['audit', action]]);
  return { core, logger, action, actions };
}

async function forward (overrides: Partial<WebsocketServerConfig> = {}) {
  const f = fixture();
  const config: WebsocketServerConfig = {
    name: 'm08-forward',
    enable: true,
    host: '127.0.0.1',
    port: 0,
    token: 'fixture-secret',
    heartInterval: 0,
    messagePostFormat: 'array',
    reportSelfMessage: false,
    enableForcePushEvent: true,
    debug: false,
    ...overrides,
  };
  const adapter = new OB11WebSocketServerAdapter(config.name, config, f.core as never, {} as never, f.actions as never);
  adapters.push(adapter);
  const server = adapter.wsServer!;
  servers.add(server);
  server.on('connection', socket => track(socket));
  await listening(server);
  adapter.open();
  const base = url(server);
  async function connect (path = '/', headers: Record<string, string> = { Authorization: 'Bearer fixture-secret' }) {
    const socket = track(new WebSocket(base + path, { headers, handshakeTimeout: 1000 }));
    const messages = inbox(socket);
    await opened(socket);
    return { socket, ...messages };
  }
  return { ...f, adapter, server, connect, config };
}

async function reverse (
  overrides: Partial<WebsocketClientConfig> = {},
  authorize: (request: IncomingMessage) => boolean = () => true
) {
  const f = fixture();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: info => authorize(info.req) });
  servers.add(server);
  const peers: Array<{ socket: WebSocket; request: IncomingMessage; packets: Packet[]; take: ReturnType<typeof inbox>['take'] }> = [];
  server.on('connection', (socket, request) => { peers.push({ socket: track(socket), request, ...inbox(socket) }); });
  await listening(server);
  const config: WebsocketClientConfig = {
    name: 'm08-reverse',
    enable: true,
    url: url(server),
    token: 'fixture-secret',
    reconnectInterval: 40,
    heartInterval: 0,
    messagePostFormat: 'array',
    reportSelfMessage: false,
    debug: false,
    ...overrides,
  };
  const adapter = new OB11WebSocketClientAdapter(config.name, config, f.core as never, {} as never, f.actions as never);
  adapters.push(adapter);
  const internals = adapter as unknown as ReverseInternals;
  await adapter.open();
  if (internals.connection) track(internals.connection);
  async function peer (index: number) {
    const end = Date.now() + 2000;
    while (!peers[index] && Date.now() < end) await pause(5);
    const result = peers[index];
    if (!result) throw new Error(`Missing reverse connection ${index}`);
    if (internals.connection) track(internals.connection);
    return result;
  }
  const first = await peer(0);
  await first.take(packet => packet['meta_event_type'] === 'lifecycle');
  return { ...f, adapter, internals, server, config, peers, peer, first };
}

afterEach(async () => {
  // Closing is deliberately not assumed to wait for TCP teardown. Own every test socket.
  for (const adapter of adapters.splice(0)) await adapter.close();
  for (const timer of extraIntervals) clearInterval(timer);
  extraIntervals.clear();
  for (const server of servers) for (const socket of server.clients) track(socket);
  for (const socket of sockets) {
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }
  await Promise.all([...sockets].map(socket => closed(socket)));
  await Promise.all([...servers].map(server => bounded(new Promise<void>(resolve => server.close(() => resolve())), 'Server cleanup timeout')));
  sockets.clear();
  servers.clear();
  // Production retry timers are not exposed/cancelled; let the 40ms fixture timers observe disabled state.
  await pause(60);
  vi.restoreAllMocks();
});

describe('M08 forward WebSocket authorization and lifecycle', () => {
  test.each([
    ['/', { Authorization: 'Bearer fixture-secret' }],
    ['/?access_token=fixture-secret', {}],
    ['/api/?access_token=fixture-secret', {}],
  ] as const)('accepts configured token via %s %j', async (path, headers) => {
    const f = await forward();
    const client = await f.connect(path, headers);
    client.socket.send(JSON.stringify({ action: 'audit', params: { source: 'local' }, echo: 0 }));
    expect(await client.take(packet => packet['echo'] === 0)).toMatchObject({ status: 'ok', data: { source: 'local' }, retcode: 0 });
    expect(f.action.run).toHaveBeenCalledOnce();
  });

  test.each([
    ['/', {}],
    ['/?access_token=wrong', { Authorization: 'Bearer fixture-secret' }],
    ['/', { Authorization: 'Bearer wrong' }],
  ] as const)('rejects invalid authorization before dispatch: %s %j', async (path, headers) => {
    const f = await forward();
    const client = await f.connect(path, headers);
    if (client.socket.readyState === WebSocket.OPEN) client.socket.send(JSON.stringify({ action: 'audit' }));
    expect(await client.take(packet => packet['retcode'] === 1403)).toMatchObject({ status: 'failed' });
    await closed(client.socket);
    expect(f.action.run).not.toHaveBeenCalled();
    expect(f.adapter.wsClients).toHaveLength(0);
    expect(f.adapter.wsClientWithEvent).toHaveLength(0);
  });

  test('allows an explicitly empty token', async () => {
    const f = await forward({ token: '' });
    const client = await f.connect('/', {});
    expect(await client.take(packet => packet['meta_event_type'] === 'lifecycle')).toMatchObject({ sub_type: 'connect', self_id: 12345 });
  });

  test('keeps /api free of lifecycle, heartbeat and business events', async () => {
    const f = await forward({ heartInterval: 15 });
    const api = await f.connect('/api?access_token=fixture-secret', {});
    const events = await f.connect('/');
    await events.take(packet => packet['meta_event_type'] === 'lifecycle');
    const event = { post_type: 'notice', marker: 'audit-only' };
    await f.adapter.onEvent(event as never);
    expect(await events.take(packet => packet['marker'] === 'audit-only')).toEqual(event);
    expect(await events.take(packet => packet['meta_event_type'] === 'heartbeat')).toMatchObject({ interval: 15, status: { online: true, good: true } });
    expect(api.packets).toEqual([]);
    events.socket.close();
    await closed(events.socket);
    await pause(20);
    expect(f.adapter.isActive).toBe(false);
    expect(f.adapter.wsClients).toHaveLength(1);
  });

  test('WS-F01: direct reload disable/enable on the same adapter must restore its listener', async () => {
    const f = await forward();
    const stopped = new Promise<void>(resolve => f.server.once('close', resolve));
    await f.adapter.reload({ ...f.config, enable: false });
    await bounded(stopped, 'Forward listener did not close');
    await f.adapter.reload({ ...f.config, enable: true });
    expect(f.adapter.isEnable).toBe(true);
    // a594358: open() changes only isEnable; the old WebSocketServer remains closed.
    // Trigger: direct adapter.reload(), or OB11NetworkManager.readloadAdapter() retaining this instance.
    // WebUI's normal update path removes a disabled adapter and later creates a new one;
    // this probe does not establish a failure of that ordinary toggle path.
    expect(f.adapter.wsServer?.address(), 'enabled adapter must own a live listener').not.toBeNull();
  });

  test('WS-F02: malformed Host must not reject the async authorization callback', async () => {
    const f = await forward();
    const listener = f.server.listeners('connection')[0]!;
    f.server.removeListener('connection', listener as never);
    const outcome = deferred<unknown>();
    // Observe the real async callback so the defect does not become an unrelated Vitest unhandled rejection.
    f.server.on('connection', (socket, request) => {
      Promise.resolve(listener.call(f.server, socket, request)).then(
        () => outcome.resolve(undefined), error => outcome.resolve(error)
      );
    });
    await f.connect('/', { Host: '[', Authorization: 'Bearer wrong' });
    expect(await bounded(outcome.promise, 'Authorization callback timeout')).toBeUndefined();
  });
});

describe.each(['forward', 'reverse'] as const)('M08 %s action contracts on real sockets', kind => {
  async function session () {
    if (kind === 'forward') {
      const f = await forward();
      return { ...f, client: await f.connect('/api') };
    }
    const f = await reverse();
    return { ...f, client: f.first };
  }

  test('rejects malformed envelopes and unknown actions while preserving echo', async () => {
    const { client, action } = await session();
    for (const raw of ['{', 'null', '[]', '42']) {
      client.socket.send(raw);
      expect(await client.take(packet => packet['retcode'] === 1400)).toMatchObject({ status: 'failed' });
    }
    for (const echo of [null, false, 0, '', [], { request: 7 }]) {
      for (const [request, code] of [
        [{ action: 'audit', params: [] }, 1400],
        [{ action: 'missing-audit-action' }, 1404],
        [{ action: 'audit', params: { value: 1 } }, 0],
      ] as const) {
        client.socket.send(JSON.stringify({ ...request, echo }));
        const reply = await client.take(packet => packet['retcode'] === code);
        expect(reply['echo']).toEqual(echo);
      }
    }
    expect(action.run).toHaveBeenCalledTimes(6);
  });

  test('contains action exceptions and keeps the socket usable', async () => {
    const { client, action } = await session();
    action.run.mockRejectedValueOnce(new Error('fixture native refusal'));
    client.socket.send(JSON.stringify({ action: 'audit', echo: 'failure' }));
    expect(await client.take(packet => packet['echo'] === 'failure')).toMatchObject({ status: 'failed', retcode: 1200, message: 'fixture native refusal' });
    client.socket.send(JSON.stringify({ action: 'audit', echo: 'next' }));
    expect(await client.take(packet => packet['echo'] === 'next')).toMatchObject({ status: 'ok', retcode: 0 });
  });

  test('preserves echo on stream chunks and final responses', async () => {
    const { client, action } = await session();
    action.useStream = true;
    action.run.mockImplementationOnce(async (_payload, req) => {
      await req.send({ type: 'stream' as never, data: 'chunk' });
      return { type: 'response', data: 'done' };
    });
    client.socket.send(JSON.stringify({ action: 'audit', echo: { request: 8 } }));
    for (const type of ['stream', 'response']) {
      expect(await client.take(packet => packet['data']?.type === type)).toMatchObject({
        status: 'ok', echo: { request: 8 }, stream: 'stream-action',
      });
    }
  });
});

describe('M08 reverse WebSocket lifecycle and reconnect', () => {
  test('sends authorization/identity headers, dynamic heartbeat and stops after close', async () => {
    const f = await reverse({ heartInterval: 15 }, request => request.headers.authorization === 'Bearer fixture-secret');
    expect(f.first.request.headers).toMatchObject({ authorization: 'Bearer fixture-secret', 'x-self-id': '12345', 'x-client-role': 'Universal', 'user-agent': 'OneBot/11' });
    await f.adapter.onEvent({ post_type: 'notice', marker: 'reverse-event' } as never);
    expect(await f.first.take(packet => packet['marker'] === 'reverse-event')).toMatchObject({ post_type: 'notice' });
    expect(await f.first.take(packet => packet['meta_event_type'] === 'heartbeat')).toMatchObject({ interval: 15, status: { online: true } });
    f.core.selfInfo.online = false;
    expect(await f.first.take(packet => packet['status']?.online === false)).toMatchObject({ meta_event_type: 'heartbeat', interval: 15 });
    f.adapter.close();
    await closed(f.first.socket);
    await pause(100);
    expect(f.peers).toHaveLength(1);
    expect(f.adapter.isActive).toBe(false);
  });

  test('reconnects after remote close and emits a fresh lifecycle', async () => {
    const f = await reverse();
    f.first.socket.close();
    const second = await f.peer(1);
    expect(await second.take(packet => packet['meta_event_type'] === 'lifecycle')).toMatchObject({ sub_type: 'connect' });
    expect(f.adapter.isActive).toBe(true);
  });

  test('retries after handshake rejection and authenticates the next connection', async () => {
    let attempts = 0;
    const f = await reverse({}, request => {
      attempts++;
      return attempts > 1 && request.headers.authorization === 'Bearer fixture-secret';
    });
    expect(attempts).toBe(2);
    expect(f.adapter.isActive).toBe(true);
    expect(f.logger.logError).toHaveBeenCalled();
  });

  test('WS-R01: an old close callback must not erase the replacement connection', async () => {
    const f = await reverse();
    const old = f.internals.connection!;
    const oldClosed = closed(old);
    f.adapter.close();
    await f.adapter.open();
    const replacement = track(f.internals.connection!);
    await oldClosed;
    await opened(replacement);
    // Old close handler sees isEnable=true again, clears this.connection and queues another connection.
    expect(f.internals.connection).toBe(replacement);
  });

  test('WS-R02: a delayed response must not migrate to the next connection', async () => {
    const f = await reverse();
    const entered = deferred<void>();
    const release = deferred<void>();
    const settled = deferred<void>();
    const handle = f.internals.handleMessage.bind(f.adapter);
    vi.spyOn(f.internals, 'handleMessage').mockImplementation(message => {
      const task = handle(message);
      task.then(() => settled.resolve(), () => settled.resolve()); // safely observe either fixed or faulty behavior
      return task;
    });
    f.action.run.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return { private_result: 'old-session-only' }; });
    f.first.socket.send(JSON.stringify({ action: 'audit', echo: 'old-request' }));
    await bounded(entered.promise, 'Action did not start');
    const oldClosed = closed(f.internals.connection!);
    f.first.socket.terminate();
    await oldClosed;
    const second = await f.peer(1);
    await second.take(packet => packet['meta_event_type'] === 'lifecycle');
    release.resolve();
    await bounded(settled.promise, 'Delayed action did not finish');
    // Use a later response as a TCP ordering barrier, not a sleep-based absence assertion.
    second.socket.send(JSON.stringify({ action: 'audit', echo: 'barrier' }));
    await second.take(packet => packet['echo'] === 'barrier');
    expect(second.packets.filter(packet => packet['echo'] === 'old-request')).toEqual([]);
  });

  test('WS-R03: a reply after explicit close must not leave an unhandled dispatch rejection', async () => {
    const f = await reverse();
    const entered = deferred<void>();
    const release = deferred<void>();
    const settled = deferred<unknown>();
    const handle = f.internals.handleMessage.bind(f.adapter);
    vi.spyOn(f.internals, 'handleMessage').mockImplementation(message => {
      const task = handle(message);
      // Observe rejection without replacing either the message listener or dispatch implementation.
      task.then(() => settled.resolve(undefined), error => settled.resolve(error));
      return task;
    });
    f.action.run.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return { done: true }; });
    f.first.socket.send(JSON.stringify({ action: 'audit' }));
    await bounded(entered.promise, 'Action did not start');
    const old = f.internals.connection!;
    f.adapter.close();
    await closed(old);
    f.logger.logError.mockClear();
    release.resolve();
    const failure = await bounded(settled.promise, 'Closed-socket dispatch did not finish');
    await Promise.resolve();
    expect(failure === undefined || f.logger.logError.mock.calls.some(args => args.includes(failure)),
      'a closed-socket failure must be contained or logged by the production listener').toBe(true);
  });

  test('WS-R04: opening during reconnect must not leak a second heartbeat timer', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const f = await reverse({ heartInterval: 10000 });
    const oldClosed = closed(f.internals.connection!);
    f.first.socket.terminate();
    await oldClosed;
    await f.adapter.open();
    if (f.internals.connection) track(f.internals.connection);
    const handles = intervals.mock.results.filter(result => result.type === 'return').map(result => result.value);
    handles.forEach(timer => extraIntervals.add(timer));
    expect(handles, 'one adapter must have only one heartbeat interval across reconnect').toHaveLength(1);
  });
});

describe('M08 private protocol action/event contract and implementation gaps', () => {
  // One confirmed static implementation gap, represented by P01 below:
  // - config/config.ts:46-49 permits enable=true and network configuration;
  // - index.ts:45-46 creates an empty action map and network manager;
  // - index.ts:85-89 never registers a concrete transport before openAllAdapters();
  // - network/adapter.ts:8-32 exposes only the abstract transport contract;
  // - action/index.ts:44-50 registers no actions.
  // P03's former source-name regex is not an executable contract and has been removed.
  // P04's echo assertions have been removed: BaseAction.handle(params) has no echo contract.
  // Private wire echo, authentication, heartbeat/reconnect and event delivery remain uncovered:
  // there is no concrete transport/request dispatcher to exercise. The event probe below covers
  // metadata and serialization of the real base class with a test subclass, not a wire implementation.
  class PrivateAction extends BaseAction<unknown, unknown> {
    actionName = 'audit';
    run = vi.fn(async (payload: unknown): Promise<unknown> => payload);
    protected _handle (payload: unknown) { return this.run(payload); }
  }

  test('wraps action success and ordinary exceptions without a real core', async () => {
    const action = new PrivateAction({} as never, {} as never);
    expect(await action.handle({ value: 1 })).toEqual({ status: 'ok', retcode: 0, data: { value: 1 } });
    action.run.mockRejectedValueOnce(new Error('fixture failure'));
    expect(await action.handle({})).toEqual({ status: 'failed', retcode: -1, data: null, message: 'fixture failure' });
  });

  test('P01: private protocol implementation skeleton has no registered actions', () => {
    // a594358 returns an empty map; this is an implementation gap, not a bypass of authentication.
    expect(createActionMap({} as never, {} as never).size).toBeGreaterThan(0);
  });

  test('P02: a void action must retain the required data key on the wire', async () => {
    const action = new PrivateAction({} as never, {} as never);
    action.run.mockResolvedValueOnce(undefined);
    expect(JSON.parse(JSON.stringify(await action.handle({}))))
      .toEqual({ status: 'ok', retcode: 0, data: null });
  });

  test('P05: an unstringifiable thrown value must still become a failed action response', async () => {
    const action = new PrivateAction({} as never, {} as never);
    action.run.mockRejectedValueOnce(Object.create(null));
    await expect(action.handle({})).resolves.toMatchObject({ status: 'failed', retcode: -1, data: null });
  });

  test('a concrete event can serialize public metadata without the core', () => {
    class PrivateEvent extends NapCatProtocolMessageEvent {
      toJSON () {
        return { time: this.time, self_id: this.self_id, post_type: this.post_type, message_type: this.message_type, message_id: this.message_id, user_id: this.user_id };
      }
    }
    const event = new PrivateEvent(fixture().core as never, 'private', 7, 42);
    expect(JSON.parse(JSON.stringify(event))).toEqual({
      time: expect.any(Number), self_id: 12345, post_type: 'message', message_type: 'private', message_id: 7, user_id: 42,
    });
  });
});

describe('M08 reverse WebSocket configuration reload entry points', () => {
  test('WS-R05: token-only reload must authenticate a new handshake at the unchanged URL', async () => {
    let expectedAuthorization = 'Bearer fixture-secret';
    const handshakeHeaders: Array<string | undefined> = [];
    const f = await reverse({}, request => {
      handshakeHeaders.push(request.headers.authorization);
      return request.headers.authorization === expectedAuthorization;
    });
    expect(f.first.request.headers.authorization).toBe(expectedAuthorization);
    const originalUrl = f.config.url;
    expectedAuthorization = 'Bearer rotated-secret';
    await f.adapter.reload({ ...f.config, token: 'rotated-secret' });
    if (f.internals.connection) track(f.internals.connection);
    expect(f.adapter.config.url).toBe(originalUrl);
    expect(f.adapter.config.token).toBe('rotated-secret');
    // A missing handshake is the finding, not a fixture timeout/harness error.
    // The listener accepts the replacement only with the newly configured token.
    const end = Date.now() + 1000;
    while (!f.peers.some(peer => peer.request.headers.authorization === expectedAuthorization) && Date.now() < end) {
      await pause(5);
    }
    expect(handshakeHeaders, 'token-only reload must send the new Authorization on a fresh handshake')
      .toContain(expectedAuthorization);
    expect(f.peers.slice(1).some(peer => peer.request.headers.authorization === expectedAuthorization)).toBe(true);
  });

  test('WS-R01-reload: changing URL through reload must retain the new target connection', async () => {
    const f = await reverse();
    const target = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.add(target);
    const accepted = deferred<{ socket: WebSocket; request: IncomingMessage }>();
    target.on('connection', (socket, request) => {
      accepted.resolve({ socket: track(socket), request });
    });
    await listening(target);
    const old = f.internals.connection!;
    const oldClosed = closed(old);
    const targetUrl = url(target);
    // WebUI handleConfigChange() invokes existingAdapter.reload(adapterConfig) for
    // the same enabled adapter name (napcat-onebot/index.ts:272-275).
    await f.adapter.reload({ ...f.config, url: targetUrl });
    const replacement = track(f.internals.connection!);
    expect(replacement).not.toBe(old);
    const peer = await bounded(accepted.promise, 'New loopback target did not receive a handshake');
    expect(peer.request.headers.authorization).toBe('Bearer fixture-secret');
    expect(f.adapter.config.url).toBe(targetUrl);
    await oldClosed;
    await opened(replacement);
    // The real old close event must not clear the connection created by reload().
    expect(f.internals.connection).toBe(replacement);
    expect(f.adapter.isActive).toBe(true);
  });
});
