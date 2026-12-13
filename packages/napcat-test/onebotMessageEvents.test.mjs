import '../napcat-onebot/action/stream/StreamBasic';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import crypto from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  BuddyReqType,
  ChatType,
  ElementType,
  GroupNotifyMsgStatus,
  GroupNotifyMsgType,
  NTMsgAtType,
  NTMsgType,
} from '../napcat-core';
import { LimitedHashTable, MessageUnique, MessageUniqueWrapper } from '../napcat-common/src/message-unique';
import { decodeCQCode, encodeCQCode } from '../napcat-onebot/helper/cqcode';
import { OneBotMsgApi } from '../napcat-onebot/api/msg';
import { OneBotQuickActionApi } from '../napcat-onebot/api/quick-action';
import { OneBotGroupApi } from '../napcat-onebot/api/group';
import { NapCatOneBot11Adapter } from '../napcat-onebot/index';
import GetStatus from '../napcat-onebot/action/system/GetStatus';
import { OB11HeartbeatEvent } from '../napcat-onebot/event/meta/OB11HeartbeatEvent';
import { OB11WebSocketClientAdapter } from '../napcat-onebot/network/websocket-client';
import { OB11WebSocketServerAdapter } from '../napcat-onebot/network/websocket-server';
import { OB11HttpServerAdapter } from '../napcat-onebot/network/http-server';
import { LifeCycleSubType, OB11LifeCycleEvent } from '../napcat-onebot/event/meta/OB11LifeCycleEvent';
import { normalize, SendMsgBase } from '../napcat-onebot/action/msg/SendMsg';
import SetGroupKick from '../napcat-onebot/action/group/SetGroupKick';
import SetGroupKickMembers from '../napcat-onebot/action/extends/SetGroupKickMembers';
import { ForwardMsgBuilder } from '../napcat-core/helper/forward-msg-builder';
import GetMsg from '../napcat-onebot/action/msg/GetMsg';
import { GoCQHTTPGetForwardMsgAction } from '../napcat-onebot/action/go-cqhttp/GetForwardMsg';
import { cleanTaskQueue } from '../napcat-common/src/clean-task';
import { GoCQHTTPHandleQuickAction } from '../napcat-onebot/action/go-cqhttp/QuickAction';
import { NTQQFriendApi } from '../napcat-core/apis/friend';
import { PacketMsgConverter } from '../napcat-core/packet/message/converter';
import { PacketMsgBuilder } from '../napcat-core/packet/message/builder';

vi.mock('../napcat-webui-backend/index', () => ({ pendingTokenToSend: undefined }));
vi.mock('../napcat-webui-backend/src/helper/Data', () => ({ WebUiDataRuntime: {} }));
vi.mock('../napcat-onebot/config', () => ({ OB11ConfigLoader: class {} }));
vi.mock('../napcat-onebot/network', () => ({
  OB11HttpClientAdapter: class {},
  OB11WebSocketClientAdapter: class {},
  OB11NetworkManager: class {},
  OB11NetworkReloadType: {},
  OB11HttpServerAdapter: class {},
  OB11WebSocketServerAdapter: class {},
}));
vi.mock('../napcat-onebot/api', () => ({
  OneBotFriendApi: class {},
  OneBotGroupApi: class {},
  OneBotMsgApi: class {},
  OneBotQuickActionApi: class {},
  OneBotUserApi: class {},
}));
vi.mock('../napcat-onebot/action', () => ({ createActionMap: vi.fn() }));
vi.mock('../napcat-onebot/network/adapter', () => ({ IOB11NetworkAdapter: class {} }));
vi.mock('../napcat-onebot/network/http-server-sse', () => ({ OB11HttpSSEServerAdapter: class {} }));
vi.mock('../napcat-onebot/network/plugin-manger', () => ({ OB11PluginMangerAdapter: class {} }));
vi.mock('../napcat-onebot/api/file', () => ({ OneBotFileApi: class {} }));
vi.mock('../napcat-core/packet/transformer/proto', () => ({}));

const out = process.env.NAPCAT_M07_RESULTS_DIR;
if (out) mkdirSync(out, { recursive: true });
const logger = { log: vi.fn(), logError: vi.fn(), logWarn: vi.fn(), logDebug: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  MessageUnique.msgDataMap = new LimitedHashTable(5000);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function p (id, title, expected, fn) {
  test(`${id} ${title}`, async () => {
    const row = { id, title, expected };
    try {
      row.actual = await fn();
      row.result = isDeepStrictEqual(row.actual, expected) ? 'pass' : 'fail';
    } catch (error) {
      row.result = 'harness-error';
      row.error = String(error?.stack || error).split('\n').slice(0, 8).join('\n');
    }
    if (out) appendFileSync(`${out}/probes.ndjson`, `${JSON.stringify(row)}\n`);
    expect(row.result, row.error || JSON.stringify(row.actual)).toBe('pass');
  });
}

function makeCore (overrides = {}) {
  const core = {
    selfInfo: { uid: 'self-uid', uin: '99999', online: true },
    context: { logger },
    apis: {
      UserApi: {
        getUinByUidV2: vi.fn(async () => '10001'),
        getUidByUinV2: vi.fn(async () => 'u-sender'),
        getCoreAndBaseInfo: vi.fn(async () => new Map([['u-sender', { coreInfo: { nick: 'fixture-nick' } }]])),
        getUserDetailInfo: vi.fn(async () => ({ nick: 'fixture-nick' })),
      },
      FriendApi: {
        isBuddy: vi.fn(async () => true),
        getBuddyReq: vi.fn(async () => ({ buddyReqs: [] })),
        handleFriendRequest: vi.fn(async () => undefined),
        setBuddyRemark: vi.fn(async () => undefined),
        clearBuddyReqUnreadCnt: vi.fn(async () => undefined),
      },
      GroupApi: {
        getGroupMember: vi.fn(async () => undefined),
        getGroupMemberEx: vi.fn(async () => ({ role: 2 })),
        clearGroupNotifiesUnreadCount: vi.fn(async () => undefined),
      },
      MsgApi: {
        getTempChatInfo: vi.fn(async () => ({ result: 1 })),
        createSendElements: vi.fn(async () => ({ sendElements: [{ elementType: 1 }], deleteAfterSentFiles: [] })),
        sendMsgWithOb11UniqueId: vi.fn(async () => ({ id: 1 })),
      },
      WebApi: {},
      PacketApi: { packetStatus: false },
    },
  };
  return Object.assign(core, overrides, { apis: Object.assign(core.apis, overrides.apis || {}) });
}

function raw (overrides = {}) {
  return {
    id: 123,
    msgId: 'm07-raw-message',
    msgRandom: '1',
    msgSeq: '10',
    chatType: ChatType.KCHATTYPEC2C,
    msgType: NTMsgType.KMSGTYPEUNKNOWN,
    subMsgType: 0,
    senderUid: 'u-sender',
    senderUin: '10001',
    peerUid: 'u-peer',
    peerUin: '10001',
    peerName: 'peer',
    sendNickName: 'sender',
    sendRemarkName: '',
    sendMemberName: '',
    msgTime: '1700000000',
    recallTime: '0',
    records: [],
    elements: [{ textElement: { atType: NTMsgAtType.ATTYPEUNKNOWN, content: ' fixture ' } }],
    sourceType: 0,
    isOnlineMsg: true,
    parentMsgPeer: { chatType: ChatType.KCHATTYPEC2C, peerUid: 'u-peer', guildId: '' },
    parentMsgIdList: [],
    ...overrides,
  };
}

p('U01', 'LimitedHashTable 取最近1条应返回最后写入项', [{ key: 'c', value: 3 }], async () => {
  const table = new LimitedHashTable(10);
  table.set('a', 1); table.set('b', 2); table.set('c', 3);
  return table.getHeads(1);
});

p('U02', 'LimitedHashTable 更新同一 key 不应清空其他映射', 2, async () => {
  const table = new LimitedHashTable(10);
  table.set('a', 1); table.set('b', 2); table.set('a', 3);
  return table.getKeyList().length;
});

p('U03', 'LimitedHashTable 复用同一 value 不应清空其他映射', 2, async () => {
  const table = new LimitedHashTable(10);
  table.set('a', 1); table.set('b', 2); table.set('c', 2);
  return table.getKeyList().length;
});

p('U04', 'MessageUnique 最近消息查询 size=1 返回最新消息', ['m07-u4-c'], async () => {
  const peer = { chatType: ChatType.KCHATTYPEC2C, peerUid: 'm07-u4-peer', guildId: '' };
  MessageUnique.createUniqueMsgId(peer, 'm07-u4-a');
  MessageUnique.createUniqueMsgId(peer, 'm07-u4-b');
  MessageUnique.createUniqueMsgId(peer, 'm07-u4-c');
  return MessageUnique.getRecentMsgIds(peer, 1);
});

p('C01', '符合规范的转义文本保留字面量 &#44;', [{ type: 'text', data: { text: 'a&#44;b' } }], async () => {
  return decodeCQCode('a&amp;#44;b');
});

p('C02', 'CQ 参数中的逗号和等号可往返', { type: 'share', data: { title: 'a,b=c', url: 'https://x/?a=1&b=2' } }, async () => {
  const source = { type: 'share', data: { title: 'a,b=c', url: 'https://x/?a=1&b=2' } };
  return decodeCQCode(encodeCQCode(source))[0];
});

p('M01', '非好友私聊 sub_type 应为 other', 'other', async () => {
  const core = makeCore();
  core.apis.FriendApi.isBuddy.mockResolvedValue(false);
  const result = await new OneBotMsgApi({}, core).parseMessageV2(raw());
  return result.arrayMsg.sub_type;
});

p('M02', '普通群消息应明确提供 anonymous=null', null, async () => {
  const core = makeCore();
  core.apis.GroupApi.getGroupMember.mockResolvedValue(undefined);
  const result = await new OneBotMsgApi({}, core).parseMessageV2(raw({
    chatType: ChatType.KCHATTYPEGROUP,
    peerUid: '123456',
    peerUin: '123456',
  }));
  return Object.prototype.hasOwnProperty.call(result.arrayMsg, 'anonymous') ? result.arrayMsg.anonymous : 'missing';
});

p('M03', '缺失消息时间时回退为秒级时间戳', 1700000000, async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(1700000000000));
  const result = await new OneBotMsgApi({}, makeCore()).parseMessageV2(raw({ msgTime: '0' }));
  return result.arrayMsg.time;
});

p('M04', '昵称查询失败不应丢弃私聊正文', true, async () => {
  const core = makeCore();
  core.apis.FriendApi.isBuddy.mockResolvedValue(false);
  core.apis.UserApi.getUserDetailInfo.mockRejectedValue(new Error('profile unavailable'));
  try {
    const result = await new OneBotMsgApi({}, core).parseMessageV2(raw());
    return result.arrayMsg.message.length > 0;
  } catch {
    return false;
  }
});

p('M05', '字符串消息应保留首尾空白', ' fixture ', async () => {
  const result = await new OneBotMsgApi({}, makeCore()).parseMessageV2(raw());
  return result.stringMsg.message;
});

p('M06', '原生 signed uint32 atUid 正确还原 QQ 号', '3680714873', async () => {
  const api = new OneBotMsgApi({}, makeCore());
  const segment = await api.rawToOb11Converters.textElement({
    atType: NTMsgAtType.ATTYPEONE,
    atUid: '-614252423',
    atNtUid: 'u-at',
  });
  return segment.data.qq;
});

p('R01', '回复 seq 查询应核对返回消息的序号', null, async () => {
  const core = makeCore();
  core.apis.MsgApi.getMsgsBySeqAndCount = vi.fn(async () => ({ msgList: [raw({ msgSeq: '999', msgId: '7300000000000000999' })] }));
  const api = new OneBotMsgApi({}, core);
  return (await api.ob11ToRawConverters.reply(
    { data: { seq: 123 } },
    { peer: { chatType: ChatType.KCHATTYPEGROUP, peerUid: '123456', guildId: '' }, deleteAfterSentFiles: [] }
  ))?.replyElement.replayMsgSeq ?? null;
});

p('Q01', '群快速回复省略 at_sender 时默认 at 发送者', ['reply', 'at', 'text'], async () => {
  const core = makeCore();
  const createSendElements = vi.fn(async (message) => ({ sendElements: [{ elementType: 1 }], deleteAfterSentFiles: [], message }));
  core.apis.MsgApi.createSendElements = createSendElements;
  const api = new OneBotQuickActionApi({ recallEventCache: new Map(), apis: { MsgApi: core.apis.MsgApi } }, core);
  await api.handleMsg({ message_type: 'group', group_id: 123456, user_id: 234567, message_id: 345678 }, { reply: 'hello' });
  await Promise.resolve();
  return createSendElements.mock.calls[0][0].map(x => x.type);
});

p('Q02', '群快速操作应执行 delete、kick、ban 副作用', [1, 1, 1], async () => {
  const core = makeCore();
  vi.useFakeTimers();
  core.apis.MsgApi.recallMsg = vi.fn(async () => [{ result: 0 }, []]);
  MessageUnique.createUniqueMsgId({ chatType: ChatType.KCHATTYPEGROUP, peerUid: '123456', guildId: '' }, '7300000000000000123');
  core.apis.GroupApi.kickMember = vi.fn(async () => undefined);
  core.apis.GroupApi.banMember = vi.fn(async () => ({ result: 0 }));
  const api = new OneBotQuickActionApi({ recallEventCache: new Map(), apis: { MsgApi: core.apis.MsgApi } }, core);
  await api.handleMsg({ message_type: 'group', group_id: 123456, user_id: 234567, message_id: MessageUnique.getShortIdByMsgId('7300000000000000123') }, {
    delete: true, kick: true, ban: true, ban_duration: 30,
  });
  await Promise.resolve();
  return [core.apis.MsgApi.recallMsg.mock.calls.length, core.apis.GroupApi.kickMember.mock.calls.length, core.apis.GroupApi.banMember.mock.calls.length];
});

p('Q03', '好友快速同意时应使用 remark', [1, 1], async () => {
  const core = makeCore();
  core.apis.FriendApi.getBuddyReq.mockResolvedValue({ buddyReqs: [{ reqTime: '55', friendUid: 'u-friend' }] });
  const api = new OneBotQuickActionApi({}, core);
  await api.handleFriendRequest({ flag: '55' }, { approve: true, remark: 'new remark' });
  await Promise.resolve();
  return [core.apis.FriendApi.handleFriendRequest.mock.calls.length, core.apis.FriendApi.setBuddyRemark.mock.calls.length];
});

function groupListenerHarness () {
  let listener;
  const core = makeCore();
  const adapter = Object.create(NapCatOneBot11Adapter.prototype);
  const context = {
    logger,
    session: { getGroupService: () => ({ addKernelGroupListener: value => { listener = value; } }) },
  };
  Object.assign(adapter, { core, context, bootTime: 0, networkManager: { emitEvent: vi.fn(async () => undefined) } });
  adapter.initGroupListener();
  return { core, adapter, listener };
}

p('E01', '群通知批次不应被首条管理员通知短路', 1, async () => {
  const { listener, adapter } = groupListenerHarness();
  const base = { seq: '9999999999999', status: GroupNotifyMsgStatus.KUNHANDLE, group: { groupCode: '123456', groupName: 'g' }, user1: { uid: 'u1', nickName: 'u' }, user2: { uid: 'u2', nickName: 'u' }, actionUser: { uid: 'u3', nickName: 'u' }, postscript: 'join' };
  await listener.onGroupNotifiesUpdated(undefined, [
    { ...base, type: GroupNotifyMsgType.SET_ADMIN },
    { ...base, type: GroupNotifyMsgType.REQUEST_JOIN_NEED_ADMINI_STRATOR_PASS },
  ]);
  return adapter.networkManager.emitEvent.mock.calls.length;
});

p('E02', '好友未读请求应按实际未读项遍历而非只取前 N 项', 1, async () => {
  let listener;
  const core = makeCore();
  const adapter = Object.create(NapCatOneBot11Adapter.prototype);
  const context = {
    logger,
    session: { getBuddyService: () => ({ addKernelBuddyListener: value => { listener = value; } }) },
  };
  Object.assign(adapter, { core, context, networkManager: { emitEvent: vi.fn(async () => undefined) } });
  adapter.initBuddyListener();
  await listener.onBuddyReqChange({
    unreadNums: 1,
    buddyReqs: [
      { isInitiator: true, isDecide: false, isUnread: false, friendUid: 'skip', reqType: BuddyReqType.KPEERINITIATOR, reqTime: '1', extWords: '' },
      { isInitiator: false, isDecide: false, isUnread: true, friendUid: 'emit', reqType: BuddyReqType.KPEERINITIATOR, reqTime: '2', extWords: '' },
    ],
  });
  return adapter.networkManager.emitEvent.mock.calls.length;
});

p('H01', '真实反向 WS 心跳在线状态与 get_status 一致', [false, false], async () => {
  vi.useFakeTimers();
  const core = { selfInfo: { uin: '1', online: undefined } };
  const status = await new GetStatus({}, core)._handle();
  const packets = [];
  const adapter = Object.assign(Object.create(OB11WebSocketClientAdapter.prototype), {
    core,
    config: { heartInterval: 15000 },
    logger,
    connection: null,
    tryConnect: async () => { adapter.connection = { readyState: 1, send: s => packets.push(JSON.parse(s)), close: () => {}, terminate: () => {} }; },
  });
  await adapter.open();
  await vi.advanceTimersByTimeAsync(15000);
  adapter.close();
  return [status.online, packets[0]?.status.online];
});

p('N01', '未提前注册的精华消息仍应有 message_id', true, async () => {
  const msgId = 'm07-essence-unregistered-unique';
  const core = makeCore({
    apis: {
      MsgApi: { getMsgsBySeqAndCount: vi.fn(async () => ({ msgList: [{ msgId, msgSeq: '77', senderUin: '10001', senderUid: 'u1' }] })) },
      WebApi: { getGroupEssenceMsgAll: vi.fn(async () => [{ data: { msg_list: [{ msg_seq: '77', add_digest_uin: '20002' }] } }]) },
    },
  });
  const api = new OneBotGroupApi({}, core);
  const event = await api.parseEssenceMsg({ peerUid: '123456', msgSeq: '88', msgId: 'gray-tip' }, JSON.stringify({ items: [{ jp: 'https://x/?msgSeq=77&groupCode=123456' }] }));
  return Number.isInteger(event?.message_id);
});

const peer = { chatType: ChatType.KCHATTYPEGROUP, peerUid: '123456', guildId: '' };
const text = value => ({ type: 'text', data: { text: value } });

p('U05', '相同消息重复注册保持稳定可反查', true, async () => {
  const a = MessageUnique.createUniqueMsgId(peer, '7300000000000000001');
  const b = MessageUnique.createUniqueMsgId(peer, '7300000000000000001');
  return a === b && MessageUnique.getMsgIdAndPeerByShortId(a)?.MsgId === '7300000000000000001';
});
p('U06', '超过容量时只淘汰最旧项', ['b', 'c'], async () => {
  const t = new LimitedHashTable(2);
  t.set('a', 1); t.set('b', 2); t.set('c', 3);
  return t.getKeyList();
});
p('U07', '真实 MD5 短 ID 碰撞不会清空全部消息反查', true, async () => {
  const pair = ['7300000000000006146', '7300000000000041433', 2065850745];
  for (const id of pair.slice(0, 2)) {
    expect(crypto.createHash('md5').update(`${id}|${peer.chatType}|${peer.peerUid}`).digest().readUInt32BE(0) & 0x7fffffff).toBe(pair[2]);
  }
  const sentinel = MessageUnique.createUniqueMsgId(peer, '7200000000000000001');
  const first = MessageUnique.createUniqueMsgId(peer, pair[0]);
  const second = MessageUnique.createUniqueMsgId(peer, pair[1]);
  const detail = { pair, first, second, sentinel, sentinelLookup: MessageUnique.getMsgIdAndPeerByShortId(sentinel) ?? null, firstLookup: MessageUnique.getMsgIdAndPeerByShortId(first) ?? null, keys: MessageUnique.msgDataMap.getKeyList() };
  if (out) writeFileSync(`${out}/collision.json`, JSON.stringify(detail, null, 2));
  return first !== second && detail.sentinelLookup !== null && detail.firstLookup?.MsgId === pair[0];
});
for (const [id, source] of [['C03', 'x & [a], &#44; =\n y'], ['C04', '[CQ:at,qq=all]']]) {
  p(id, '纯文本编码解码保留内容 ' + id, [text(source)], async () => decodeCQCode(encodeCQCode(text(source))));
}
p('C05', 'auto_escape=true 将 CQ 字符串作为纯文本', [text('[CQ:at,qq=all]')], async () => normalize('[CQ:at,qq=all]', true));
p('C06', 'auto_escape=false 解析 CQ 段并保留文本顺序', [text('a'), { type: 'at', data: { qq: 'all' } }, text('b')], async () => normalize('a[CQ:at,qq=all]b', false));
p('C07', 'CQ 参数值保留换行、空格、等号', 'a = b\nc', async () => decodeCQCode('[CQ:xml,data=a = b\nc]')[0].data.data);
p('M07', '好友私聊常规字段及秒级时间正确', ['friend', 1700000000, 123, 10001], async () => {
  const m = (await new OneBotMsgApi({}, makeCore()).parseMessageV2(raw())).arrayMsg;
  return [m.sub_type, m.time, m.message_id, m.user_id];
});
p('M08', '数组格式完整保留首尾空白', [text(' fixture ')], async () => (await new OneBotMsgApi({}, makeCore()).parseMessageV2(raw())).arrayMsg.message);
p('M09', '临时私聊来源查询失败不伪造群号', true, async () => {
  const m = (await new OneBotMsgApi({}, makeCore()).parseMessageV2(raw({ chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP }))).arrayMsg;
  return m.group_id === undefined || m.group_id === 0;
});
p('M10', '临时私聊来源正常时返回来源群', ['group', 456789], async () => {
  const core = makeCore(); core.apis.MsgApi.getTempChatInfo.mockResolvedValue({ result: 0, tmpChatInfo: { groupCode: '456789' } });
  const m = (await new OneBotMsgApi({}, core).parseMessageV2(raw({ chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP }))).arrayMsg;
  return [m.sub_type, m.group_id];
});
p('M11', '异步解析保留消息段原始顺序', ['first', 'second'], async () => {
  const api = new OneBotMsgApi({}, makeCore());
  const original = api.rawToOb11Converters.textElement;
  api.rawToOb11Converters.textElement = async el => { if (el.content === 'first') await new Promise(resolve => setTimeout(resolve, 20)); return original(el); };
  const m = raw({ elements: ['first', 'second'].map(content => ({ textElement: { atType: NTMsgAtType.ATTYPEUNKNOWN, content } })) });
  return (await api.parseMessageV2(m)).arrayMsg.message.map(s => s.data.text);
});
p('M12', '单消息段转换失败仍保留其他可读正文', ['good'], async () => {
  const api = new OneBotMsgApi({}, makeCore());
  api.rawToOb11Converters.arkElement = async () => { throw Error('fixture invalid ark'); };
  return (await api.parseMessageV2(raw({ elements: [{ arkElement: { bytesData: 'x' } }, { textElement: { atType: NTMsgAtType.ATTYPEUNKNOWN, content: 'good' } }] }))).arrayMsg.message.map(s => s.data.text);
});
p('R02', '发送引用 seq 正确命中时保留原生 ID', '7300000000000000001', async () => {
  const core = makeCore(); core.apis.MsgApi.getMsgsBySeqAndCount = async () => ({ msgList: [raw({ msgSeq: '12', msgId: '7300000000000000001' })] });
  const r = await new OneBotMsgApi({}, core).ob11ToRawConverters.reply({ data: { seq: 12 } }, { peer, deleteAfterSentFiles: [] });
  return r.replyElement.replayMsgId;
});
p('R03', '接收引用第一种查询失败后继续其余查询', true, async () => {
  const core = makeCore();
  core.apis.MsgApi.queryMsgsWithFilterExWithSeqV2 = async () => { throw Error('transient native query error'); };
  core.apis.MsgApi.getMsgsBySeqAndCount = vi.fn(async () => ({ msgList: [raw({ msgId: '7300000000000000002', msgSeq: '11' })] }));
  core.apis.MsgApi.queryMsgsWithFilterExWithSeqV3 = async () => ({ msgList: [] });
  const api = new OneBotMsgApi({}, core);
  const record = raw({ msgId: '7300000000000000002', msgSeq: '11' });
  const r = await api.rawToOb11Converters.replyElement({ sourceMsgIdInRecords: record.msgId, replayMsgSeq: '11', replyMsgTime: record.msgTime, senderUidStr: record.senderUid }, raw({ records: [record] }), {}, { quick_reply: false });
  return r?.type === 'reply' && core.apis.MsgApi.getMsgsBySeqAndCount.mock.calls.length === 1;
});
p('R04', '接收引用第一种查询命中后产生可反查 ID', true, async () => {
  const core = makeCore(); const record = raw({ msgId: '7300000000000000003', msgSeq: '11' });
  core.apis.MsgApi.queryMsgsWithFilterExWithSeqV2 = async () => ({ msgList: [record] });
  const r = await new OneBotMsgApi({}, core).rawToOb11Converters.replyElement({ sourceMsgIdInRecords: record.msgId, replayMsgSeq: '11', replyMsgTime: record.msgTime, senderUidStr: record.senderUid }, raw({ records: [record] }), {}, { quick_reply: false });
  return MessageUnique.getMsgIdAndPeerByShortId(+r.data.id)?.MsgId === record.msgId;
});
p('Q04', '显式 at_sender=false 不自动 at', ['reply', 'text'], async () => {
  const core = makeCore(); const api = new OneBotQuickActionApi({ apis: { MsgApi: core.apis.MsgApi } }, core);
  await api.handleMsg({ message_type: 'group', group_id: 123456, user_id: 234567, message_id: 345678 }, { reply: 'hello', at_sender: false });
  return core.apis.MsgApi.createSendElements.mock.calls[0][0].map(x => x.type);
});
p('Q05', '群快速回复 auto_escape 保留 CQ 字面量', '[CQ:at,qq=all]', async () => {
  const core = makeCore(); const api = new OneBotQuickActionApi({ apis: { MsgApi: core.apis.MsgApi } }, core);
  await api.handleMsg({ message_type: 'group', group_id: 123456, user_id: 234567, message_id: 345678 }, { reply: '[CQ:at,qq=all]', at_sender: false, auto_escape: true });
  return core.apis.MsgApi.createSendElements.mock.calls[0][0].at(-1).data.text;
});
p('Q06', '好友请求 approve=false 确实拒绝', false, async () => {
  const core = makeCore(); core.apis.FriendApi.getBuddyReq.mockResolvedValue({ buddyReqs: [{ reqTime: '55', friendUid: 'u-friend' }] });
  await new OneBotQuickActionApi({}, core).handleFriendRequest({ flag: '55' }, { approve: false });
  return core.apis.FriendApi.handleFriendRequest.mock.calls[0][1];
});
p('Q07', '未提供 approve 时不处理好友请求', 0, async () => {
  const core = makeCore(); core.apis.FriendApi.getBuddyReq.mockResolvedValue({ buddyReqs: [{ reqTime: '55', friendUid: 'u-friend' }] });
  await new OneBotQuickActionApi({}, core).handleFriendRequest({ flag: '55' }, {});
  return core.apis.FriendApi.handleFriendRequest.mock.calls.length;
});
function groupNotify (type = GroupNotifyMsgType.REQUEST_JOIN_NEED_ADMINI_STRATOR_PASS, status = GroupNotifyMsgStatus.KUNHANDLE) {
  return { seq: '1700000000000000', type, status, group: { groupCode: '123456' }, user1: { uid: 'u1' }, user2: { uid: 'u2' }, postscript: 'fixture request' };
}
p('E03', '普通入群请求保留 flag/comment/群号', ['1700000000000000', 'fixture request', 123456, 'add'], async () => {
  const f = groupListenerHarness(); await f.listener.onGroupNotifiesUpdated(false, [groupNotify()]);
  const e = f.adapter.networkManager.emitEvent.mock.calls[0][0]; return [e.flag, e.comment, e.group_id, e.sub_type];
});
p('E04', '已处理群请求不会重复上报', 0, async () => {
  const f = groupListenerHarness(); await f.listener.onGroupNotifiesUpdated(false, [groupNotify(GroupNotifyMsgType.REQUEST_JOIN_NEED_ADMINI_STRATOR_PASS, GroupNotifyMsgStatus.KAGREED)]);
  return f.adapter.networkManager.emitEvent.mock.calls.length;
});
p('E05', '群邀请产生 invite 请求', 'invite', async () => {
  const f = groupListenerHarness(); await f.listener.onGroupNotifiesUpdated(false, [groupNotify(GroupNotifyMsgType.INVITED_BY_MEMBER)]);
  return f.adapter.networkManager.emitEvent.mock.calls[0][0].sub_type;
});
for (const online of [true, false]) {
  p('H-' + online, '已知在线状态时心跳与查询一致 ' + online, true, async () => {
    const core = { selfInfo: { uin: '1', online } };
    return new OB11HeartbeatEvent(core, 15000, online, true).status.online === (await new GetStatus({}, core)._handle()).online;
  });
}
p('H02', '心跳/生命周期使用秒时间戳与毫秒间隔', [1700000000, 15000, 'connect', 'meta_event'], async () => {
  vi.useFakeTimers(); vi.setSystemTime(1700000000000); const core = { selfInfo: { uin: '1' } };
  const h = new OB11HeartbeatEvent(core, 15000, true, true); const l = new OB11LifeCycleEvent(core, LifeCycleSubType.CONNECT);
  return [h.time, h.interval, l.sub_type, l.post_type];
});
p('I01', '发送结果、查询结果、消息事件与撤回通知使用同一 ID', true, async () => {
  const core = makeCore(); const ob = { configLoader: { configData: { timeout: { baseTimeout: 1000, uploadSpeedKBps: 256, maxTimeout: 5000 } } }, apis: {} };
  const api = new OneBotMsgApi(ob, core); ob.apis.MsgApi = api;
  const message = raw({ id: undefined, msgId: '7300000000000000099', chatType: peer.chatType, peerUid: peer.peerUid, peerUin: peer.peerUid });
  core.apis.MsgApi.sendMsg = async () => structuredClone(message);
  core.apis.MsgApi.getMsgsByMsgId = async () => ({ msgList: [structuredClone(message)] });
  vi.spyOn(cleanTaskQueue, 'addFiles').mockImplementation(() => {});
  const sent = await api.sendMsgWithOb11UniqueId(peer, [{ elementType: 1, textElement: { content: 'x' } }], []);
  const fetched = await new GetMsg(ob, core)._handle({ message_id: sent.id }, 'fixture', { messagePostFormat: 'array' });
  const event = (await api.parseMessageV2({ ...message, id: MessageUnique.createUniqueMsgId(peer, message.msgId) })).arrayMsg;
  const adapter = Object.assign(Object.create(NapCatOneBot11Adapter.prototype), { core });
  const recall = await adapter.emitRecallMsg(message, { grayTipElement: { revokeElement: { operatorUid: 'u-op' } } });
  return sent.id === fetched.message_id && sent.id === event.message_id && sent.id === recall.message_id;
});
p('F01', '合并转发原生解析和 get_forward_msg 保持节点正文', ['nested message'], async () => {
  const core = makeCore(); const api = new OneBotMsgApi({}, core);
  core.apis.MsgApi.getMultiMsg = async () => ({ msgList: [raw({ msgId: '7300000000000000101', elements: [{ textElement: { atType: NTMsgAtType.ATTYPEUNKNOWN, content: 'nested message' } }] })] });
  const root = raw({ msgId: '7300000000000000100', elements: [{ multiForwardMsgElement: { resId: 'res-fixture' } }] });
  const segment = (await api.parseMessageV2(root)).arrayMsg.message[0];
  const nodes = await new GoCQHTTPGetForwardMsgAction({}, core).parseForward(segment.data.content);
  return nodes.map(n => n.data.content[0].data.text);
});
p('F02', 'parseMultMsg=false 仍返回可查询的 forward ID', true, async () => {
  const core = makeCore(); core.apis.MsgApi.getMultiMsg = async () => ({ msgList: [raw()] });
  const root = raw({ msgId: '7300000000000000102', elements: [{ multiForwardMsgElement: { resId: 'res-fixture' } }] });
  MessageUnique.createUniqueMsgId(peer, root.msgId);
  const segment = (await new OneBotMsgApi({}, core).parseMessageV2(root, false)).arrayMsg.message[0];
  return segment.type === 'forward' && MessageUnique.getShortIdByMsgId(segment.data.id) !== undefined && segment.data.content === undefined;
});
p('E06', '消息处理等待适配器推送完成', false, async () => {
  const core = makeCore(); const api = new OneBotMsgApi({}, core); let release;
  const pending = new Promise(resolve => { release = resolve; });
  const manager = { adapters: new Map([['a', { isActive: true, name: 'a', config: { messagePostFormat: 'array' } }]]), emitEventByNames: vi.fn(() => pending), hasActiveAdapters: () => true };
  const adapter = Object.assign(Object.create(NapCatOneBot11Adapter.prototype), { core, context: { logger }, apis: { MsgApi: api }, networkManager: manager, configLoader: { configData: { parseMultMsg: false } } });
  let done = false; const run = adapter.handleMsg(raw()).then(() => { done = true; });
  for (let i = 0; i < 40; i++) await Promise.resolve();
  const beforeRelease = done; release(); await run; return beforeRelease;
});
p('E07', '消息推送拒绝应被消息处理层捕获并记录', true, async () => {
  const core = makeCore(); const api = new OneBotMsgApi({}, core); let reject;
  const pending = new Promise((_resolve, _reject) => { reject = _reject; });
  // Observe the rejection here solely to keep Vitest free of unhandled errors.
  // The production handler must still observe and log the original promise.
  const observed = pending.catch(() => undefined);
  const manager = { adapters: new Map([['a', { isActive: true, name: 'a', config: { messagePostFormat: 'array' } }]]), emitEventByNames: vi.fn(() => pending), hasActiveAdapters: () => true };
  const localLogger = { ...logger, logError: vi.fn() };
  const adapter = Object.assign(Object.create(NapCatOneBot11Adapter.prototype), { core, context: { logger: localLogger }, apis: { MsgApi: api }, networkManager: manager, configLoader: { configData: { parseMultMsg: false } } });
  const run = adapter.handleMsg(raw());
  for (let i = 0; i < 40; i++) await Promise.resolve();
  reject(Error('fixture adapter delivery rejected')); await run; await observed;
  return localLogger.logError.mock.calls.length > 0;
});

test('bidirectional updates and shrinking preserve unrelated entries and remove stale aliases', () => {
  const table = new LimitedHashTable(3);
  table.set('a', 1); table.set('b', 2); table.set('a', 3);
  expect(table.getKey(1)).toBeUndefined();
  expect(table.getKey(3)).toBe('a');
  table.set('c', 2);
  expect(table.getValue('b')).toBeUndefined();
  expect(table.getValue('a')).toBe(3);
  expect(table.getHeads(10)).toEqual([{ key: 'c', value: 2 }, { key: 'a', value: 3 }]);
  table.resize(1);
  expect(table.getKey(3)).toBeUndefined();
  expect(table.getKeyList()).toEqual(['c']);
  table.resize(0);
  expect(table.getKeyList()).toEqual([]);
  expect(table.getKey(2)).toBeUndefined();
  for (const size of [-1, NaN, 1.5, Infinity]) expect(() => table.resize(size)).toThrow(RangeError);
});

test('undefined keys and values do not break eviction or deletion', () => {
  const table = new LimitedHashTable(1);
  table.set(undefined, undefined);
  table.set('b', 2);
  expect(table.getKeyList()).toEqual(['b']);
  table.set('b', undefined);
  table.deleteByValue(undefined);
  expect(table.getKeyList()).toEqual([]);
});

test('recent IDs filter the peer before the limit and use their own instance', () => {
  const unique = new MessageUniqueWrapper(4);
  unique.createUniqueMsgId(peer, 'a');
  unique.createUniqueMsgId(peer, 'b');
  unique.createUniqueMsgId({ ...peer, peerUid: '999' }, 'c');
  expect(unique.getRecentMsgIds(peer, 2)).toEqual(['b', 'a']);
  expect(unique.getRecentMsgIds(peer, 1)).toEqual(['b']);
  for (const size of [0, -1, NaN, Infinity]) expect(unique.getRecentMsgIds(peer, size)).toEqual([]);
  unique.resize(1);
  expect(unique.getShortIdByMsgId('b')).toBeUndefined();
  expect(unique.getRecentMsgIds(peer, 2)).toEqual([]);
});

test('same raw ID in two peers stays independently addressable and raw lookup rejects ambiguity', () => {
  const unique = new MessageUniqueWrapper(2);
  const first = unique.createUniqueMsgId(peer, 'same');
  const otherPeer = { ...peer, peerUid: '654321' };
  const second = unique.createUniqueMsgId(otherPeer, 'same');
  expect(second).not.toBe(first);
  expect(unique.getMsgIdAndPeerByShortId(first).Peer).toEqual(peer);
  expect(unique.getMsgIdAndPeerByShortId(second).Peer).toEqual(otherPeer);
  expect(unique.getShortIdByMsgId('same')).toBeUndefined();
  unique.createUniqueMsgId(peer, 'new');
  expect(unique.getShortIdByMsgId('same')).toBe(second);
  expect(unique.getMsgIdAndPeerByShortId(first)).toBeUndefined();
});

test('collision IDs remain stable on repeated registration', () => {
  const unique = new MessageUniqueWrapper();
  const a = unique.createUniqueMsgId(peer, '7300000000000006146');
  const b = unique.createUniqueMsgId(peer, '7300000000000041433');
  expect(a).toBe(2065850745);
  expect(b).toBe(2065850746);
  expect(unique.createUniqueMsgId(peer, '7300000000000006146')).toBe(a);
  expect(unique.createUniqueMsgId(peer, '7300000000000041433')).toBe(b);
});

test('zero hashes and end-of-range collisions allocate usable positive IDs', () => {
  let hashValue = 0;
  const hash = { update: () => hash, digest: () => { const bytes = Buffer.alloc(16); bytes.writeUInt32BE(hashValue); return bytes; } };
  vi.spyOn(crypto, 'createHash').mockReturnValue(hash);
  const unique = new MessageUniqueWrapper();
  expect(unique.createUniqueMsgId(peer, 'zero')).toBe(1);
  hashValue = 0x7fffffff;
  expect(unique.createUniqueMsgId(peer, 'last')).toBe(0x7fffffff);
  expect(unique.createUniqueMsgId(peer, 'wrapped')).toBe(2);
});

for (const method of ['isBuddy', 'getCoreAndBaseInfo', 'getUserDetailInfo']) {
  test(`private text survives ${method} failure`, async () => {
    const core = makeCore();
    if (method === 'getUserDetailInfo') core.apis.FriendApi.isBuddy.mockResolvedValue(false);
    (method === 'isBuddy' ? core.apis.FriendApi : core.apis.UserApi)[method].mockRejectedValue(Error('profile unavailable'));
    const parsed = (await new OneBotMsgApi({}, core).parseMessageV2(raw())).arrayMsg;
    expect(parsed.message).toEqual([text(' fixture ')]);
    expect(parsed.sender.nickname).toBe('sender');
  });
}

for (const msgTime of ['', 'invalid', '-1', '12x']) {
  test(`invalid time ${msgTime} falls back to seconds`, async () => {
    vi.useFakeTimers(); vi.setSystemTime(1700000000000);
    expect((await new OneBotMsgApi({}, makeCore()).parseMessageV2(raw({ msgTime }))).arrayMsg.time).toBe(1700000000);
  });
}

test('temporary private text survives rejected source lookup without inventing a group', async () => {
  const core = makeCore(); core.apis.MsgApi.getTempChatInfo.mockRejectedValue(Error('source unavailable'));
  const parsed = (await new OneBotMsgApi({}, core).parseMessageV2(raw({ chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP }))).arrayMsg;
  expect(parsed.group_id).toBeUndefined();
  expect(parsed.raw_message).toBe(' fixture ');
});

test('reply lookup continues after both earlier queries reject', async () => {
  const core = makeCore(); const record = raw({ msgId: 'reply-third', msgSeq: '11' });
  core.apis.MsgApi.queryMsgsWithFilterExWithSeqV2 = vi.fn().mockRejectedValue(Error('v2'));
  core.apis.MsgApi.getMsgsBySeqAndCount = vi.fn().mockRejectedValue(Error('seq'));
  core.apis.MsgApi.queryMsgsWithFilterExWithSeqV3 = vi.fn().mockResolvedValue({ msgList: [record] });
  const result = await new OneBotMsgApi({}, core).rawToOb11Converters.replyElement({ sourceMsgIdInRecords: record.msgId, replayMsgSeq: '11', replyMsgTime: record.msgTime, senderUidStr: record.senderUid }, raw({ records: [record] }), {}, { quick_reply: false });
  expect(MessageUnique.getMsgIdAndPeerByShortId(+result.data.id).MsgId).toBe(record.msgId);
});

test('quick_reply still skips further sequence queries on a failed first attempt', async () => {
  const core = makeCore(); const record = raw({ msgId: 'reply-quick', msgSeq: '11' });
  core.apis.MsgApi.queryMsgsWithFilterExWithSeqV2 = vi.fn().mockRejectedValue(Error('v2'));
  core.apis.MsgApi.getMsgsBySeqAndCount = vi.fn();
  core.apis.MsgApi.getMsgByClientSeqAndTime = vi.fn().mockResolvedValue({ msgList: [] });
  await new OneBotMsgApi({}, core).rawToOb11Converters.replyElement({ sourceMsgIdInRecords: record.msgId, replayMsgSeq: '11', replyMsgTime: record.msgTime, senderUidStr: record.senderUid }, raw({ records: [record] }), {}, { quick_reply: true });
  expect(core.apis.MsgApi.getMsgsBySeqAndCount).not.toHaveBeenCalled();
});

function quickFixture () {
  const core = makeCore();
  core.apis.MsgApi.recallMsg = vi.fn().mockResolvedValue([{ result: 0 }, []]);
  core.apis.GroupApi.banMember = vi.fn().mockResolvedValue({ result: 0 });
  core.apis.GroupApi.kickMember = vi.fn().mockResolvedValue({ result: 0 });
  core.apis.GroupApi.getSingleScreenNotifies = vi.fn().mockResolvedValue([]);
  core.apis.GroupApi.handleGroupRequest = vi.fn().mockResolvedValue({ result: 0 });
  core.apis.MsgApi.notifyGroupInvite = new Map();
  const ob = { apis: { MsgApi: core.apis.MsgApi }, recallEventCache: new Map() };
  const api = new OneBotQuickActionApi(ob, core); ob.apis.QuickActionApi = api;
  const event = { time: 1700000000, self_id: 99999, post_type: 'message', message_type: 'group', group_id: 123456, user_id: 234567, message_id: MessageUnique.createUniqueMsgId(peer, 'quick-message'), anonymous: null };
  return { core, ob, api, event };
}

for (const [duration, expected] of [[undefined, 1800], [0, 0], [30, 30]]) {
  test(`quick ban duration ${duration} and kick defaults reach the native APIs`, async () => {
    const f = quickFixture();
    await f.api.handleQuickOperation(f.event, { ban: true, ban_duration: duration, kick: true });
    expect(f.core.apis.GroupApi.banMember).toHaveBeenCalledWith('123456', [{ uid: 'u-sender', timeStamp: expected }]);
    expect(f.core.apis.GroupApi.kickMember).toHaveBeenCalledWith('123456', ['u-sender'], false);
    expect(f.core.apis.GroupApi.banMember.mock.invocationCallOrder[0]).toBeLessThan(f.core.apis.GroupApi.kickMember.mock.invocationCallOrder[0]);
  });
}

for (const duration of [-1, 1.5, NaN, Infinity]) {
  test(`invalid quick ban ${duration} fails before any side effect`, async () => {
    const f = quickFixture();
    await expect(f.api.handleQuickOperation(f.event, { reply: 'hi', ban: true, ban_duration: duration })).rejects.toThrow('ban_duration');
    expect(f.core.apis.MsgApi.sendMsgWithOb11UniqueId).not.toHaveBeenCalled();
    expect(f.core.apis.GroupApi.banMember).not.toHaveBeenCalled();
  });
}

for (const operation of ['ban', 'kick']) {
  test(`native ${operation} permission failure reaches the action response`, async () => {
    const f = quickFixture();
    f.core.apis.GroupApi[operation === 'ban' ? 'banMember' : 'kickMember'].mockResolvedValue({ result: 120101005, errMsg: 'ERR_NOT_GROUP_ADMIN' });
    const result = await new GoCQHTTPHandleQuickAction(f.ob, f.core).websocketHandle({ context: f.event, operation: { [operation]: true } }, 'quick-echo', 'fixture', {});
    expect(result).toMatchObject({ status: 'failed', retcode: 1200, echo: 'quick-echo', message: 'ERR_NOT_GROUP_ADMIN' });
  });
}

test('failed recall removes the temporary self-recall marker', async () => {
  vi.useFakeTimers();
  const f = quickFixture();
  f.core.apis.MsgApi.recallMsg.mockResolvedValue([{ result: 1, errMsg: 'recall denied' }, []]);
  await expect(f.api.handleQuickOperation(f.event, { delete: true })).rejects.toThrow('recall denied');
  expect(f.ob.recallEventCache.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

test('quick delete rejects a message from another group', async () => {
  const f = quickFixture();
  await expect(f.api.handleQuickOperation({ ...f.event, group_id: 777777 }, { delete: true })).rejects.toThrow('does not belong');
  expect(f.core.apis.MsgApi.recallMsg).not.toHaveBeenCalled();
});

test('anonymous quick reply skips at and kick; unsupported anonymous ban fails explicitly', async () => {
  const f = quickFixture(); const event = { ...f.event, anonymous: { id: 1, name: 'anonymous', flag: 'flag' } };
  await f.api.handleQuickOperation(event, { reply: 'hi', kick: true });
  expect(f.core.apis.MsgApi.createSendElements.mock.calls[0][0].map(s => s.type)).toEqual(['reply', 'text']);
  expect(f.core.apis.GroupApi.kickMember).not.toHaveBeenCalled();
  await expect(f.api.handleQuickOperation(event, { ban: true })).rejects.toThrow('not supported');
  expect(f.core.apis.GroupApi.banMember).not.toHaveBeenCalled();
});

test('quick operation waits for reply completion and propagates a rejected send', async () => {
  const f = quickFixture(); let release;
  f.core.apis.MsgApi.sendMsgWithOb11UniqueId.mockReturnValue(new Promise(resolve => { release = resolve; }));
  let finished = false;
  const pending = new GoCQHTTPHandleQuickAction(f.ob, f.core)._handle({ context: f.event, operation: { reply: 'hi' } }).then(() => { finished = true; });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(finished).toBe(false); release({ id: 1 }); await pending;
  f.core.apis.MsgApi.sendMsgWithOb11UniqueId.mockRejectedValue(Error('send failed'));
  await expect(f.api.handleQuickOperation(f.event, { reply: 'hi' })).rejects.toThrow('send failed');
});

test('friend remark is applied only after approval succeeds, including an explicit empty remark', async () => {
  const f = quickFixture();
  f.core.apis.FriendApi.getBuddyReq.mockResolvedValue({ buddyReqs: [{ reqTime: '55', friendUid: 'friend' }] });
  const request = { post_type: 'request', request_type: 'friend', flag: '55' };
  await f.api.handleQuickOperation(request, { approve: false, remark: 'ignore' });
  expect(f.core.apis.FriendApi.setBuddyRemark).not.toHaveBeenCalled();
  f.core.apis.FriendApi.handleFriendRequest.mockRejectedValueOnce(Error('denied'));
  await expect(f.api.handleQuickOperation(request, { approve: true, remark: 'ignore' })).rejects.toThrow('denied');
  expect(f.core.apis.FriendApi.setBuddyRemark).not.toHaveBeenCalled();
  await f.api.handleQuickOperation(request, { approve: true, remark: '' });
  expect(f.core.apis.FriendApi.setBuddyRemark).toHaveBeenCalledWith('friend', '');
});

test('friend core wrapper waits for the actual native approval promise', async () => {
  let reject;
  const approvalFriendRequest = vi.fn(() => new Promise((_resolve, _reject) => { reject = _reject; }));
  const api = new NTQQFriendApi({ session: { getBuddyService: () => ({ approvalFriendRequest }) } }, {});
  const task = api.handleFriendRequest({ friendUid: 'friend', reqTime: '55' }, true);
  const assertion = expect(task).rejects.toThrow('native failure');
  reject(Error('native failure')); await assertion;
});

test('quick group request uses native result and does not report success for a missing request', async () => {
  const f = quickFixture(); const notify = groupNotify();
  f.core.apis.MsgApi.notifyGroupInvite.set(notify.seq, notify);
  const request = { post_type: 'request', request_type: 'group', flag: notify.seq };
  f.core.apis.GroupApi.handleGroupRequest.mockResolvedValue({ result: 1, errMsg: 'denied' });
  await expect(f.api.handleQuickOperation(request, { approve: true })).rejects.toThrow('denied');
  await expect(f.api.handleQuickOperation({ ...request, flag: 'missing' }, { approve: true })).rejects.toThrow('No such group request');
});

test('essence lookup ignores neighboring sequence results and wrong source groups', async () => {
  const f = quickFixture();
  f.core.apis.MsgApi.getMsgsBySeqAndCount = vi.fn().mockResolvedValue({ msgList: [raw({ msgSeq: '76' })] });
  f.core.apis.WebApi.getGroupEssenceMsgAll = vi.fn().mockResolvedValue([]);
  const api = new OneBotGroupApi({}, f.core); const gray = raw({ peerUid: '123456' });
  expect(await api.parseEssenceMsg(gray, JSON.stringify({ items: [{ jp: 'https://example.invalid/?msgSeq=77&groupCode=123456' }] }))).toBeUndefined();
  expect(await api.parseEssenceMsg(gray, JSON.stringify({ items: [{ jp: 'https://example.invalid/?msgSeq=77&groupCode=777777' }] }))).toBeUndefined();
});

test('group request filtering handles administrators between requests and skips history', async () => {
  const f = groupListenerHarness(); f.adapter.bootTime = 1700000000;
  await f.listener.onGroupNotifiesUpdated(false, [
    groupNotify(), groupNotify(GroupNotifyMsgType.SET_ADMIN),
    { ...groupNotify(GroupNotifyMsgType.INVITED_BY_MEMBER), seq: '1700000001000000' },
    { ...groupNotify(), seq: '1000000' },
  ]);
  expect(f.adapter.networkManager.emitEvent.mock.calls.map(([e]) => e.sub_type)).toEqual(['add', 'invite']);
});

for (const online of [undefined, true, false]) {
  test(`default heartbeat status agrees with get_status for ${online}`, async () => {
    const core = { selfInfo: { uin: '1', online } };
    const status = await new GetStatus({}, core)._handle();
    expect(new OB11HeartbeatEvent(core, 15000).status).toEqual({ online: status.online, good: status.good });
  });
}

for (const [Adapter, name, interval] of [[OB11WebSocketServerAdapter, 'forward WS', 15000], [OB11HttpServerAdapter, 'HTTP WS', 30000]]) {
  test(`${name} heartbeat tracks unknown, online and offline status`, async () => {
    vi.useFakeTimers();
    const core = { selfInfo: { uin: '1', online: undefined } }; const packets = [];
    const adapter = Object.assign(Object.create(Adapter.prototype), {
      core,
      config: { heartInterval: interval },
      heartbeatIntervalId: null,
      wsClientWithEvent: [{ readyState: 1, send: data => packets.push(JSON.parse(data)) }],
    });
    adapter.startHeartbeat();
    for (const online of [undefined, true, false]) {
      core.selfInfo.online = online;
      await vi.advanceTimersByTimeAsync(interval);
      expect(packets.at(-1).status.online).toBe((await new GetStatus({}, core)._handle()).online);
      expect(packets.at(-1).interval).toBe(interval);
    }
    adapter.stopHeartbeat();
    expect(vi.getTimerCount()).toBe(0);
  });
}

test('reverse WS heartbeat still uses shared status after changing its interval', async () => {
  vi.useFakeTimers();
  const core = { selfInfo: { uin: '1', online: undefined } }; const packets = [];
  const adapter = Object.assign(Object.create(OB11WebSocketClientAdapter.prototype), {
    core,
    config: { enable: true, heartInterval: 15000, url: 'ws://fixture.invalid' },
    isEnable: true,
    logger,
    heartbeatRef: null,
    connection: { readyState: 1, send: data => packets.push(JSON.parse(data)), close: () => {}, terminate: () => {} },
  });
  await adapter.reload({ ...adapter.config, heartInterval: 10000 });
  await vi.advanceTimersByTimeAsync(10000);
  expect(packets[0].status.online).toBe(false);
  expect(packets[0].interval).toBe(10000);
  adapter.close();
  expect(vi.getTimerCount()).toBe(0);
});

function nativeKickFixture (result) {
  const core = makeCore();
  core.apis.GroupApi.kickMember = vi.fn().mockResolvedValue(result);
  return { core, action: new SetGroupKick({}, core) };
}

for (const [name, result, error] of [
  ['successful member result', { errCode: 0, errMsg: 'success', resultList: [{ uid: 'u-sender', result: 0 }] }, null],
  ['request error', { errCode: 1281, errMsg: 'request body is empty', resultList: [] }, 'request body is empty'],
  ['member permission failure despite successful request', { errCode: 0, errMsg: 'success', resultList: [{ uid: 'u-sender', result: 2 }] }, 'failed (2)'],
  ['missing target result', { errCode: 0, resultList: [{ uid: 'other', result: 0 }] }, 'unexpected native result'],
  ['duplicate target result', { errCode: 0, resultList: [{ uid: 'u-sender', result: 0 }, { uid: 'u-sender', result: 0 }] }, 'unexpected native result'],
  ['string member status', { errCode: 0, resultList: [{ uid: 'u-sender', result: '0' }] }, 'unexpected native result'],
  ['missing result list', { errCode: 0 }, 'unexpected native result'],
  ['string request status', { errCode: '0', resultList: [{ uid: 'u-sender', result: 0 }] }, 'unexpected native result'],
  ['legacy void result', undefined, null],
  ['legacy structured result', { result: 0 }, null],
  ['legacy permission failure', { result: 1, errMsg: 'denied' }, 'denied'],
]) {
  test('native kick handles ' + name, async () => {
    const f = nativeKickFixture(result);
    const operation = f.action._handle({ group_id: '123456', user_id: '10001', reject_add_request: false });
    if (error) await expect(operation).rejects.toThrow(error);
    else await expect(operation).resolves.toBeNull();
    expect(f.core.apis.GroupApi.kickMember).toHaveBeenCalledWith('123456', ['u-sender'], false);
  });
}

for (const memberResult of [0, 2]) {
  test('bulk kick checks every member result: ' + memberResult, async () => {
    const core = makeCore();
    core.apis.UserApi.getUidByUinV2.mockImplementation(async uin => 'u-' + uin);
    core.apis.GroupApi.kickMember = vi.fn().mockResolvedValue({
      errCode: 0,
      errMsg: 'success',
      resultList: [{ uid: 'u-10001', result: 0 }, { uid: 'u-10002', result: memberResult }],
    });
    const operation = new SetGroupKickMembers({}, core)._handle({ group_id: '123456', user_id: ['10001', '10002'] });
    if (memberResult) await expect(operation).rejects.toThrow('failed (2)');
    else await expect(operation).resolves.toBeNull();
  });
}

function packetForwardFixture (realPacket = false) {
  const core = makeCore();
  const converter = vi.fn(msg => realPacket ? new PacketMsgConverter().rawMsgWithSendMsgToPacketMsg(msg) : { captured: msg });
  const upload = vi.fn(async () => 'resource-' + upload.mock.calls.length);
  core.apis.PacketApi = { packetStatus: true, pkt: { msgConverter: { rawMsgWithSendMsgToPacketMsg: converter }, operation: { UploadForwardMsgV2: upload } } };
  const create = vi.fn(async segments => ({
    sendElements: segments.map(segment => segment.type === 'text'
      ? { elementType: ElementType.TEXT, textElement: { content: segment.data.text } }
      : { elementType: ElementType.PIC, picElement: { sourcePath: segment.data.file } }),
    deleteAfterSentFiles: segments.filter(segment => segment.type === 'image').map(segment => segment.data.file),
  }));
  const send = vi.fn().mockResolvedValue({ msgId: '7300000000000000411' });
  const adapter = { apis: { MsgApi: { createSendElements: create, sendMsgWithOb11UniqueId: send } } };
  if (!realPacket) vi.spyOn(ForwardMsgBuilder, 'fromPacketMsg').mockImplementation(resource => ({ app: 'com.tencent.multimsg', meta: { detail: { resid: resource } } }));
  return { action: new SendMsgBase(adapter, core), converter, upload, create, send };
}

const forwardNode = (content, name = 'fixture') => ({ type: 'node', data: { user_id: '10001', nickname: name, content } });
const forwardOrder = elements => elements.map(element => element.elementType === ElementType.ARK ? 'forward' : element.textElement?.content ?? 'image');

test('packet nested forward preserves outer whitespace and text around the card', async () => {
  const f = packetForwardFixture();
  await f.action.uploadForwardedNodesPacket(peer, [forwardNode([text('  前文\n'), forwardNode([text('inner')]), text(' 后文  ')], 'outer')]);
  const outer = f.upload.mock.calls.at(-1)[0][0].actionMsg.map(item => item.captured);
  expect(outer.map(item => forwardOrder(item.msg))).toEqual([['  前文\n'], ['forward'], [' 后文  ']]);
  expect(outer.every(item => item.senderName === 'outer' && item.senderUin === 10001)).toBe(true);
  expect(new Set(outer.map(item => item.time)).size).toBe(1);
  expect(f.upload.mock.calls.at(-1)[0].map(item => item.actionCommand)).toHaveLength(2);
});

test('packet forward preserves separate nested runs and groups adjacent nodes', async () => {
  const f = packetForwardFixture();
  await f.action.uploadForwardedNodesPacket(peer, [forwardNode([
    forwardNode([text('one')]), forwardNode([text('two')]), text('between'),
    forwardNode([text('three')]), text('after'),
  ])]);
  expect(f.upload.mock.calls.at(-1)[0][0].actionMsg.map(item => forwardOrder(item.captured.msg))).toEqual([['forward'], ['between'], ['forward'], ['after']]);
  expect(f.upload.mock.calls[0][0][0].actionMsg).toHaveLength(2);
  expect(f.upload.mock.calls.at(-1)[0]).toHaveLength(3);
});

test('packet pure nested and ordinary forward retain their content', async () => {
  const f = packetForwardFixture();
  await f.action.uploadForwardedNodesPacket(peer, [forwardNode([forwardNode([text('inner')])])]);
  expect(forwardOrder(f.converter.mock.calls.at(-1)[0].msg)).toEqual(['forward']);
  await f.action.uploadForwardedNodesPacket(peer, [forwardNode([text('first'), text('second')])]);
  expect(forwardOrder(f.converter.mock.calls.at(-1)[0].msg)).toEqual(['first', 'second']);
});

test('packet mixed forward retains media cleanup from outer and inner content', async () => {
  const f = packetForwardFixture();
  const image = file => ({ type: 'image', data: { file } });
  const result = await f.action.uploadForwardedNodesPacket(peer, [forwardNode([image('/tmp/outer'), forwardNode([image('/tmp/inner')]), text('after')])]);
  expect(result.deleteAfterSentFiles).toEqual(['/tmp/outer', '/tmp/inner']);
  for (const call of f.create.mock.calls) expect(call[3]).toEqual({ usePacketVideoMetadata: true });
});

test('packet nested upload failure does not send a partial outer forward', async () => {
  const f = packetForwardFixture();
  f.upload.mockRejectedValue(Error('upload failure'));
  await expect(f.action.base_handle({ group_id: '123456', message: [forwardNode([text('before'), forwardNode([text('inner')]), text('after')])] })).rejects.toThrow('upload failure');
  expect(f.send).not.toHaveBeenCalled();
});

test('packet nesting beyond supported depth fails instead of losing its nested content', async () => {
  const f = packetForwardFixture();
  let node = forwardNode([text('deep')]);
  for (let depth = 0; depth < 4; depth++) node = forwardNode([node]);
  await expect(f.action.uploadForwardedNodesPacket(peer, [node])).rejects.toThrow('嵌套转发消息生成失败');
  expect(f.upload).not.toHaveBeenCalled();
});

test('real packet builder encodes mixed forward as ordered exclusive card records', async () => {
  const f = packetForwardFixture(true);
  const result = await f.action.uploadForwardedNodesPacket(peer, [forwardNode([
    text('  before\n'), forwardNode([text('inner1')]), text('middle'), forwardNode([text('inner2')]), text('after  '),
  ], 'outer')]);
  const actions = f.upload.mock.calls.at(-1)[0];
  const bodies = new PacketMsgBuilder().buildFakeMsg('self-uid', actions[0].actionMsg);
  const order = bodies.map(body => body.body.richText.elems.map(element => element.text?.str ?? 'forward'));
  expect(order).toEqual([['  before\n'], ['forward'], ['middle'], ['forward'], ['after  ']]);
  const cards = bodies.filter(body => body.body.richText.elems[0].lightAppElem);
  expect(cards).toHaveLength(2);
  for (const [index, body] of cards.entries()) {
    const data = body.body.richText.elems[0].lightAppElem.data;
    expect(data[0]).toBe(1);
    const card = JSON.parse(inflateSync(data.subarray(1)).toString());
    const inner = actions.find(action => action.actionCommand === card.meta.detail.uniseq);
    expect(new PacketMsgBuilder().buildFakeMsg('self-uid', inner.actionMsg)[0].body.richText.elems[0].text.str).toBe('inner' + (index + 1));
  }
  expect(bodies.every(body => body.responseHead.grp.memberName === 'outer' && body.responseHead.fromUin === 10001)).toBe(true);
  expect(JSON.parse(result.finallySendElements.arkElement.bytesData).extra.tsum).toBe(5);
});

for (const memberResult of [0, 2]) {
  test('new quick-operation kick instance handles actual member result shape: ' + memberResult, async () => {
    const f = quickFixture();
    f.core.apis.GroupApi.kickMember.mockResolvedValue({ errCode: 0, errMsg: 'success', resultList: [{ uid: 'u-sender', result: memberResult }] });
    const result = await new GoCQHTTPHandleQuickAction(f.ob, f.core).websocketHandle({ context: f.event, operation: { delete: true, ban: true, ban_duration: 60, kick: true } }, 'native-kick', 'fixture', {});
    expect(result).toMatchObject({ status: memberResult ? 'failed' : 'ok', retcode: memberResult ? 1200 : 0, echo: 'native-kick' });
    if (memberResult) expect(result.message).toBe('set_group_kick failed (2)');
    const group = f.core.apis.GroupApi;
    expect(f.core.apis.MsgApi.recallMsg.mock.invocationCallOrder[0]).toBeLessThan(group.banMember.mock.invocationCallOrder[0]);
    expect(group.banMember.mock.invocationCallOrder[0]).toBeLessThan(group.kickMember.mock.invocationCallOrder[0]);
  });
}

function essenceFixture () {
  const core = makeCore();
  const original = raw({ chatType: ChatType.KCHATTYPEGROUP, peerUid: '123456', msgId: '7300000000000000477', msgSeq: '77', msgType: NTMsgType.KMSGTYPEMIX, senderUin: '10001' });
  core.apis.MsgApi.queryFirstMsgBySeq = vi.fn().mockResolvedValue({ msgList: [original] });
  core.apis.MsgApi.getMsgsBySeqAndCount = vi.fn().mockResolvedValue({ msgList: [raw({ msgSeq: '77', msgType: NTMsgType.KMSGTYPEGRAYTIPS, senderUin: '0' })] });
  core.apis.WebApi.getGroupEssenceMsgAll = vi.fn().mockResolvedValue([{ data: { msg_list: [{ msg_seq: 77, add_digest_uin: '20002' }] } }]);
  const gray = raw({ chatType: ChatType.KCHATTYPEGROUP, peerUid: '123456', msgType: NTMsgType.KMSGTYPEGRAYTIPS, msgId: '7300000000000000488', msgSeq: '77', senderUin: '0' });
  const json = JSON.stringify({ items: [{ jp: 'mqqapi://NTGroup/essence?businessid=100001&groupCode=123456&msgSeq=77' }] });
  return { core, original, gray, json, api: new OneBotGroupApi({}, core) };
}

test('essence uses the original message instead of a gray tip with the same sequence', async () => {
  const f = essenceFixture();
  const event = await f.api.parseEssenceMsg(f.gray, f.json);
  expect(event.sender_id).toBe(10001);
  expect(event.operator_id).toBe(20002);
  expect(MessageUnique.getMsgIdAndPeerByShortId(event.message_id).MsgId).toBe(f.original.msgId);
  expect(f.core.apis.MsgApi.getMsgsBySeqAndCount).not.toHaveBeenCalled();
});

test('essence empty or null metadata pages do not suppress the notice', async () => {
  const f = essenceFixture();
  f.core.apis.WebApi.getGroupEssenceMsgAll.mockResolvedValue([undefined, { data: { msg_list: null } }, { data: { msg_list: [null] } }]);
  const event = await f.api.parseEssenceMsg(f.gray, f.json);
  expect(event.operator_id).toBe(0);
  expect(event.sender_id).toBe(10001);
  expect(MessageUnique.getMsgIdAndPeerByShortId(event.message_id).MsgId).toBe(f.original.msgId);
});

test('essence metadata request failure still emits an accurate original message ID', async () => {
  const f = essenceFixture();
  f.core.apis.WebApi.getGroupEssenceMsgAll.mockRejectedValue(Error('metadata unavailable'));
  const event = await f.api.parseEssenceMsg(f.gray, f.json);
  expect(event.operator_id).toBe(0);
  expect(MessageUnique.getMsgIdAndPeerByShortId(event.message_id).MsgId).toBe(f.original.msgId);
});

test('essence falls back independently when the first native query fails', async () => {
  const f = essenceFixture();
  f.core.apis.MsgApi.queryFirstMsgBySeq.mockRejectedValue(Error('first query failed'));
  f.core.apis.MsgApi.getMsgsBySeqAndCount.mockResolvedValue({ msgList: [f.original] });
  expect((await f.api.parseEssenceMsg(f.gray, f.json)).sender_id).toBe(10001);
});

test('essence does not emit a notice for a neighboring message or the gray tip', async () => {
  const f = essenceFixture();
  f.core.apis.MsgApi.queryFirstMsgBySeq.mockResolvedValue({ msgList: [raw({ msgSeq: '76' })] });
  expect(await f.api.parseEssenceMsg(f.gray, f.json)).toBeUndefined();
  expect(f.core.apis.WebApi.getGroupEssenceMsgAll).not.toHaveBeenCalled();
});

test('essence finds a usable link after text and malformed link items', async () => {
  const f = essenceFixture();
  const json = JSON.stringify({ items: [{ txt: 'notice' }, { jp: 'not a URL' }, { jp: 'https://qun.qq.com/essence/index?gc=123456&seq=77' }] });
  expect((await f.api.parseEssenceMsg(f.gray, json)).message_id).toBeGreaterThan(0);
});

test('essence handles numeric native message sequence values', async () => {
  const f = essenceFixture();
  f.original.msgSeq = 77;
  expect((await f.api.parseEssenceMsg(f.gray, f.json)).sender_id).toBe(10001);
});

test('essence resolves a zero sender UIN from the real message UID', async () => {
  const f = essenceFixture();
  f.original.senderUin = '0';
  expect((await f.api.parseEssenceMsg(f.gray, f.json)).sender_id).toBe(10001);
  expect(f.core.apis.UserApi.getUinByUidV2).toHaveBeenCalledWith(f.original.senderUid);
});

test('essence does not emit an invalid sender after UID resolution', async () => {
  const f = essenceFixture();
  f.original.senderUin = '0';
  f.core.apis.UserApi.getUinByUidV2.mockResolvedValue('0');
  expect(await f.api.parseEssenceMsg(f.gray, f.json)).toBeUndefined();
});

test('essence rejects wrong group and invalid sequence links before querying', async () => {
  const f = essenceFixture();
  for (const link of ['https://x/?groupCode=777777&msgSeq=77', 'https://x/?groupCode=123456&msgSeq=0']) {
    expect(await f.api.parseEssenceMsg(f.gray, JSON.stringify({ items: [{ jp: link }] }))).toBeUndefined();
  }
  expect(f.core.apis.MsgApi.queryFirstMsgBySeq).not.toHaveBeenCalled();
});
