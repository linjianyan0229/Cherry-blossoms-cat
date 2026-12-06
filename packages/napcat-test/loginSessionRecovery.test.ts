import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import express from 'express';
import { createSingleProcessRestart } from '../napcat-shell/single-process-restart';
import { createOfflineRecovery } from '../napcat-core/helper/offline-recovery';

vi.mock('../napcat-webui-backend/index', () => ({ WebUiConfig: {} }));
let runtime: typeof import('../napcat-webui-backend/src/helper/Data')['WebUiDataRuntime'];

beforeEach(async () => {
  vi.resetModules();
  runtime = (await import('../napcat-webui-backend/src/helper/Data')).WebUiDataRuntime;
});
afterEach(() => { vi.useRealTimers(); });

test('kicked session discards its code and every delayed login success until a new process', () => {
  runtime.receiveLoginQRCode('old-code');
  runtime.setOneBotContext({ core: { selfInfo: { online: false } } });
  runtime.invalidateLoginSession('账号已下线');
  runtime.setQQLoginError('迟到的旧登录错误');
  runtime.setQQLoginError('');
  runtime.setQQLoginPhase('waiting_qrcode');
  runtime.setQQLoginStatus(true);
  runtime.setQQLoginPhase('ready');
  expect(runtime.acceptLoginSuccess()).toBe(false);
  expect(runtime.prepareLoginQRCodeOnConnect()).toBe(false);
  expect(runtime.receiveLoginQRCode('late-code')).toBe(false);
  expect(runtime.getQQLoginStatus()).toBe(false);
  expect(runtime.getQQLoginPhase()).toBe('reconnecting');
  expect(runtime.getQQLoginQrcodeURL()).toBe('');
  expect(runtime.getQQLoginError()).toBe('账号已下线');
  expect(runtime.getOneBotContext().core.selfInfo.online).toBe(false);
});

test('a successful new login initializes normally and an offline Core is never made online by a callback', () => {
  expect(runtime.acceptLoginSuccess()).toBe(true);
  expect(runtime.getQQLoginPhase()).toBe('initializing');
  runtime.setOneBotContext({ core: { selfInfo: { online: false } } });
  expect(runtime.acceptLoginSuccess()).toBe(false);
  expect(runtime.getOneBotContext().core.selfInfo.online).toBe(false);
});

test('native already-logged-in with an offline Core rebuilds the service instead of blocking future scans', async () => {
  const restart = vi.fn(async () => ({ result: true, message: 'accepted' }));
  runtime.setRestartProcessCall(restart);
  runtime.setQQLoginStatus(true);
  runtime.setOneBotContext({ core: { selfInfo: { online: false } } });
  expect(await runtime.handleAlreadyLoggedIn()).toBe(true);
  expect(restart).toHaveBeenCalledTimes(1);
  expect(runtime.getQQLoginStatus()).toBe(false);
  expect(runtime.isLoginSessionInvalidated()).toBe(true);
});

test('native duplicate login on a healthy or initializing session does not restart it', async () => {
  const restart = vi.fn();
  runtime.setRestartProcessCall(restart);
  runtime.setQQLoginStatus(true);
  expect(await runtime.handleAlreadyLoggedIn()).toBe(false);
  runtime.setOneBotContext({ core: { selfInfo: { online: true } } });
  expect(await runtime.handleAlreadyLoggedIn()).toBe(false);
  expect(restart).not.toHaveBeenCalled();
});

test('failed restart can be retried by refresh without reusing the invalid native login service', async () => {
  const native = vi.fn(async () => {});
  const restart = vi.fn().mockResolvedValueOnce({ result: false, message: 'temporary failure' }).mockResolvedValue({ result: true, message: 'accepted' });
  runtime.setRestartProcessCall(restart);
  runtime.setRefreshQRCodeCallback(native);
  expect((await runtime.recoverLoginSession('封控下线')).result).toBe(false);
  expect(runtime.getQQLoginPhase()).toBe('offline');
  expect(runtime.getQQLoginError()).toContain('temporary failure');
  await expect(runtime.refreshQRCode()).rejects.toThrow('QQ_LOGIN_SERVICE_RESTARTING');
  expect(restart).toHaveBeenCalledTimes(2);
  expect(native).not.toHaveBeenCalled();
  expect(runtime.getQQLoginPhase()).toBe('reconnecting');
});

test('repeated and concurrent manual/automatic restart requests schedule only one exit', async () => {
  vi.useFakeTimers();
  const exit = vi.fn();
  runtime.setRestartProcessCall(createSingleProcessRestart(true, exit));
  const results = await Promise.all([runtime.requestRestartProcess(), runtime.requestRestartProcess(), runtime.recoverLoginSession()]);
  expect(results.every(result => result.result)).toBe(true);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(499);
  expect(exit).not.toHaveBeenCalled();
  await runtime.requestRestartProcess();
  await vi.advanceTimersByTimeAsync(1);
  expect(exit).toHaveBeenCalledExactlyOnceWith(75);
});

test('unsupported single-process startup returns an actionable error without exiting', async () => {
  const exit = vi.fn();
  const result = await createSingleProcessRestart(false, exit)();
  expect(result.result).toBe(false);
  expect(result.message).toContain('launcher-linux.sh');
  expect(result.message).not.toContain('未初始化');
  expect(exit).not.toHaveBeenCalled();
});

test('a throwing restart callback is reported and can be retried', async () => {
  const restart = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue({ result: true, message: 'ok' });
  runtime.setRestartProcessCall(restart);
  expect((await runtime.recoverLoginSession()).message).toBe('unavailable');
  expect(runtime.getQQLoginPhase()).toBe('offline');
  expect((await runtime.requestRestartProcess()).result).toBe(true);
  expect(restart).toHaveBeenCalledTimes(2);
});

test.each(['invalidated', 'offline-core'])('%s sessions reject quick/password/captcha/new-device login before invoking native code', async (state) => {
  const native = vi.fn(async () => ({ result: true, message: '' }));
  runtime.setQuickLoginCall(native);
  runtime.setPasswordLoginCall(native);
  runtime.setCaptchaLoginCall(native);
  runtime.setNewDeviceLoginCall(native);
  if (state === 'invalidated') runtime.invalidateLoginSession('kicked');
  else runtime.setOneBotContext({ core: { selfInfo: { online: false } } });
  const results = await Promise.all([runtime.requestQuickLogin('123'), runtime.requestPasswordLogin('123', 'md5'), runtime.requestCaptchaLogin('123', 'md5', 'ticket', 'rand', 'sid'), runtime.requestNewDeviceLogin('123', 'md5', 'sig')]);
  expect(results.every(result => !result.result)).toBe(true);
  expect(native).not.toHaveBeenCalled();
});

test('manual restart failure before login preserves the usable QR code', async () => {
  runtime.receiveLoginQRCode('usable-code');
  runtime.setRestartProcessCall(createSingleProcessRestart(false, vi.fn()));
  expect((await runtime.requestRestartProcess()).result).toBe(false);
  expect(runtime.getQQLoginQrcodeURL()).toBe('usable-code');
  expect(runtime.isLoginSessionInvalidated()).toBe(false);
  expect(runtime.getQQLoginPhase()).toBe('waiting_qrcode');
});

test('detecting a stale native service during refresh clears the pending request and leaves failure retryable', async () => {
  runtime.setRestartProcessCall(async () => ({ result: false, message: 'restart unavailable' }));
  runtime.setRefreshQRCodeCallback(async () => { await runtime.recoverLoginSession(); });
  await expect(runtime.refreshQRCode()).rejects.toThrow('QQ_LOGIN_SERVICE_RESTARTING');
  await Promise.resolve();
  await Promise.resolve();
  expect(runtime.getQQLoginPhase()).toBe('offline');
  expect(runtime.getQQLoginError()).toContain('restart unavailable');
  runtime.setRestartProcessCall(async () => ({ result: true, message: 'ok' }));
  await expect(runtime.refreshQRCode()).rejects.toThrow('QQ_LOGIN_SERVICE_RESTARTING');
});

test('temporary network loss still allows native self-recovery without a restart', async () => {
  vi.useFakeTimers();
  let online = false;
  const restart = vi.fn(async () => true);
  const offline = createOfflineRecovery({
    isOnline: () => online,
    onOffline: () => { runtime.setQQLoginStatus(false); runtime.setQQLoginPhase('reconnecting'); },
    onRecovered: () => { runtime.setQQLoginStatus(true); runtime.setQQLoginPhase('ready'); },
    restart,
  });
  offline('network', true);
  expect(runtime.acceptLoginSuccess()).toBe(false);
  online = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(runtime.getQQLoginStatus()).toBe(true);
  expect(runtime.isLoginSessionInvalidated()).toBe(false);
  expect(restart).not.toHaveBeenCalled();
});

test('login-page restart responds successfully before the process exit callback', async () => {
  const { QQRestartNapCatHandler } = await import('../napcat-webui-backend/src/api/QQLogin');
  const exit = vi.fn();
  runtime.setRestartProcessCall(createSingleProcessRestart(true, exit));
  const app = express();
  app.post('/restart', QQRestartNapCatHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const port = (server.address() as import('node:net').AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/restart`, { method: 'POST' });
    expect((await response.json() as { code: number; }).code).toBe(0);
    expect(exit).not.toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(exit).toHaveBeenCalledExactlyOnceWith(75);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('refresh endpoint retries a failed restart and reports restarting, not already logged in', async () => {
  const { QQRefreshQRcodeHandler } = await import('../napcat-webui-backend/src/api/QQLogin');
  runtime.setRestartProcessCall(async () => ({ result: false, message: 'first failed' }));
  await runtime.recoverLoginSession();
  runtime.setRestartProcessCall(async () => ({ result: true, message: 'ok' }));
  const json = vi.fn();
  const response = { json, status: vi.fn().mockReturnThis() };
  await QQRefreshQRcodeHandler({} as never, response as never, vi.fn());
  expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: 0, data: { qrcodeurl: '', restarting: true } }));
});

test('refresh reconciles a stale logged-in flag against the offline Core before rejecting the request', async () => {
  const { QQRefreshQRcodeHandler } = await import('../napcat-webui-backend/src/api/QQLogin');
  const native = vi.fn(async () => {});
  const restart = vi.fn(async () => ({ result: true, message: 'ok' }));
  runtime.setQQLoginStatus(true);
  runtime.setQQLoginPhase('ready');
  runtime.setOneBotContext({ core: { selfInfo: { online: false } } });
  runtime.setRestartProcessCall(restart);
  runtime.setRefreshQRCodeCallback(native);
  const json = vi.fn();
  await QQRefreshQRcodeHandler({} as never, { json, status: vi.fn().mockReturnThis() } as never, vi.fn());
  expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: 0, data: { qrcodeurl: '', restarting: true } }));
  expect(native).not.toHaveBeenCalled();
  expect(restart).toHaveBeenCalledTimes(1);
  expect(runtime.getQQLoginStatus()).toBe(false);
});
