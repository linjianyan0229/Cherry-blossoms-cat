import '../napcat-onebot/action/stream/StreamBasic';
import { test, expect, vi, afterEach } from 'vitest';
import { appendFileSync, writeFileSync, existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import http from 'node:http';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { Type } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { Value } from '@sinclair/typebox/value';
import { OneBotAction } from '../napcat-onebot/action/OneBotAction';
import { getAllHandlers, createActionMap } from '../napcat-onebot/action/index';
import { AutoRegisterRouter } from '../napcat-onebot/action/auto-register';
import { ActionName } from '../napcat-onebot/action/router';
import { OB11HttpServerAdapter } from '../napcat-onebot/network/http-server';
import { OB11WebSocketServerAdapter } from '../napcat-onebot/network/websocket-server';
import { OB11WebSocketClientAdapter } from '../napcat-onebot/network/websocket-client';
import { WebUiDataRuntime } from '../napcat-webui-backend/src/helper/Data';
import { NTGroupMemberRole } from '../napcat-core/types';

const out = process.env['NAPCAT_M06_RESULTS_DIR'];
const protocolPresent = existsSync(new URL('../napcat-onebot/action/protocol.ts', import.meta.url));
const logger = { log: vi.fn(), logError: vi.fn(), logWarn: vi.fn(), logDebug: vi.fn() };
const core = { context: { logger }, selfInfo: { uid: 'self-fixture', uin: '12345', nick: 'test' } };
const config = { messagePostFormat: 'array' };
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
function p (id, title, expected, fn) {
  test(id + ' ' + title, async () => {
    const row = { id, title, expected };
    try { row.actual = await fn(); row.result = isDeepStrictEqual(row.actual, expected) ? 'pass' : 'fail'; } catch (e) { row.result = 'harness-error'; row.error = String(e?.stack || e).split('\n').slice(0, 6).join('\n'); }
    if (out) appendFileSync(out + '/probes.ndjson', JSON.stringify(row) + '\n');
    expect(row.result, row.error || JSON.stringify(row.actual)).toBe('pass');
  });
}
const all = [...getAllHandlers(null, null), ...AutoRegisterRouter.map(C => new C(null, null))];
const unique = [...new Map(all.map(h => [h.actionName, h])).values()];
const actions = () => createActionMap({}, core);
class FixtureAction extends OneBotAction {
  payloadSchema = Type.Object({ id: Type.Number() });
  returnSchema = Type.Object({ value: Type.Number() });
  handler = async () => ({ value: 1 });
  async _handle (payload) { return this.handler(payload); }
}
const invoke = (a, payload, transport = 'http', echo = { request: 7 }) => transport === 'http' ? a.handle(payload, 'audit', config, undefined, echo) : a.websocketHandle(payload, echo, 'audit', config);
function httpContext (map = actions()) { return Object.assign(Object.create(OB11HttpServerAdapter.prototype), { name: 'audit', config, core, logger, obContext: {}, actions: map }); }
async function httpCall (name, body = {}, query = {}, method = 'POST', map = actions()) {
  const captured = { http: 200 }; const res = { status (n) { captured.http = n; return this; }, json (v) { captured.body = JSON.parse(JSON.stringify(v)); return this; }, write (v) { captured.stream = (captured.stream || '') + v; }, end () {} };
  await httpContext(map).httpApiRequest({ path: '/' + name, method, body, query, is: () => false }, res);
  return captured;
}
async function wsCall (kind, message, map = actions()) {
  const packets = []; const socket = { readyState: 1, send: x => packets.push(JSON.parse(x)) };
  const C = kind === 'forward' ? OB11WebSocketServerAdapter : kind === 'reverse' ? OB11WebSocketClientAdapter : OB11HttpServerAdapter;
  const ctx = Object.assign(Object.create(C.prototype), { name: 'audit', config, core, logger, actions: map, connection: socket });
  try {
    const bytes = Buffer.from(typeof message === 'string' ? message : JSON.stringify(message));
    if (kind === 'http-ws') await ctx.handleWSMessage(socket, bytes);
    else if (kind === 'reverse') await ctx.handleMessage(bytes);
    else await ctx.handleMessage(socket, bytes);
    return { packets, thrown: false };
  } catch (e) { return { packets, thrown: true, error: String(e) }; }
}

test.each(['forward', 'reverse', 'http-ws'])('%s rejects malformed envelopes and preserves falsy echo values', async kind => {
  for (const request of [null, [], true, '42', '"text"', { action: 17 }, { action: 'can_send_image', params: null }, { action: 'can_send_image', params: [] }]) {
    const result = await wsCall(kind, request);
    expect(result.thrown).toBe(false);
    expect(result.packets).toHaveLength(1);
    expect(result.packets[0].retcode).toBe(1400);
  }
  for (const echo of [null, false, 0, '', [], { trace: 1 }]) {
    for (const request of [{ action: 'can_send_image', echo }, { action: 'missing-fixture', echo }, { action: 'can_send_image', params: [], echo }]) {
      const result = await wsCall(kind, request);
      expect(result.thrown).toBe(false);
      expect(result.packets).toHaveLength(1);
      expect(result.packets[0].echo).toEqual(echo);
    }
  }
});

test('inventory: registrations, schemas, examples and protocol provenance', () => {
  const counts = {}; for (const h of all) counts[h.actionName] = (counts[h.actionName] || 0) + 1;
  const schemas = unique.map(h => {
    const row = { action: h.actionName, constructor: h.constructor.name, protocol: null };
    for (const key of ['payload', 'return']) {
      const s = h[key + 'Schema']; const example = h[key + 'Example']; row[key + 'Present'] = !!s;
      if (!s) continue;
      try {
        const compiled = TypeCompiler.Compile(s); row[key + 'Compiles'] = true;
        if (example !== undefined) { row[key + 'ExampleValid'] = compiled.Check(example); row[key + 'ExampleErrors'] = [...compiled.Errors(example)].map(e => ({ path: e.path, message: e.message })); }
        if (key === 'payload' && example !== undefined) { try { Value.Parse(s, structuredClone(example)); row.payloadExampleParses = true; } catch (e) { row.payloadExampleParses = false; row.payloadParseError = String(e.message); } }
      } catch (e) { row[key + 'Compiles'] = false; row[key + 'CompileError'] = String(e.message); }
    } return row;
  });
  const registered = new Set(unique.map(h => h.actionName));
  if (out) writeFileSync(out + '/inventory.json', JSON.stringify({ protocolPresent, handlerCount: all.length, uniqueCount: unique.length, autoRegistered: AutoRegisterRouter.length, duplicates: Object.entries(counts).filter(([,n]) => n > 1), catalogUnregistered: Object.values(ActionName).filter(n => !registered.has(n)), schemas }, null, 2));
  expect(unique.length).toBeGreaterThan(100);
});
p('R01', '所有已暴露动作名不重复', [], async () => { const c = {}; all.forEach(h => { c[h.actionName] = (c[h.actionName] || 0) + 1; }); return Object.entries(c).filter(([,n]) => n > 1); });
p('R02', '维护清单要求的协议分类模块存在', true, async () => protocolPresent);
p('R03', '全部注册动作具备请求和返回 schema', [], async () => unique.filter(h => !h.payloadSchema || !h.returnSchema).map(h => h.actionName));
p('R04', '全部请求与返回 schema 可编译', [], async () => { const bad = []; for (const h of unique) for (const key of ['payloadSchema', 'returnSchema']) if (h[key]) try { TypeCompiler.Compile(h[key]); } catch (e) { bad.push([h.actionName, key, String(e.message)]); } return bad; });
p('R05', '后缀别名均已注册', true, async () => { const m = actions(); return unique.every(h => ['_async', '_rate_limited'].every(s => m.get(h.actionName + s))); });
for (const transport of ['http', 'websocket']) {
  const prefix = transport === 'http' ? 'H' : 'W';
  p(prefix + '01', '成功响应原样返回对象 echo', ['ok', 0, { request: 7 }], async () => { const r = await invoke(new FixtureAction({}, core), { id: 1 }, transport); return [r.status, r.retcode, r.echo]; });
  p(prefix + '02', '参数校验失败保留 echo 且不执行业务', ['failed', { request: 7 }, false], async () => { const a = new FixtureAction({}, core); a.handler = vi.fn(); const r = await invoke(a, {}, transport); return [r.status, r.echo, a.handler.mock.calls.length > 0]; });
  p(prefix + '03', 'Error 异常转成失败并保留 echo', ['failed', { request: 7 }, 'fixture failure'], async () => { const a = new FixtureAction({}, core); a.handler = async () => { throw Error('fixture failure'); }; const r = await invoke(a, { id: 1 }, transport); return [r.status, r.echo, r.message]; });
  for (const [id, cause] of [['04', 'plain failure'], ['05', null], ['06', { code: 7 }]]) {
    p(prefix + id, '非 Error 异常仍返回失败响应 ' + JSON.stringify(cause), true, async () => { const a = new FixtureAction({}, core); a.handler = async () => { throw cause; }; try { const r = await invoke(a, { id: 1 }, transport); return r.status === 'failed' && isDeepStrictEqual(r.echo, { request: 7 }) && typeof r.message === 'string' && r.message.length > 0; } catch { return false; } });
  }
  p(prefix + '07', '校验器抛错也应返回失败响应', true, async () => { const a = new FixtureAction({}, core); a.check = async () => { throw Error('validator failed'); }; try { return (await invoke(a, { id: 1 }, transport)).status === 'failed'; } catch { return false; } });
  p(prefix + '08', '成功重启响应序列化保留 data:null', true, async () => { WebUiDataRuntime.setRestartProcessCall(async () => ({ result: true, message: '' })); const a = actions().get('set_restart'); const r = JSON.parse(JSON.stringify(await invoke(a, {}, transport))); return r.status === 'ok' && Object.hasOwn(r, 'data') && r.data === null; });
}
p('H09', 'HTTP 未注册动作返回 HTTP 404', 404, async () => (await httpCall('missing_fixture_action')).http);
p('H10', 'HTTP 查询参数数字字符串转换正常', '7654321', async () => { const m = actions(); let id; vi.spyOn(m.get('get_group_info'), '_handle').mockImplementation(async p => { id = p.group_id; return {}; }); await httpCall('get_group_info', {}, { group_id: '7654321' }, 'GET', m); return id; });
p('H11', 'HTTP 显式 null echo 原样保留', null, async () => (await httpCall('can_send_image', { echo: null })).body.echo);
for (const kind of ['forward', 'reverse', 'http-ws']) {
  p('T-' + kind + '-01', 'WS null echo 不变为空字符串', null, async () => (await wsCall(kind, { action: 'can_send_image', echo: null })).packets[0]?.echo);
  p('T-' + kind + '-02', 'WS 非对象 JSON 也能返回格式错误', [false, 1400], async () => { const r = await wsCall(kind, '42'); return [r.thrown, r.packets[0]?.retcode ?? null]; });
  p('T-' + kind + '-03', 'WS 未注册动作保留 echo 返回1404', [1404, { key: 'fixture' }], async () => { const r = await wsCall(kind, { action: 'unknown-fixture', echo: { key: 'fixture' } }); return [r.packets[0]?.retcode, r.packets[0]?.echo]; });
  p('T-' + kind + '-04', 'WS 参数缺省的无参动作可成功', true, async () => { const r = await wsCall(kind, { action: 'can_send_image', echo: false }); return !r.thrown && r.packets[0]?.status === 'ok' && r.packets[0]?.echo === false; });
}
p('A01', 'HTTP _async 按异步契约返回 async/1/null', ['async', 1, null], async () => { const r = (await httpCall('can_send_image_async')).body; return [r.status, r.retcode, r.data]; });
p('A02', 'WS _rate_limited 按排队契约返回 async/1/null', ['async', 1, null], async () => { const r = (await wsCall('forward', { action: 'can_send_image_rate_limited' })).packets[0]; return [r.status, r.retcode, r.data]; });
p('C01', '内部 call 接受成功的 null 返回', true, async () => { const m = actions(); vi.spyOn(m.get('set_group_kick'), '_handle').mockResolvedValue(null); try { return await m.call('set_group_kick', { group_id: '123456', user_id: '234567' }, 'audit', config) === null; } catch { return false; } });
p('C02', '内部 call 接受成功的 false/0/空字符串返回', [true, true, true], async () => { const m = actions(); const spy = vi.spyOn(m.get('can_send_image'), '_handle'); const result = []; for (const v of [false, 0, '']) { spy.mockResolvedValue(v); try { result.push(await m.call('can_send_image', {}, 'audit', config) === v); } catch { result.push(false); } } return result; });
for (const [i, value] of [[1, 1234567], [2, '1234567'], [3, '9007199254740993']]) {
  p('I0' + i, '查询动作保留 ID ' + value, String(value), async () => { const m = actions(); let actual; vi.spyOn(m.get('get_group_info'), '_handle').mockImplementation(async p => { actual = p.group_id; return {}; }); await invoke(m.get('get_group_info'), { group_id: value }); return actual; });
}
p('I04', 'get_msg 原生长 ID 字符串不因转换丢精度', '9007199254740993', async () => { const m = actions(); let actual; vi.spyOn(m.get('get_msg'), '_handle').mockImplementation(async p => { actual = String(p.message_id); return {}; }); await invoke(m.get('get_msg'), { message_id: '9007199254740993' }); return actual; });
p('I05', '非法布尔群号在业务前拒绝', true, async () => { const m = actions(); const handler = vi.spyOn(m.get('get_group_info'), '_handle').mockResolvedValue({}); const r = await invoke(m.get('get_group_info'), { group_id: true }); return r.status === 'failed' && handler.mock.calls.length === 0; });
p('I06', '小数 message_id 在业务前拒绝', true, async () => { const m = actions(); const handler = vi.spyOn(m.get('get_msg'), '_handle').mockResolvedValue({}); const r = await invoke(m.get('get_msg'), { message_id: 1.5 }); return r.status === 'failed' && handler.mock.calls.length === 0; });
function groupFixture (result = 0) {
  const reply = { result, errMsg: result ? 'ERR_NOT_GROUP_ADMIN' : '' };
  const group = { getGroupMemberEx: vi.fn(async () => ({ role: NTGroupMemberRole.KMEMBER })), banMember: vi.fn(async () => reply), banGroup: vi.fn(async () => reply), kickMember: vi.fn(async () => reply), setMemberRole: vi.fn(async () => reply), quitGroup: vi.fn(async () => reply), destroyGroup: vi.fn(async () => reply) };
  const c = { ...core, apis: { GroupApi: group, UserApi: { getUidByUinV2: vi.fn(async () => 'member-fixture') } } };
  return { group, map: createActionMap({}, c) };
}
p('D01', '省略禁言时长按标准使用1800秒', 1800, async () => { const f = groupFixture(); await invoke(f.map.get('set_group_ban'), { group_id: 123456, user_id: 234567 }); return f.group.banMember.mock.calls[0]?.[1]?.[0]?.timeStamp; });
p('D02', '省略管理员 enable 默认设为管理员', NTGroupMemberRole.KADMIN, async () => { const f = groupFixture(); await invoke(f.map.get('set_group_admin'), { group_id: 123456, user_id: 234567 }); return f.group.setMemberRole.mock.calls[0]?.[2]; });
p('D03', '省略全员禁言 enable 默认开启', true, async () => { const f = groupFixture(); await invoke(f.map.get('set_group_whole_ban'), { group_id: 123456 }); return f.group.banGroup.mock.calls[0]?.[1]; });
p('D04', '显式零禁言时长仍能解除禁言', 0, async () => { const f = groupFixture(); await invoke(f.map.get('set_group_ban'), { group_id: 123456, user_id: 234567, duration: 0 }); return f.group.banMember.mock.calls[0]?.[1]?.[0]?.timeStamp; });
p('D05', '负数禁言时长不交给原生服务', true, async () => { const f = groupFixture(); const r = await invoke(f.map.get('set_group_ban'), { group_id: 123456, user_id: 234567, duration: -1 }); return r.status === 'failed' && f.group.banMember.mock.calls.length === 0; });
for (const [id, name, payload] of [['01', 'set_group_kick', { group_id: 123456, user_id: 234567 }], ['02', 'set_group_admin', { group_id: 123456, user_id: 234567, enable: true }], ['03', 'set_group_leave', { group_id: 123456 }], ['04', 'set_group_whole_ban', { group_id: 123456 }], ['05', 'set_group_ban', { group_id: 123456, user_id: 234567, duration: 60 }]]) {
  p('N' + id, '原生拒绝 ' + name + ' 时返回失败', 'failed', async () => { const f = groupFixture(120101005); return (await invoke(f.map.get(name), payload)).status; });
}
p('P01', 'get_forward_msg 返回标准 message 字段', true, async () => { const contents = [{ time: 1, sender: { user_id: 12345, nickname: 'fixture' }, message: [{ type: 'text', data: { text: 'fixture' } }] }]; const c = { ...core }; const ob = { apis: { MsgApi: { parseMessageV2: async () => ({ arrayMsg: { message: [{ type: 'forward', data: { content: contents } }] } }) } } }; const m = createActionMap(ob, c); const r = await invoke(m.get('get_forward_msg'), { id: 'fixture-res-id' }); return r.status === 'ok' && Array.isArray(r.data?.message) && r.data.message.every(x => x.type === 'node'); });
p('D06', 'get_group_info no_cache=true 跳过已有缓存', true, async () => { const groups = vi.fn(async () => [{ groupCode: '123456', groupName: 'stale', memberCount: 1, maxMember: 2 }]); const fresh = vi.fn(async () => ({ groupName: 'fresh', memberNum: 2, maxMemberNum: 3, shutUpAllTimestamp: 0 })); const m = createActionMap({}, { ...core, apis: { GroupApi: { getGroups: groups, fetchGroupDetail: fresh } } }); const r = await invoke(m.get('get_group_info'), { group_id: '123456', no_cache: true }); return fresh.mock.calls.length === 1 && r.data?.group_name === 'fresh'; });
p('S01', '真实 send_group_msg 缺少 message 时包装失败', true, async () => { try { return (await invoke(actions().get('send_group_msg'), { group_id: '123456' })).status === 'failed'; } catch { return false; } });
p('S02', '真实 send_group_msg 在业务前拒绝布尔群号', true, async () => { const a = actions().get('send_group_msg'); const spy = vi.spyOn(a, '_handle').mockResolvedValue({ message_id: 1 }); const r = await invoke(a, { group_id: true, message: 'fixture' }); return r.status === 'failed' && spy.mock.calls.length === 0; });
p('S03', '发送动作接受数字群号', true, async () => { const a = actions().get('send_group_msg'); const spy = vi.spyOn(a, '_handle').mockResolvedValue({ message_id: 1 }); const r = await invoke(a, { group_id: 123456, message: 'fixture' }); return r.status === 'ok' && String(spy.mock.calls[0]?.[0]?.group_id) === '123456'; });
p('S04', '发送动作保留长字符串群号', true, async () => { const a = actions().get('send_group_msg'); const spy = vi.spyOn(a, '_handle').mockResolvedValue({ message_id: 1 }); const r = await invoke(a, { group_id: '9007199254740993', message: 'fixture' }); return r.status === 'ok' && spy.mock.calls[0]?.[0]?.group_id === '9007199254740993'; });
p('S05', '发送动作接受单个标准消息段', true, async () => { const a = actions().get('send_group_msg'); vi.spyOn(a, '_handle').mockResolvedValue({ message_id: 1 }); return (await invoke(a, { group_id: '123456', message: { type: 'text', data: { text: 'fixture' } } })).status === 'ok'; });
p('S06', 'Go-CQHTTP messages 别名由真实校验器接受', true, async () => { const a = actions().get('send_group_forward_msg'); return (await a.check({ group_id: '123456', messages: [{ type: 'node', data: { user_id: '234567', nickname: 'fixture', content: [{ type: 'text', data: { text: 'fixture' } }] } }] })).valid; });
p('E01', '各动作请求示例通过真实 check', [], async () => { const exampleCore = { ...core, apis: { PacketApi: { packetStatus: true, sendAvailable: true, clientLogStack: '' } } }; const bad = []; for (const h of new Map(getAllHandlers({}, exampleCore).map(h => [h.actionName, h])).values()) { if (h.payloadExample === undefined) continue; const r = await h.check(structuredClone(h.payloadExample)); if (!r.valid)bad.push({ action: h.actionName, message: r.message }); } return bad; });
p('E02', '各动作返回示例符合其返回 schema', [], async () => unique.filter(h => h.returnSchema && h.returnExample !== undefined && !TypeCompiler.Compile(h.returnSchema).Check(h.returnExample)).map(h => h.actionName));
p('A03', 'rate_limited 请求在同一轮事件中不会同时开始', 1, async () => { vi.useFakeTimers(); const m = actions(); const gates = []; let started = 0; vi.spyOn(m.get('can_send_image'), '_handle').mockImplementation(async () => { started++; await new Promise(resolve => gates.push(resolve)); return { yes: true }; }); const a = wsCall('forward', { action: 'can_send_image_rate_limited' }, m); const b = wsCall('forward', { action: 'can_send_image_rate_limited' }, m); for (let i = 0; i < 10; i++) await Promise.resolve(); const count = started; gates.forEach(resolve => resolve()); await vi.runAllTimersAsync(); gates.forEach(resolve => resolve()); await Promise.all([a, b]); return count; });
p('H12', '真实 HTTP 参数错误响应保留 echo', { trace: 'fixture' }, async () => (await httpCall('get_group_info', { echo: { trace: 'fixture' } })).body.echo);
p('W09', '真实 WS 发送动作缺参应回复而非丢包', [false, 'failed', { trace: 'fixture' }], async () => { const r = await wsCall('forward', { action: 'send_group_msg', params: { group_id: '123456' }, echo: { trace: 'fixture' } }); return [r.thrown, r.packets[0]?.status, r.packets[0]?.echo]; });
p('W10', '真实 WS 入口包装原生字符串异常', [false, 'failed', { trace: 'fixture' }], async () => { const m = actions(); vi.spyOn(m.get('can_send_image'), '_handle').mockRejectedValue('native failure'); const r = await wsCall('forward', { action: 'can_send_image', echo: { trace: 'fixture' } }, m); return [r.thrown, r.packets[0]?.status, r.packets[0]?.echo]; });
p('E03', '发送请求 schema 接受标准数字 ID 和单个消息段', [true, true], async () => { const schema = TypeCompiler.Compile(actions().get('send_group_msg').payloadSchema); return [schema.Check({ group_id: 123456, message: 'fixture' }), schema.Check({ group_id: '123456', message: { type: 'text', data: { text: 'fixture' } } })]; });
p('L01', '容器回环真实 HTTP 请求返回缺参 echo 和未知动作404', [{ trace: 'fixture' }, 404], async () => { const app = express(); const ctx = httpContext(); app.use(express.json()); app.use((req, res, next) => { ctx.httpApiRequest(req, res).catch(next); }); const server = http.createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); try { const port = server.address().port; const bad = await fetch(`http://127.0.0.1:${port}/get_group_info`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ echo: { trace: 'fixture' } }) }); const unknown = await fetch(`http://127.0.0.1:${port}/missing_fixture_action`); await unknown.text(); return [(await bad.json()).echo, unknown.status]; } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } });
p('L02', '容器回环真实 WebSocket 保留 null echo', null, async () => { const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await new Promise(resolve => wss.once('listening', resolve)); const ctx = Object.assign(Object.create(OB11WebSocketServerAdapter.prototype), { name: 'audit', config, core, logger, actions: actions() }); wss.on('connection', socket => socket.on('message', m => { ctx.handleMessage(socket, m).catch(e => socket.close(1011)); })); const client = new WebSocket(`ws://127.0.0.1:${wss.address().port}`); try { await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); }); const reply = new Promise((resolve, reject) => { const timeout = setTimeout(() => reject(Error('response timeout')), 1500); client.once('message', m => { clearTimeout(timeout); resolve(JSON.parse(String(m))); }); }); client.send(JSON.stringify({ action: 'can_send_image', echo: null })); return (await reply).echo; } finally { client.terminate(); for (const s of wss.clients)s.terminate(); await new Promise(resolve => wss.close(resolve)); } });
