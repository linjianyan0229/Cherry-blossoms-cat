// Match the action registry's initialization order for the two mutually importing bases.
import '../napcat-onebot/action/stream/StreamBasic';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NTQQPacketApi } from '@/napcat-core/apis/packet';
import type { InstanceContext, NapCatCore } from '@/napcat-core';
import fs from 'node:fs';
import { NativePacketHandler } from '@/napcat-core/packet/handler/client';
import type { LogWrapper } from '@/napcat-core/helper/log';
import { GetPacketStatusDepends, PacketSendAvailableDepends } from '@/napcat-onebot/action/packet/GetPacketStatus';
import type { NapCatOneBot11Adapter } from '@/napcat-onebot';

vi.mock('@/napcat-core/external/napi2native.json', () => ({
  default: { ['fixture-' + process.arch]: { send: 'fixture-a', recv: 'fixture-b' } },
}));
const stubs = vi.hoisted(() => ({
  initialize: vi.fn<() => Promise<boolean>>(),
  checkHealth: vi.fn<() => Promise<void>>(),
}));
vi.mock('@/napcat-core/packet/clientSession', () => ({
  PacketClientSession: class {
    available = false;
    operation = { FetchRkey: stubs.checkHealth };
    async init () { this.available = await stubs.initialize(); }
  },
}));
const logger = { log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() };
function fixture () {
  const config = { packetBackend: 'auto' };
  const getVersion = vi.fn(() => 'fixture');
  const api = new NTQQPacketApi(
    { basicInfoWrapper: { getFullQQVersion: getVersion } } as unknown as InstanceContext,
    { configLoader: { configData: config }, context: { logger } } as unknown as NapCatCore
  );
  return { api, config, getVersion };
}
function deferred<T> () {
  let finish!: (value: T) => void;
  const promise = new Promise<T>(resolve => { finish = resolve; });
  return { promise, resolve: finish };
}
beforeEach(() => {
  stubs.initialize.mockReset().mockResolvedValue(true);
  stubs.checkHealth.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('packet backend readiness', () => {
  it('applies the business and native-only OneBot checks to their respective capabilities', async () => {
    const { api, config } = fixture();
    const core = { apis: { PacketApi: api } } as unknown as NapCatCore;
    const adapter = {} as NapCatOneBot11Adapter;
    class Business extends GetPacketStatusDepends<void, void> {
      inspect () { return this.check(); }
      async _handle () {}
    }
    class NativeOnly extends PacketSendAvailableDepends<void, void> {
      inspect () { return this.check(); }
      async _handle () {}
    }
    const business = new Business(adapter, core);
    const nativeOnly = new NativeOnly(adapter, core);
    stubs.checkHealth.mockRejectedValueOnce(new Error('fixture health failure'));
    await api.initApi();
    expect((await business.inspect()).valid).toBe(false);
    expect((await nativeOnly.inspect()).valid).toBe(true);
    config.packetBackend = 'disable';
    await api.initApi();
    expect((await nativeOnly.inspect()).valid).toBe(false);
  });

  it('publishes native capability separately from business health', async () => {
    const { api } = fixture();
    const pendingHealth = deferred<void>();
    const healthStarted = deferred<void>();
    stubs.checkHealth.mockImplementationOnce(() => { healthStarted.resolve(); return pendingHealth.promise; });
    const pending = api.initApi();
    await healthStarted.promise;
    expect([api.sendAvailable, api.available, api.packetStatus]).toEqual([true, false, false]);
    pendingHealth.resolve();
    await pending;
    expect([api.sendAvailable, api.available, api.packetStatus]).toEqual([true, true, true]);

    stubs.checkHealth.mockRejectedValueOnce(new Error('fixture health failure'));
    await api.initApi();
    expect([api.sendAvailable, api.available, api.packetStatus]).toEqual([true, false, false]);
    expect(api.clientLogStack).toContain('fixture health failure');
  });

  it.each(['disabled', 'unknown', 'version error', 'init error', 'native unavailable'])('revokes the old session after %s', async cause => {
    const { api, config, getVersion } = fixture();
    await api.initApi();
    expect(api.pkt.available).toBe(true);
    if (cause === 'disabled') config.packetBackend = 'disable';
    if (cause === 'unknown') getVersion.mockReturnValue('unknown');
    if (cause === 'version error') getVersion.mockImplementation(() => { throw new Error('fixture version'); });
    if (cause === 'init error') stubs.initialize.mockRejectedValueOnce(new Error('fixture init'));
    if (cause === 'native unavailable') stubs.initialize.mockResolvedValueOnce(false);
    await api.initApi();
    expect([api.available, api.packetStatus, api.sendAvailable]).toEqual([false, false, false]);
    expect(() => api.pkt).toThrow();
    expect(stubs.checkHealth).toHaveBeenCalledTimes(1);
  });

  it('ignores an older initialization that finishes after disable', async () => {
    const { api, config } = fixture();
    const first = deferred<boolean>();
    stubs.initialize.mockReturnValueOnce(first.promise);
    const result = api.InitSendPacket('fixture');
    config.packetBackend = 'disable';
    await api.initApi();
    first.resolve(true);
    await expect(result).resolves.toBe(false);
    expect(stubs.checkHealth).not.toHaveBeenCalled();
    expect([api.sendAvailable, api.available]).toEqual([false, false]);
  });

  it('ignores a superseded health result and preserves current diagnostics', async () => {
    const { api } = fixture();
    const old = deferred<void>();
    const healthStarted = deferred<void>();
    stubs.checkHealth.mockImplementationOnce(() => { healthStarted.resolve(); return old.promise; });
    const pending = api.InitSendPacket('fixture');
    await healthStarted.promise;
    await expect(api.InitSendPacket('unknown')).resolves.toBe(false);
    const errors = api.clientLogStack;
    old.resolve();
    await expect(pending).resolves.toBe(false);
    expect([api.sendAvailable, api.available, api.packetStatus]).toEqual([false, false, false]);
    expect(api.clientLogStack).toBe(errors);
  });
});

// Deliver synthetic events directly to the local dispatcher. No native module is loaded.
function dispatcher () {
  vi.spyOn(fs, 'existsSync').mockReturnValue(false);
  const handler = new NativePacketHandler({ logger: logger as unknown as LogWrapper });
  const local = handler as unknown as { emitPacket: (type: 0, uin: string, cmd: string, seq: number, data: string) => void; listeners: Map<string, unknown>; };
  return { handler, emit: () => local.emitPacket(0, 'fixture', 'event', 1, ''), buckets: local.listeners };
}

describe('packet subscriptions', () => {
  it('consumes once before a nested event or exception', () => {
    const { handler, emit, buckets } = dispatcher();
    let count = 0;
    handler.onceAll(() => {
      if (++count === 1) emit();
      throw new Error('fixture failure');
    });
    emit();
    emit();
    expect(count).toBe(1);
    expect(buckets.size).toBe(0);
  });

  it('takes one snapshot across all priority groups and honors removal during delivery', () => {
    const { handler, emit } = dispatcher();
    const removed = vi.fn();
    const newName = vi.fn();
    const newAll = vi.fn();
    const off = handler.onAll(removed);
    handler.onceExact(0, 'event', () => {
      off();
      handler.onCmd('event', newName);
      handler.onAll(newAll);
    });
    emit();
    expect([removed, newName, newAll].map(fn => fn.mock.calls.length)).toEqual([0, 0, 0]);
    emit();
    expect([removed, newName, newAll].map(fn => fn.mock.calls.length)).toEqual([0, 1, 1]);
  });

  it('scopes unsubscription to its registration, including after bucket recreation', () => {
    const { handler, emit, buckets } = dispatcher();
    const cb = vi.fn();
    const first = handler.onAll(cb);
    handler.onAll(cb);
    first();
    first();
    emit();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(handler.off('all', cb)).toBe(true);
    expect(buckets.size).toBe(0);
    const last = handler.onAll(cb);
    first();
    emit();
    expect(cb).toHaveBeenCalledTimes(2);
    last();
    expect(buckets.size).toBe(0);
  });
});
