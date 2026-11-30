import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  log: vi.fn(),
}));
vi.mock('../napcat-shell/process-api', () => ({
  createProcessManager: async () => ({ isElectron: true, manager: { createWorker: mocks.create } }),
}));
vi.mock('../napcat-shell/base', () => ({ NCoreInitShell: vi.fn() }));
vi.mock('../napcat-shell/pipe', () => ({ connectToNamedPipe: vi.fn() }));
vi.mock('@/napcat-common/src/path', () => ({ NapCatPathWrapper: class {} }));
vi.mock('@/napcat-core/helper/log', () => ({
  LogWrapper: class { setFileLogEnabled = mocks.log; log = mocks.log; logError = mocks.log; logWarn = mocks.log; },
}));
vi.mock('@/napcat-webui-backend/src/helper/Data', () => ({ WebUiDataRuntime: {} }));
vi.mock('@/napcat-webui-backend/src/helper/SignToken', () => ({ AuthHelper: {} }));
vi.mock('@/napcat-webui-backend/index', () => ({ webUiRuntimePort: 0 }));

class Child extends EventEmitter {
  postMessage = vi.fn();
  kill = vi.fn(() => true);
}

describe('Shell worker lifecycle', () => {
  let children: Child[];
  let outcome: 'spawn' | 'error' | 'exit';
  const addedSignals: Array<[NodeJS.Signals, () => void]> = [];
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubEnv('NAPCAT_DISABLE_MULTI_PROCESS', '0');
    vi.stubEnv('NAPCAT_DISABLE_MULTIPROCESSING', '0');
    vi.stubEnv('NAPCAT_WORKER_PROCESS', '0');
    vi.stubEnv('NAPCAT_DISABLE_PIPE', '1');
    children = [];
    outcome = 'spawn';
    mocks.create.mockReset().mockImplementation(() => {
      const child = new Child();
      children.push(child);
      queueMicrotask(() => child.emit(outcome, outcome === 'error' ? new Error('test spawn failure') : 0));
      return child;
    });
    vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('unexpected PID signal'); });
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('master exit'); });
  });
  afterEach(() => {
    for (const [event, listener] of addedSignals.splice(0)) process.off(event, listener);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  async function boot () {
    const signals = ['SIGINT', 'SIGTERM'] as const;
    const before = signals.map(event => process.listeners(event));
    const api = await import('../napcat-shell/napcat');
    await vi.advanceTimersByTimeAsync(0);
    signals.forEach((event, i) => {
      for (const fn of process.listeners(event)) {
        if (!before[i]!.includes(fn)) addedSignals.push([event, fn as () => void]);
      }
    });
    expect(children).toHaveLength(1);
    return api;
  }
  it('shares one restart and ignores late events from the retired worker', async () => {
    const api = await boot();
    const old = children[0]!;
    const pending = api.restartWorker();
    expect(api.restartWorker()).toBe(pending);
    await vi.advanceTimersByTimeAsync(5000);
    expect(old.postMessage.mock.calls.map(([m]) => m.type)).toEqual(['restart-prepare', 'shutdown']);
    old.emit('exit', 0);
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
    old.emit('message', { type: 'restart' });
    old.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(10000);
    expect(children).toHaveLength(2);
    expect(old.kill).not.toHaveBeenCalled();
    expect(children[1]!.kill).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });
  it('never starts a second worker if the original does not confirm exit', async () => {
    const api = await boot();
    const done = expect(api.restartWorker()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(11000);
    await done;
    expect(children).toHaveLength(1);
    expect(children[0]!.kill).toHaveBeenCalledOnce();
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(process.kill).not.toHaveBeenCalled();
  });
  it.each(['error', 'exit'] as const)('reports a failed replacement (%s) to the supervisor', async (failure) => {
    const api = await boot();
    const done = expect(api.restartWorker()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    outcome = failure;
    children[0]!.emit('exit', 0);
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(children).toHaveLength(2);
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
