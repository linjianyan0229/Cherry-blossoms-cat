import { afterEach, expect, it, vi } from 'vitest';

// Stop initialization before the first QQ or Electron dependency is used.
const mocks = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock('../napcat-common/src/path', () => ({ NapCatPathWrapper: class {} }));
vi.mock('@/napcat-core/helper/log', () => ({ LogWrapper: class {} }));
vi.mock('@/napcat-webui-backend/src/api/UpdateNapCat', () => ({ applyPendingUpdates: mocks.update }));
vi.mock('../napcat-webui-backend/index', () => ({}));
vi.mock('../napcat-adapter/index', () => ({}));
vi.mock('napcat-core/packet/handler/client', () => ({}));
vi.mock('napcat-core/packet/handler/napi2nativeLoader', () => ({}));
vi.mock('@/napcat-core/helper/config', () => ({}));
vi.mock('../napcat-core/helper/ffmpeg/ffmpeg', () => ({}));
vi.mock('@/napcat-core/helper/qq-basic-info', () => ({}));
vi.mock('@/napcat-core', () => ({}));
vi.mock('@/napcat-core/helper/proxy-handler', () => ({}));
vi.mock('@/napcat-core/helper/offline-recovery', () => ({}));
vi.mock('@/napcat-core/helper/status', () => ({}));
vi.mock('@/napcat-webui-backend/src/helper/Data', () => ({}));
vi.mock('napcat-protobuf', () => ({}));
vi.mock('@/napcat-core/packet/transformer/proto', () => ({}));

afterEach(() => { vi.restoreAllMocks(); });

it('shares exception listeners during overlapping initializations and restores the host on failure', async () => {
  const { NCoreInitFramework } = await import('../napcat-framework/napcat');
  const events = ['uncaughtException', 'unhandledRejection'] as const;
  const counts = () => events.map(event => process.listenerCount(event));
  const original = counts();
  const failures: Array<(e: Error) => void> = [];
  mocks.update.mockImplementation(() => new Promise((_resolve, reject) => failures.push(reject)));
  const attempt = () => expect(NCoreInitFramework({} as never, {} as never, vi.fn())).rejects.toThrow('fixture');
  const a = attempt();
  const b = attempt();
  expect(counts()).toEqual(original.map(n => n + 1));
  failures[0]!(new Error('fixture'));
  await a;
  expect(counts()).toEqual(original.map(n => n + 1));
  failures[1]!(new Error('fixture'));
  await b;
  expect(counts()).toEqual(original);
});
