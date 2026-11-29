import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadQQWrapper, getMajorPath } from '../napcat-core/index';
import { NTEventWrapper } from '../napcat-core/helper/event';
import { createSessionProxy } from '../napcat-core/helper/session-proxy';

describe('M02 wrapper path contracts', () => {
  beforeEach(() => { vi.stubEnv('NAPCAT_WRAPPER_PATH', ''); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const layouts = [
    ['linux', '/qq/qq', '3.2.35-54395', '/qq/resources/app'],
    ['darwin', '/QQ.app/Contents/MacOS/QQ', '6.9.0-1', '/QQ.app/Contents/Resources/app'],
    ['win32', '/qq/QQ.exe', '9.9.37-54395', '/qq/versions/9.9.37-54395'],
    ['win32', '/qq/QQ.exe', '9.9.37-54395', '/qq/versions/9.9.37-54395/resources/app'],
    ['win32', '/qq/QQ.exe', '9.9.37-54395', '/qq/resources/app/versions/9.9.37-54395'],
  ] as const;
  it.each(layouts)('%s resolves matching wrapper and major in %s (%s -> %s)', (platform, executable, version, directory) => {
    vi.spyOn(os, 'platform').mockReturnValue(platform);
    vi.spyOn(fs, 'existsSync').mockImplementation(p => [path.join(directory, 'wrapper.node'), path.join(directory, 'major.node')].includes(String(p)));
    const dlopen = vi.spyOn(process, 'dlopen').mockImplementation(() => {});
    loadQQWrapper(executable, version);
    expect(dlopen.mock.calls[0]?.[1]).toBe(path.join(directory, 'wrapper.node'));
    expect(getMajorPath(executable, version)).toBe(path.join(directory, 'major.node'));
  });
  it('honors an explicit wrapper path', () => {
    vi.stubEnv('NAPCAT_WRAPPER_PATH', '/fixture/custom/wrapper.node');
    const dlopen = vi.spyOn(process, 'dlopen').mockImplementation(() => {});
    loadQQWrapper(undefined, '3.2.35-54395');
    expect(dlopen.mock.calls[0]?.[1]).toBe('/fixture/custom/wrapper.node');
  });
  it('rejects absent executable and absent override', () => {
    expect(() => loadQQWrapper(undefined, '3.2.35-54395')).toThrow('execPath未定义');
  });
});

function harness () {
  let listener: any;
  const service = {
    addKernelGroupListener: vi.fn((l: any) => { listener = l; return 1; }),
    getGroupList: vi.fn<any>(),
  };
  const session = { getGroupService: vi.fn(() => service) } as any;
  const event = new NTEventWrapper(session);
  const emit = (...args: any[]) => listener.onGroupListUpdate(...args);
  const wait = (count = 1, timeout = 100) => event.callNormalEventV2('NodeIKernelGroupService/getGroupList', 'NodeIKernelGroupListener/onGroupListUpdate', [false], () => true, () => true, count, timeout);
  return { service, session, event, emit, wait };
}

describe('M02 callback contracts', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  it('preserves service receiver and callback argument order', async () => {
    const h = harness();
    h.service.getGroupList.mockImplementation(function (this: unknown) { expect(this).toBe(h.service); return { result: 0 }; });
    const pending = h.wait();
    h.emit(1, [{ groupCode: '12345' }]);
    expect(await pending).toEqual([{ result: 0 }, 1, [{ groupCode: '12345' }]]);
  });
  it('reuses the registered listener', async () => {
    const h = harness(); h.service.getGroupList.mockReturnValue({ result: 0 });
    const a = h.wait(); const b = h.wait(); h.emit(1, []);
    await Promise.all([a, b]);
    expect(h.service.addKernelGroupListener).toHaveBeenCalledTimes(1);
  });
  it('includes service result when callback is synchronous', async () => {
    const h = harness();
    h.service.getGroupList.mockImplementation(() => { h.emit(1, []); return { result: 0 }; });
    expect(await h.wait()).toEqual([{ result: 0 }, 1, []]);
  });
  it('waits for asynchronous service result after an early callback', async () => {
    const h = harness(); let resolve!: (v: any) => void;
    h.service.getGroupList.mockReturnValue(new Promise(_resolve => { resolve = _resolve; }));
    const pending = h.wait(); h.emit(1, []); resolve({ result: 0 });
    expect(await pending).toEqual([{ result: 0 }, 1, []]);
  });
  it('propagates service rejection after an early callback', async () => {
    const h = harness(); let reject!: (e: Error) => void;
    h.service.getGroupList.mockReturnValue(new Promise((_resolve, _reject) => { reject = _reject; }));
    const pending = h.wait(); const assertion = expect(pending).rejects.toThrow('native rejected');
    h.emit(1, []); reject(new Error('native rejected')); await assertion;
  });
  it('requires all requested callbacks before timeout', async () => {
    const h = harness(); h.service.getGroupList.mockReturnValue({ result: 0 });
    const pending = h.wait(2); const outcome = pending.then(value => ({ state: 'resolved', value }), error => ({ state: 'rejected', error }));
    h.emit(1, []); await vi.advanceTimersByTimeAsync(101);
    expect((await outcome).state).toBe('rejected');
  });
  it('registerListen requires all requested callbacks before timeout', async () => {
    const h = harness();
    const pending = h.event.registerListen('NodeIKernelGroupListener/onGroupListUpdate', () => true, 2, 100);
    const outcome = pending.then(value => ({ state: 'resolved', value }), error => ({ state: 'rejected', error }));
    h.emit(1, []); await vi.advanceTimersByTimeAsync(101);
    expect((await outcome).state).toBe('rejected');
  });
  it('stops checking callbacks after resolution', async () => {
    const h = harness(); const checker = vi.fn(() => true);
    const pending = h.event.registerListen('NodeIKernelGroupListener/onGroupListUpdate', checker, 1, 100);
    h.emit(1, []); await pending; h.emit(1, []);
    expect(checker).toHaveBeenCalledTimes(1);
  });
  it('cleans timeout after synchronous native failure', async () => {
    const h = harness(); h.service.getGroupList.mockImplementation(() => { throw new Error('native failed'); });
    await expect(h.wait()).rejects.toThrow('native failed');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps waiting when a callback checker rejects an unrelated event', async () => {
    const h = harness();
    const pending = h.event.registerListen('NodeIKernelGroupListener/onGroupListUpdate', (kind) => kind === 1, 1, 100);
    h.emit(0, []); h.emit(1, [{ groupCode: '12345' }]);
    expect(await pending).toEqual([1, [{ groupCode: '12345' }]]);
  });
  it('rejects an invalid service result even after a callback', async () => {
    const h = harness();
    h.service.getGroupList.mockImplementation(() => { h.emit(1, []); return { result: 1 }; });
    const pending = h.event.callNormalEventV2('NodeIKernelGroupService/getGroupList', 'NodeIKernelGroupListener/onGroupListUpdate', [false], ret => ret.result === 0);
    await expect(pending).rejects.toThrow('EventChecker Failed');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('supports a native thenable', async () => {
    const h = harness();
    h.service.getGroupList.mockReturnValue({ then: (resolve: (v: unknown) => void) => resolve({ result: 0 }) });
    const pending = h.wait(); h.emit(1, []);
    expect(await pending).toEqual([{ result: 0 }, 1, []]);
  });
  it('times out if the service remains pending after enough callbacks', async () => {
    const h = harness(); h.service.getGroupList.mockReturnValue(new Promise(() => {}));
    const pending = h.wait(); const assertion = expect(pending).rejects.toThrow('Timeout');
    h.emit(1, []); await vi.advanceTimersByTimeAsync(101); await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });
  it('returns the last requested callback and ignores excess callbacks', async () => {
    const h = harness(); let resolve!: (v: unknown) => void;
    h.service.getGroupList.mockReturnValue(new Promise(_resolve => { resolve = _resolve; }));
    const pending = h.wait(2); h.emit(1, []); h.emit(2, []); h.emit(3, []);
    resolve({ result: 0 });
    expect(await pending).toEqual([{ result: 0 }, 2, []]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('removes timed-out tasks even if no later callback arrives', async () => {
    const h = harness(); const checker = vi.fn(() => true);
    const pending = h.event.registerListen('NodeIKernelGroupListener/onGroupListUpdate', checker, 1, 100);
    const assertion = expect(pending).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(101); await assertion;
    h.emit(1, []); expect(checker).not.toHaveBeenCalled();
    expect((h.event as any).EventTask.size).toBe(0);
  });
  it('isolates a failing listener checker from another waiter', async () => {
    const h = harness();
    const bad = h.event.registerListen('NodeIKernelGroupListener/onGroupListUpdate', () => { throw new Error('bad checker'); });
    const good = h.event.registerListen('NodeIKernelGroupListener/onGroupListUpdate', () => true);
    const assertion = expect(bad).rejects.toThrow('bad checker'); h.emit(1, []);
    await assertion; expect(await good).toEqual([1, []]); expect(vi.getTimerCount()).toBe(0);
  });
  it('cleans up after listener registration fails', async () => {
    const h = harness(); h.service.addKernelGroupListener.mockImplementation(() => { throw new Error('registration failed'); });
    await expect(h.wait()).rejects.toThrow('registration failed');
    expect(vi.getTimerCount()).toBe(0); expect((h.event as any).EventTask.size).toBe(0);
  });
  it('propagates a throwing service checker', async () => {
    const h = harness(); h.service.getGroupList.mockReturnValue({ result: 0 });
    const pending = h.event.callNormalEventV2('NodeIKernelGroupService/getGroupList', 'NodeIKernelGroupListener/onGroupListUpdate', [false], () => { throw new Error('invalid result'); });
    await expect(pending).rejects.toThrow('invalid result');
    expect(vi.getTimerCount()).toBe(0); expect((h.event as any).EventTask.size).toBe(0);
  });
  it.each([0, -1, 1.5, NaN])('rejects invalid callback count %s', async count => {
    const h = harness(); await expect(h.wait(count)).rejects.toThrow(RangeError);
    expect(h.service.getGroupList).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
});

describe('M02 opt-in session proxy contracts', () => {
  it('preserves receiver, arguments and return value', () => {
    const service = { getGroupList: vi.fn(function (this: unknown, arg: string) { expect(this).toBe(service); return arg; }) };
    const session = { getGroupService: () => service } as any;
    const proxy = createSessionProxy(session, new NTEventWrapper(session));
    expect((proxy.getGroupService().getGroupList as any)('fixture')).toBe('fixture');
    expect(service.getGroupList).toHaveBeenCalledTimes(1);
  });
  it('does not retry a native method after a synchronous error', () => {
    const nativeError = new Error('native conversion or business failure');
    const service = { getGroupList: vi.fn(() => { throw nativeError; }) };
    const session = { getGroupService: () => service } as any;
    const proxy = createSessionProxy(session, new NTEventWrapper(session));
    expect(() => proxy.getGroupService().getGroupList(false)).toThrow(nativeError);
    expect(service.getGroupList).toHaveBeenCalledTimes(1);
  });
  it('caches a service proxy', () => {
    const h = harness(); const proxy = createSessionProxy(h.session, h.event);
    expect(proxy.getGroupService()).toBe(proxy.getGroupService());
    expect(h.session.getGroupService).toHaveBeenCalledTimes(1);
  });
  it('does not retry an asynchronous rejection', async () => {
    const h = harness(); h.service.getGroupList.mockRejectedValue(new Error('native rejected'));
    const proxy = createSessionProxy(h.session, h.event);
    await expect(proxy.getGroupService().getGroupList(false)).rejects.toThrow('native rejected');
    expect(h.service.getGroupList).toHaveBeenCalledTimes(1);
  });
  it('falls back only when the wrapper method is unavailable', () => {
    const h = harness(); h.service.getGroupList.mockReturnValue('fallback');
    vi.spyOn(h.event, 'createEventFunction').mockReturnValue(undefined);
    expect(createSessionProxy(h.session, h.event).getGroupService().getGroupList(false)).toBe('fallback');
    expect(h.service.getGroupList).toHaveBeenCalledExactlyOnceWith(false);
  });
});
