import { StreamStatus } from '../napcat-onebot/action/stream/StreamBasic';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createActionMap } from '../napcat-onebot/action';
import { loadConfig } from '../napcat-onebot/config/config';
import { loadConfig as loadWebUiConfig } from '../napcat-webui-backend/src/onebot/config';
import { AutoRegisterRouter } from '../napcat-onebot/action/auto-register';
import { OneBotAction } from '../napcat-onebot/action/OneBotAction';
import { ActionName } from '../napcat-onebot/action/router';
import { deferredAction } from '../napcat-onebot/action/dispatch';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function fixture (interval = 500) {
  const logError = vi.fn();
  const actions = createActionMap({ configLoader: { configData: { api: { rateLimitInterval: interval } } } } as never,
    { context: { logger: { logError } } } as never);
  const base = actions.get('can_send_image')!;
  const call = (suffix: '_async' | '_rate_limited', params = {}, echo: unknown = null) =>
    actions.get(`can_send_image${suffix}`)!.websocketHandle(params as never, echo, 'test', {} as never);
  return { actions, base, call, logError };
}

describe('OneBot deferred execution', () => {
  test('stream aliases acknowledge once without sending stream packets', async () => {
    const f = fixture();
    f.base.useStream = true;
    const streamBase: OneBotAction<unknown, { yes: boolean; }> = f.base;
    vi.spyOn(streamBase, '_handle').mockImplementation(async (_payload, _adapter, _config, req) => {
      await req.send({ type: StreamStatus.Stream });
      return { yes: true };
    });
    const alias = deferredAction(f.base, task => { task(); });
    const send = vi.fn();
    expect(await alias.websocketHandle({} as never, null, 'test', {} as never, { send })).toMatchObject({
      status: 'async', retcode: 1, data: null, stream: 'normal-action',
    });
    expect(send).not.toHaveBeenCalled();
    expect(f.base.useStream).toBe(true);
  });
  test('acknowledges before completion and logs failures without a second response', async () => {
    const f = fixture();
    let reject!: (reason: unknown) => void;
    vi.spyOn(f.base, '_handle').mockImplementation(() => new Promise((_resolve, _reject) => { reject = _reject; }));
    const reply = await f.call('_async', {}, { id: 1 });
    expect(reply).toMatchObject({ status: 'async', retcode: 1, data: null, echo: { id: 1 } });
    reject('native refused');
    await Promise.resolve();
    await Promise.resolve();
    expect(f.logError).toHaveBeenCalledWith(expect.stringContaining('异步动作'), 'native refused');
  });

  test('serializes work, enforces the interval, and continues after a failed task', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const f = fixture();
    const starts: number[] = [];
    let reject!: (reason: unknown) => void;
    vi.spyOn(f.base, '_handle').mockImplementation(async () => {
      starts.push(Date.now());
      if (starts.length === 1) await new Promise((_resolve, _reject) => { reject = _reject; });
      return { yes: true };
    });
    expect((await f.call('_rate_limited')).status).toBe('async');
    expect((await f.call('_rate_limited')).status).toBe('async');
    await vi.advanceTimersByTimeAsync(1000);
    expect(starts).toEqual([0]); // completion is required, even after the interval elapsed
    reject(new Error('failed first task'));
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toEqual([0, 1000]);
    await f.call('_rate_limited');
    await vi.advanceTimersByTimeAsync(499);
    expect(starts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts).toEqual([0, 1000, 1500]);
    expect(f.logError).toHaveBeenCalledOnce();
  });

  test('shares the queue across different actions and uses the configured interval', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const f = fixture(25);
    const starts: number[] = [];
    for (const name of ['can_send_image', 'can_send_record'] as const) {
      vi.spyOn(f.actions.get(name)!, '_handle').mockImplementation(async () => { starts.push(Date.now()); return { yes: true }; });
      await f.actions.get(`${name}_rate_limited`)!.handle({} as never, 'test', {} as never);
    }
    await vi.advanceTimersByTimeAsync(24);
    expect(starts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts).toEqual([0, 25]);
  });

  test('does not enqueue invalid requests and leaves the synchronous handler intact', async () => {
    const f = fixture();
    const kick = f.actions.get('set_group_kick')!;
    const run = vi.spyOn(kick, '_handle').mockResolvedValue(null);
    const rejected = await f.actions.get('set_group_kick_async')!.handle({} as never, 'test', {} as never, undefined, false);
    expect(rejected).toMatchObject({ status: 'failed', echo: false, data: null });
    expect(run).not.toHaveBeenCalled();
    expect(f.base.dispatch).toBeUndefined();
    expect((await f.base.handle(undefined, 'test', {} as never)).status).toBe('failed');
    expect((await f.base.handle({} as never, 'test', {} as never)).status).toBe('ok');
  });

  test('internal deferred calls return null while successful null synchronous calls are accepted', async () => {
    const f = fixture();
    await expect(f.actions.call('can_send_image_async', {}, 'test', {} as never)).resolves.toBeNull();
    vi.spyOn(f.actions.get('set_group_kick')!, '_handle').mockResolvedValue(null);
    await expect(f.actions.call('set_group_kick', { group_id: '123456', user_id: '234567' }, 'test', {} as never)).resolves.toBeNull();
  });
});

describe.each([
  ['set_group_kick', 'kickMember', { group_id: '123456', user_id: '234567' }],
  ['set_group_admin', 'setMemberRole', { group_id: '123456', user_id: '234567' }],
  ['set_group_leave', 'quitGroup', { group_id: '123456' }],
  ['set_group_leave', 'destroyGroup', { group_id: '123456', is_dismiss: true }],
] as const)('%s native %s result', (name, method, payload) => {
  test.each([
    [undefined, 'ok'],
    [{ result: 0 }, 'ok'],
    [{ result: 17, errMsg: 'permission denied' }, 'failed'],
  ])('wraps %j as %s', async (result, status) => {
    const native = vi.fn().mockResolvedValue(result);
    const action = createActionMap({} as never, {
      context: { logger: { logError: vi.fn() } },
      apis: { GroupApi: { [method]: native }, UserApi: { getUidByUinV2: async () => 'member-uid' } },
    } as never).get(name)!;
    const response = await action.handle({ ...payload } as never, 'test', {} as never);
    expect(native).toHaveBeenCalledOnce();
    expect(response).toMatchObject({ status, data: null });
    if (status === 'failed') expect(response.message).toBe('permission denied');
  });
});

test('rate limit configuration supplies a default and rejects invalid intervals', () => {
  for (const parse of [loadConfig, loadWebUiConfig]) {
    expect(parse({}).api?.rateLimitInterval).toBe(500);
    expect(parse({ api: { rateLimitInterval: 25 } }).api?.rateLimitInterval).toBe(25);
    for (const value of [0, -1, 0.5, NaN, Infinity]) {
      expect(() => parse({ api: { rateLimitInterval: value } })).toThrow();
    }
  }
});

test('WebUI config reads and saves preserve the configured dispatch interval', () => {
  const fromFile = loadWebUiConfig({ api: { rateLimitInterval: 1234 } });
  const saved = loadWebUiConfig(JSON.parse(JSON.stringify({ ...fromFile, musicSignUrl: 'https://example.invalid' })));
  expect(loadConfig(saved).api?.rateLimitInterval).toBe(1234);
});

test('duplicate registrations fail instead of silently replacing a handler', () => {
  class Duplicate extends OneBotAction<void, void> {
    override actionName = ActionName.CanSendImage;
    async _handle () { }
  }
  AutoRegisterRouter.push(Duplicate);
  try { expect(() => createActionMap(null as never, null as never)).toThrow('Duplicate action'); } finally { AutoRegisterRouter.pop(); }
});
