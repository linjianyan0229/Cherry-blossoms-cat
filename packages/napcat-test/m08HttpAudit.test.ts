// M08, baseline a594358. Run only in the designated remote disposable container:
// pnpm --filter napcat-test exec vitest run m08HttpAudit.test.ts
// Original audit assertions are retained as regressions for the M08 fixes.
// StreamBasic must precede OneBotAction because their imports form a cycle.
import '../napcat-onebot/action/stream/StreamBasic';
import { afterEach, describe, expect, test, vi } from 'vitest';
import http, { type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, type Socket } from 'node:net';
import { createHmac } from 'node:crypto';
import { WebSocket } from 'ws';
import { OB11HttpServerAdapter } from '../napcat-onebot/network/http-server';
import { OB11HttpSSEServerAdapter } from '../napcat-onebot/network/http-server-sse';
import { OB11HttpClientAdapter } from '../napcat-onebot/network/http-client';
import type { HttpClientConfig, HttpServerConfig } from '../napcat-onebot/config/config';
import { RequestUtil } from 'napcat-common/src/request';

// Do not importActual the network barrel: its reexports load unrelated WS adapters.
// Factories are hoisted and must not capture ordinary top-level fixture variables.
vi.mock('@/napcat-onebot/network/index', () => ({
  OB11NetworkReloadType: { Normal: 0, ConfigChange: 1, NetWorkReload: 2, NetWorkClose: 3, NetWorkOpen: 4 },
}));
// The bare workspace export is extensionless; use the configured source alias.
// This is the REAL request implementation, not a mocked network response.
vi.mock('napcat-common/src/request', async () => await vi.importActual('@/napcat-common/src/request'));

const TOKEN = 'm08-synthetic-secret';
const EVENT = { post_type: 'message', message_type: 'private', self_id: 42, user_id: 43, message_id: 1, message: 'm08 fixture' };
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

function deferred<T> () {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((_resolve) => { resolve = _resolve; });
  return { promise, resolve };
}

async function bounded<T> (promise: Promise<T>, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`M08 fixture watchdog (${ms} ms)`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function observe<T> (promise: Promise<T>, ms = 250): Promise<T | 'still-pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<'still-pending'>((resolve) => {
      timer = setTimeout(() => resolve('still-pending'), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function watchServer (server: Server) {
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  cleanups.push(async () => {
    // Test-owned force cleanup is deliberately separate from adapter.close().
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await bounded(new Promise<void>((resolve) => { server.close(() => resolve()); }));
  });
}

async function listening (server: Server) {
  if (!server.listening) {
    await bounded(new Promise<void>((resolve, reject) => {
      const ready = () => { server.off('error', failed); resolve(); };
      const failed = (error: Error) => { server.off('listening', ready); reject(error); };
      server.once('listening', ready);
      server.once('error', failed);
    }));
  }
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function coreFixture () {
  return {
    selfInfo: { uin: '42', online: true },
    context: { logger: { log: vi.fn(), logError: vi.fn(), logDebug: vi.fn() } },
  };
}

async function serveAdapter (sse = false, overrides: Partial<HttpServerConfig> = {}) {
  const config: HttpServerConfig = {
    name: 'm08-http',
    enable: true,
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    enableCors: true,
    enableWebsocket: false,
    messagePostFormat: 'array',
    debug: false,
    ...overrides,
  };
  const handle = vi.fn(async (_params: unknown) => ({ status: 'ok', retcode: 0, data: { synthetic: true } }));
  const websocketHandle = vi.fn(async (params: unknown, echo: unknown) => ({ status: 'ok', retcode: 0, data: params, echo }));
  const actions = new Map([['m08_probe', { handle, websocketHandle, useStream: false }]]);
  const Adapter = sse ? OB11HttpSSEServerAdapter : OB11HttpServerAdapter;
  const adapter = new Adapter(config.name, config, coreFixture() as never, {} as never, actions as never);
  await adapter.open();
  const server = (adapter as unknown as { server: Server }).server;
  if (!server) throw new Error('M08 adapter did not create its HTTP server');
  watchServer(server);
  cleanups.push(async () => { await adapter.close(); });
  return { adapter, server, handle, websocketHandle, url: await listening(server) };
}

async function serveCallback (handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    handler(req, res);
  });
  watchServer(server);
  server.listen(0, '127.0.0.1');
  return { server, url: await listening(server) };
}

function callbackAdapter (url: string, token = TOKEN) {
  const handleQuickOperation = vi.fn(async () => {});
  const config: HttpClientConfig = {
    name: 'm08-callback',
    enable: true,
    url,
    token,
    debug: false,
    messagePostFormat: 'array',
    reportSelfMessage: false,
  };
  const adapter = new OB11HttpClientAdapter(config.name, config, coreFixture() as never,
    { apis: { QuickActionApi: { handleQuickOperation } } } as never, new Map() as never);
  adapter.open();
  cleanups.push(() => adapter.close());
  return { adapter, handleQuickOperation };
}

function beginRequest (url: string, options: http.RequestOptions = {}) {
  const target = new URL(url);
  if (target.hostname !== '127.0.0.1') throw new Error('M08 requests must stay on loopback');
  let response: IncomingMessage | undefined;
  const request = http.request(target, { agent: false, ...options });
  const headers = new Promise<IncomingMessage>((resolve, reject) => {
    request.once('response', (value) => {
      response = value;
      value.on('error', () => {});
      resolve(value);
    });
    request.on('error', reject);
  });
  // A failed assertion can destroy a request before the test awaits its headers.
  headers.catch(() => {});
  cleanups.push(() => { response?.destroy(); request.destroy(); });
  return { request, headers };
}

async function textResponse (response: IncomingMessage) {
  return bounded(new Promise<string>((resolve, reject) => {
    let text = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { text += chunk; });
    response.once('end', () => resolve(text));
    response.once('error', reject);
  }));
}

async function get (url: string, headers: http.OutgoingHttpHeaders = {}) {
  const call = beginRequest(url, { headers });
  call.request.end();
  const response = await bounded(call.headers);
  return { status: response.statusCode, headers: response.headers, body: await textResponse(response) };
}

async function sseClient (url: string) {
  const call = beginRequest(`${url}/_events`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  call.request.end();
  const response = await bounded(call.headers);
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toContain('text/event-stream');
  let text = '';
  const waiters: Array<{ marker: string; resolve: () => void }> = [];
  response.setEncoding('utf8');
  response.on('data', (chunk) => {
    text += chunk;
    for (const waiter of waiters) if (text.includes(waiter.marker)) waiter.resolve();
  });
  return {
    ...call,
    response,
    waitFor: (marker: string) => bounded(new Promise<void>((resolve) => {
      if (text.includes(marker)) resolve();
      else waiters.push({ marker, resolve });
    })),
  };
}

describe('M08 HTTP authentication and connection handling (real loopback)', () => {
  test('H13 HTTP bind failure does not leave the adapter marked enabled', async () => {
    const occupied = await serveCallback((_req, res) => res.end());
    const config: HttpServerConfig = {
      name: 'm08-bind',
      enable: true,
      host: '127.0.0.1',
      port: Number(new URL(occupied.url).port),
      token: TOKEN,
      enableCors: false,
      enableWebsocket: false,
      messagePostFormat: 'array',
      debug: false,
    };
    const adapter = new OB11HttpServerAdapter(config.name, config, coreFixture() as never, {} as never, new Map() as never);
    const opening = adapter.open();
    const rejected = expect(opening).rejects.toMatchObject({ code: 'EADDRINUSE' });
    const server = (adapter as unknown as { server: Server }).server;
    const productionErrorListeners = server.listenerCount('error');
    const error = await bounded(new Promise<NodeJS.ErrnoException>(resolve => server.once('error', resolve)));
    cleanups.push(async () => { await adapter.close(); });
    expect(error.code).toBe('EADDRINUSE');
    await rejected;
    expect.soft(productionErrorListeners, 'an asynchronous bind error needs a product handler').toBeGreaterThan(0);
    expect.soft(adapter.isEnable).toBe(false);
  });

  test('H14 control: HTTP upgrade WebSocket rejects wrong token and preserves action echo', async () => {
    const f = await serveAdapter(false, { enableWebsocket: true });
    async function connect (token: string) {
      const socket = new WebSocket(f.url.replace('http:', 'ws:') + '/api', { headers: { Authorization: `Bearer ${token}` } });
      const packets: Array<Record<string, unknown>> = [];
      socket.on('message', data => packets.push(JSON.parse(data.toString())));
      socket.on('error', () => {});
      cleanups.push(async () => {
        if (socket.readyState === WebSocket.CLOSED) return;
        const done = new Promise<void>(resolve => socket.once('close', () => resolve()));
        socket.terminate();
        await bounded(done);
      });
      await bounded(new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); }));
      return { socket, packets };
    }
    const rejected = await connect('wrong');
    if (rejected.socket.readyState !== WebSocket.CLOSED) {
      await bounded(new Promise<void>(resolve => rejected.socket.once('close', () => resolve())));
    }
    expect(rejected.packets).toContainEqual(expect.objectContaining({ status: 'failed', retcode: 1403 }));
    expect(f.websocketHandle).not.toHaveBeenCalled();
    const accepted = await connect(TOKEN);
    const response = new Promise<Record<string, unknown>>(resolve => accepted.socket.once('message', data => resolve(JSON.parse(data.toString()))));
    accepted.socket.send(JSON.stringify({ action: 'm08_probe', params: { fixture: 1 }, echo: false }));
    expect(await bounded(response)).toMatchObject({ status: 'ok', retcode: 0, data: { fixture: 1 }, echo: false });
    expect(f.websocketHandle).toHaveBeenCalledOnce();
  });

  test.each([false, true])('H01 control: HTTP/SSE=%s enforces header and query tokens', async (sse) => {
    const f = await serveAdapter(sse);
    expect((await get(`${f.url}/m08_probe`)).status).toBe(403);
    expect((await get(`${f.url}/m08_probe`, { Authorization: 'Bearer wrong' })).status).toBe(403);
    expect(f.handle).not.toHaveBeenCalled();
    expect((await get(`${f.url}/m08_probe`, { Authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect((await get(`${f.url}/m08_probe?access_token=${TOKEN}`)).status).toBe(200);
    if (sse) expect((await get(`${f.url}/_events`)).status).toBe(403);
    expect(f.handle).toHaveBeenCalledTimes(2);
  });

  test('H02 rejects unauthorized requests before parsing their malformed JSON body', async () => {
    const f = await serveAdapter();
    const call = beginRequest(`${f.url}/m08_probe`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    call.request.end('{');
    const response = await bounded(call.headers);
    await textResponse(response);
    expect(f.handle).not.toHaveBeenCalled();
    // a594358: 400 Invalid JSON, because authorize() is after the body collector.
    expect(response.statusCode).toBe(403);
  });

  test('H03 rejects unauthorized streaming bodies without waiting for EOF', async () => {
    const f = await serveAdapter();
    // No EOF is sent before observing rejection. Authorization needs headers only.
    const call = beginRequest(f.url + '/m08_probe', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    call.request.write('{"padding":"');
    const outcome = await observe(call.headers.then(response => response.statusCode));
    call.request.end('"}');
    await textResponse(await bounded(call.headers));
    expect(f.handle).not.toHaveBeenCalled();
    expect(outcome).toBe(403);
  });

  test.each([false, true])('H04 HTTP/SSE=%s does not dispatch an unfinished request after close', async (sse) => {
    const f = await serveAdapter(sse);
    const consumed = deferred<void>();
    f.server.once('request', (req) => { req.once('data', () => consumed.resolve()); });
    const call = beginRequest(`${f.url}/m08_probe`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    });
    const completion = call.headers.then(async response => { await textResponse(response); }, () => {});
    call.request.write('{');
    await bounded(consumed.promise);
    const closing = f.adapter.close();
    call.request.end('}');
    await bounded(Promise.all([completion, closing]));
    // HTTP checks isEnable; the SSE override calls httpApiRequest directly.
    expect(f.handle).not.toHaveBeenCalled();
  });

  test('H12 enableCors=false does not grant cross-origin access', async () => {
    const f = await serveAdapter(false, { enableCors: false });
    // Origin is only a header value; the actual TCP connection stays on loopback.
    const response = await get(`${f.url}/m08_probe`, {
      Authorization: `Bearer ${TOKEN}`, Origin: 'https://m08-origin.invalid',
    });
    expect(response.status).toBe(200);
    expect(f.handle).toHaveBeenCalledOnce();
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('M08 SSE connection and event cleanup (real loopback)', () => {
  test('H05 control: delivers an event and removes a disconnected subscriber', async () => {
    const f = await serveAdapter(true);
    const client = await sseClient(f.url);
    await f.adapter.onEvent({ ...EVENT, message: 'm08-sse-delivery' } as never);
    await client.waitFor('m08-sse-delivery');
    expect(f.adapter.isActive).toBe(true);
    const clients = (f.adapter as unknown as { sseClients: ServerResponse[] }).sseClients;
    const serverSide = clients[0]!;
    const closed = new Promise<void>((resolve) => { serverSide.once('close', resolve); });
    client.response.destroy();
    client.request.destroy();
    await bounded(closed);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(f.adapter.isActive).toBe(false);
  });

  test('H06 close ends SSE responses and clears their retained references', async () => {
    const f = await serveAdapter(true);
    const client = await sseClient(f.url);
    const serverSide = (f.adapter as unknown as { sseClients: ServerResponse[] }).sseClients[0]!;
    const closed = new Promise<'closed'>((resolve) => { client.response.once('close', () => resolve('closed')); });
    await f.adapter.close();
    expect.soft(await observe(closed)).toBe('closed');
    expect.soft(serverSide.writableEnded || serverSide.destroyed).toBe(true);
    expect.soft((f.adapter as unknown as { sseClients: ServerResponse[] }).sseClients).toHaveLength(0);
  });
});

describe('M08 HTTP callback signing, completion and cancellation (real loopback)', () => {
  test('H07 control: signs the exact POST bytes and handles a successful quick response', async () => {
    const received = deferred<{ headers: http.IncomingHttpHeaders; body: string }>();
    const server = await serveCallback((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.once('end', () => {
        received.resolve({ headers: req.headers, body });
        res.end('{"reply":"m08 synthetic reply"}');
      });
    });
    const f = callbackAdapter(server.url);
    await bounded(f.adapter.emitEventAsync(EVENT as never));
    const observed = await bounded(received.promise);
    expect(observed.body).toBe(JSON.stringify(EVENT));
    expect(observed.headers['x-self-id']).toBe('42');
    expect(observed.headers['x-signature']).toBe(`sha1=${createHmac('sha1', TOKEN).update(observed.body).digest('hex')}`);
    expect(f.handleQuickOperation).toHaveBeenCalledExactlyOnceWith(EVENT, { reply: 'm08 synthetic reply' });
  });

  test('H08 does not execute a delayed quick operation after the callback adapter closes', async () => {
    const accepted = deferred<ServerResponse>();
    const server = await serveCallback((req, res) => {
      req.resume();
      req.once('end', () => accepted.resolve(res));
    });
    const f = callbackAdapter(server.url);
    const task = f.adapter.emitEventAsync(EVENT as never).then(() => 'fulfilled', () => 'rejected');
    const response = await bounded(accepted.promise);
    f.adapter.close();
    response.end('{"reply":"must not run after close"}');
    await bounded(task);
    expect(f.handleQuickOperation).not.toHaveBeenCalled();
  });

  test('H09 close releases an in-flight callback whose peer never responds', async () => {
    const accepted = deferred<ServerResponse>();
    const server = await serveCallback((req, res) => {
      req.resume();
      req.once('end', () => accepted.resolve(res));
    });
    const f = callbackAdapter(server.url);
    const task = f.adapter.emitEventAsync(EVENT as never).then(() => 'fulfilled', () => 'rejected');
    const response = await bounded(accepted.promise);
    const socket = response.socket!;
    const closed = new Promise<'closed'>((resolve) => { socket.once('close', () => resolve('closed')); });
    f.adapter.close();
    expect.soft(await observe(task)).not.toBe('still-pending');
    expect.soft(await observe(closed)).toBe('closed');
    // Force cleanup even when both assertions fail; the product owns no abort handle.
    socket.destroy();
    await bounded(task);
    expect(f.handleQuickOperation).not.toHaveBeenCalled();
  });

  test('H10 rejects a callback response that disconnects mid-body', async () => {
    const server = await serveCallback((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 1000 });
        res.write('{"reply":', () => { setImmediate(() => res.socket?.destroy()); });
      });
    });
    // Observe the real IncomingMessage so a pre-header ECONNRESET cannot produce a false pass.
    const requestSpy = vi.spyOn(http, 'request');
    const f = callbackAdapter(server.url);
    const task = f.adapter.emitEventAsync(EVENT as never).then(() => 'fulfilled', () => 'rejected');
    const outgoing = requestSpy.mock.results[0]?.value as ClientRequest;
    const aborted = deferred<void>();
    outgoing.once('response', (res) => {
      res.once('aborted', () => aborted.resolve());
      // Suppress only the expected stream error; do not settle the product promise.
      res.on('error', () => {});
    });
    await bounded(aborted.promise);
    expect(f.handleQuickOperation).not.toHaveBeenCalled();
    // RequestUtil listens to req.error and res.end, but not res.aborted/res.error.
    expect(await observe(task)).toBe('rejected');
  });

  test('H11 callbacks does not forward signed event bodies to a different redirect origin', async () => {
    let forwardedBody: string | undefined;
    let forwardedSignature: string | undefined;
    const target = await serveCallback((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.once('end', () => {
        forwardedBody = body;
        forwardedSignature = req.headers['x-signature'] as string | undefined;
        res.end('{"reply":"redirect target response"}');
      });
    });
    const source = await serveCallback((req, res) => {
      req.resume();
      req.once('end', () => { res.writeHead(302, { Location: target.url }); res.end(); });
    });
    const f = callbackAdapter(source.url);
    await bounded(f.adapter.emitEventAsync(EVENT as never).catch(() => {}));
    // Different loopback ports are different origins; no real external endpoint is used.
    // Callback policy is same-origin-only; generic helper callers remain opt-in.
    expect.soft(forwardedBody).toBeUndefined();
    expect.soft(forwardedSignature).toBeUndefined();
    expect.soft(f.handleQuickOperation).not.toHaveBeenCalled();
  });
});

describe('M08 HTTP fix regressions (real loopback)', () => {
  test('H15 upgrade authorization ignores malformed Host and rejects a wrong token', async () => {
    const f = await serveAdapter(false, { enableWebsocket: true });
    const socket = new WebSocket(f.url.replace('http:', 'ws:') + '/api', {
      headers: { Host: '[', Authorization: 'Bearer wrong' },
    });
    const packets: unknown[] = [];
    socket.on('message', data => packets.push(JSON.parse(data.toString())));
    socket.on('error', () => {});
    cleanups.push(() => socket.terminate());
    await bounded(new Promise<void>(resolve => socket.once('close', () => resolve())));
    expect(packets).toContainEqual(expect.objectContaining({ status: 'failed', retcode: 1403 }));
    expect(f.websocketHandle).not.toHaveBeenCalled();
  });

  test.each(['application/json', 'application/x-www-form-urlencoded'])('H16 rejects excessive declared %s body length before EOF', async (contentType) => {
    const f = await serveAdapter();
    const call = beginRequest(f.url + '/m08_probe', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': contentType, 'Content-Length': 64 * 1024 * 1024 + 1 },
    });
    call.request.flushHeaders();
    const response = await bounded(call.headers);
    expect(response.statusCode).toBe(413);
    await textResponse(response);
    expect(f.handle).not.toHaveBeenCalled();
  });

  test('H17 bounds chunked JSON body bytes without trusting Content-Length', async () => {
    // Reduce the class limit only in this fixture, exercising the real collector
    // with 2 KiB rather than allocating a production-sized media upload.
    const limits = OB11HttpServerAdapter as unknown as { maxBodyBytes: number };
    const originalLimit = limits.maxBodyBytes;
    limits.maxBodyBytes = 1024;
    cleanups.push(() => { limits.maxBodyBytes = originalLimit; });
    const f = await serveAdapter();
    const call = beginRequest(f.url + '/m08_probe', {
      method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN },
    });
    call.request.write('{"padding":"' + 'x'.repeat(2048));
    const response = await bounded(call.headers);
    expect(response.statusCode).toBe(413);
    await textResponse(response);
    expect(f.handle).not.toHaveBeenCalled();
  });

  test('H18 preserves JSON5 without Content-Type, UTF-8 chunks, and URL encoded forms', async () => {
    const f = await serveAdapter();
    const call = beginRequest(f.url + '/m08_probe', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN } });
    const bytes = Buffer.from("{message:'中文',}");
    const split = bytes.indexOf(Buffer.from('中')) + 1;
    call.request.write(bytes.subarray(0, split));
    call.request.end(bytes.subarray(split));
    const response = await bounded(call.headers);
    expect(response.statusCode).toBe(200);
    await textResponse(response);
    expect(f.handle.mock.calls[0]?.[0]).toMatchObject({ message: '中文' });

    const form = beginRequest(f.url + '/m08_probe', {
      method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    form.request.end('message=%E4%B8%AD%E6%96%87');
    await textResponse(await bounded(form.headers));
    expect(f.handle.mock.calls[1]?.[0]).toMatchObject({ message: '中文' });
  });

  test('H19 CORS changes apply after reload without replacing the listener', async () => {
    const f = await serveAdapter(false, { enableCors: false });
    const headers = { Authorization: 'Bearer ' + TOKEN, Origin: 'https://m08-origin.invalid' };
    expect((await get(f.url + '/m08_probe', headers)).headers['access-control-allow-origin']).toBeUndefined();
    await f.adapter.reload({ ...f.adapter.config, enableCors: true });
    expect((await get(f.url + '/m08_probe', headers)).headers['access-control-allow-origin']).toBe('*');
    await f.adapter.reload({ ...f.adapter.config, enableCors: false });
    expect((await get(f.url + '/m08_probe', headers)).headers['access-control-allow-origin']).toBeUndefined();
  });

  test.each(['close/open', 'disable/enable'])('H20 HTTP %s serves on the same adapter', async (mode) => {
    const f = await serveAdapter();
    if (mode === 'close/open') {
      await f.adapter.close();
      await f.adapter.open();
    } else {
      await f.adapter.reload({ ...f.adapter.config, enable: false });
      expect(f.adapter.isEnable).toBe(false);
      await f.adapter.reload({ ...f.adapter.config, enable: true });
    }
    const server = (f.adapter as unknown as { server: Server }).server;
    watchServer(server);
    cleanups.push(() => f.adapter.close());
    expect(f.adapter.isEnable).toBe(true);
    expect((await get(await listening(server) + '/m08_probe', { Authorization: 'Bearer ' + TOKEN })).status).toBe(200);
    expect(f.handle).toHaveBeenCalledOnce();
  });

  test.each(['url', 'token'] as const)('H21 callback %s reload cancels responses from the preceding configuration', async (field) => {
    const accepted = deferred<ServerResponse>();
    const server = await serveCallback((req, res) => { req.resume(); req.once('end', () => accepted.resolve(res)); });
    const f = callbackAdapter(server.url);
    const task = f.adapter.emitEventAsync(EVENT as never);
    const response = await bounded(accepted.promise);
    await f.adapter.reload({ ...f.adapter.config, [field]: field === 'url' ? server.url + '/updated' : 'new-token' });
    response.end('{"reply":"old configuration"}');
    await bounded(task);
    expect(f.handleQuickOperation).not.toHaveBeenCalled();
    expect(f.adapter.isEnable).toBe(true);
  });

  test('H22 callback deadline cancels a peer that never returns headers', async () => {
    const accepted = deferred<ServerResponse>();
    const server = await serveCallback((req, res) => { req.resume(); req.once('end', () => accepted.resolve(res)); });
    const f = callbackAdapter(server.url);
    const nativeSetTimeout = globalThis.setTimeout;
    const timeout = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      return nativeSetTimeout(handler, ms === 30000 ? 100 : ms, ...args);
    }) as typeof setTimeout);
    const task = f.adapter.emitEventAsync(EVENT as never);
    const outcome = task.then(() => 'fulfilled', (error: Error) => error.message);
    const response = await bounded(accepted.promise);
    const socket = response.socket!;
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    expect(await bounded(outcome)).toBe('HTTP request timed out');
    await bounded(closed);
    expect(timeout.mock.calls.some(call => call[1] === 30000)).toBe(true);
    expect(f.handleQuickOperation).not.toHaveBeenCalled();
  });

  test('H23 same-origin redirect preserves signed callback body and quick operations', async () => {
    const seen: Array<{ body: string; signature: string | undefined }> = [];
    const server = await serveCallback((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.once('end', () => {
        seen.push({ body, signature: req.headers['x-signature'] as string | undefined });
        if (req.url === '/') {
          res.writeHead(307, { Location: '/final' });
          res.end();
        } else {
          res.end('{"reply":"same origin"}');
        }
      });
    });
    const f = callbackAdapter(server.url);
    await bounded(f.adapter.emitEventAsync(EVENT as never));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(f.handleQuickOperation).toHaveBeenCalledExactlyOnceWith(EVENT, { reply: 'same origin' });
  });

  test('H24 generic helper retains default cross-origin redirects and JSON/text responses', async () => {
    const target = await serveCallback((req, res) => { req.resume(); req.once('end', () => res.end('{"fixture":true}')); });
    const source = await serveCallback((req, res) => { req.resume(); req.once('end', () => { res.writeHead(302, { Location: target.url }); res.end(); }); });
    expect(await bounded(RequestUtil.HttpGetJson(source.url))).toEqual({ fixture: true });
    expect(await bounded(RequestUtil.HttpGetText(source.url))).toBe('{"fixture":true}');
  });

  test('H25 callback rejects oversized responses before executing quick operations', async () => {
    const server = await serveCallback((req, res) => {
      req.resume();
      req.once('end', () => res.end(JSON.stringify({ reply: 'x'.repeat(1024 * 1024) })));
    });
    const f = callbackAdapter(server.url);
    await expect(bounded(f.adapter.emitEventAsync(EVENT as never))).rejects.toThrow('HTTP response exceeds size limit');
    expect(f.handleQuickOperation).not.toHaveBeenCalled();
  });

  test('H26 generic helper abort before dispatch does not create a request', async () => {
    const requestSpy = vi.spyOn(http, 'request');
    const controller = new AbortController();
    controller.abort();
    await expect(RequestUtil.HttpGetText('http://127.0.0.1:1', 'GET', undefined, {}, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestSpy).not.toHaveBeenCalled();
  });
});

describe('M08 HTTP reopen isolation', () => {
  test.each(['close/open', 'disable/enable'])('H27 pending callback survives neither %s nor subsequent healthy event', async (mode) => {
    const first = deferred<ServerResponse>();
    let requests = 0;
    const server = await serveCallback((req, res) => {
      req.resume();
      req.once('end', () => {
        if (++requests === 1) first.resolve(res);
        else res.end('{"reply":"new generation"}');
      });
    });
    const f = callbackAdapter(server.url);
    const oldTask = f.adapter.emitEventAsync(EVENT as never);
    const oldResponse = await bounded(first.promise);
    if (mode === 'close/open') {
      f.adapter.close();
      f.adapter.open();
    } else {
      await f.adapter.reload({ ...f.adapter.config, enable: false });
      await f.adapter.reload({ ...f.adapter.config, enable: true });
    }
    oldResponse.end('{"reply":"old generation"}');
    await bounded(oldTask);
    expect(f.handleQuickOperation).not.toHaveBeenCalled();
    await bounded(f.adapter.emitEventAsync(EVENT as never));
    expect(f.handleQuickOperation).toHaveBeenCalledExactlyOnceWith(EVENT, { reply: 'new generation' });
  });

  test('H28 HTTP token reload closes authenticated Upgrade clients', async () => {
    const f = await serveAdapter(false, { enableWebsocket: true });
    const socket = new WebSocket(f.url.replace('http:', 'ws:') + '/api', { headers: { Authorization: 'Bearer ' + TOKEN } });
    socket.on('error', () => {});
    cleanups.push(() => socket.terminate());
    await bounded(new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); }));
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    await f.adapter.reload({ ...f.adapter.config, token: 'updated-token' });
    await bounded(closed);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    const server = (f.adapter as unknown as { server: Server }).server;
    watchServer(server);
    cleanups.push(() => f.adapter.close());
    const url = await listening(server);
    expect((await get(url + '/m08_probe', { Authorization: 'Bearer ' + TOKEN })).status).toBe(403);
    expect((await get(url + '/m08_probe', { Authorization: 'Bearer updated-token' })).status).toBe(200);
  });
});
