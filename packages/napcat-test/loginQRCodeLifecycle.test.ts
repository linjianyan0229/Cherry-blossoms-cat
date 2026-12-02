import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WebUiDataRuntime as runtime } from '../napcat-webui-backend/src/helper/Data';

beforeEach(() => {
  vi.useFakeTimers();
  runtime.setQQLoginStatus(false);
  runtime.setQQLoginPhase('offline');
  runtime.setQQLoginPhase('waiting_qrcode');
  runtime.setRefreshQRCodeCallback(async () => {});
});

afterEach(() => { vi.useRealTimers(); });

test('an expired scanned code cannot be republished by a delayed picture or scan', () => {
  runtime.receiveLoginQRCode('first');
  runtime.markLoginQRCodeScanned();
  expect(runtime.expireLoginQRCode()).toBe(true);
  expect(runtime.receiveLoginQRCode('first')).toBe(false);
  expect(runtime.markLoginQRCodeScanned()).toBe(false);
  expect(runtime.getQQLoginQrcodeURL()).toBe('');
  expect(runtime.getQQLoginPhase()).toBe('waiting_qrcode');
  expect(runtime.receiveLoginQRCode('replacement')).toBe(true);
});

test('a repeated connection must preserve phone confirmation; a new connection after disconnect can request a code', () => {
  runtime.receiveLoginQRCode('before-disconnect');
  runtime.markLoginQRCodeScanned();
  expect(runtime.prepareLoginQRCodeOnConnect()).toBe(false);
  expect(runtime.getQQLoginPhase()).toBe('qrcode_scanned');
  runtime.setQQLoginPhase('offline');
  expect(runtime.prepareLoginQRCodeOnConnect()).toBe(true);
  expect(runtime.receiveLoginQRCode('after-disconnect')).toBe(true);
});

test('concurrent refreshes share one request and ignore the retired picture', async () => {
  const request = vi.fn(async () => {});
  runtime.receiveLoginQRCode('original');
  runtime.setRefreshQRCodeCallback(request);
  const first = runtime.refreshQRCode();
  const second = runtime.refreshQRCode();
  expect(request).toHaveBeenCalledTimes(1);
  expect(runtime.receiveLoginQRCode('original')).toBe(false);
  runtime.receiveLoginQRCode('replacement-2');
  await expect(Promise.all([first, second])).resolves.toEqual(['replacement-2', 'replacement-2']);
});

test('a late native rejection cannot cancel a later attempt after reconnecting', async () => {
  let reject!: (error: Error) => void;
  runtime.setRefreshQRCodeCallback(() => new Promise<void>((_, r) => { reject = r; }));
  const interrupted = expect(runtime.refreshQRCode()).rejects.toThrow('RESTARTING');
  runtime.setQQLoginPhase('reconnecting');
  await interrupted;
  runtime.setQQLoginPhase('offline');
  runtime.setRefreshQRCodeCallback(async () => {});
  const retry = runtime.refreshQRCode();
  reject(new Error('late'));
  await Promise.resolve();
  expect(runtime.getQQLoginPhase()).toBe('generating_qrcode');
  runtime.receiveLoginQRCode('retry');
  await expect(retry).resolves.toBe('retry');
});

test('a hung native request has a deadline; retry accepts a synchronous picture', async () => {
  runtime.setRefreshQRCodeCallback(() => new Promise<void>(() => {}));
  const timeout = expect(runtime.refreshQRCode()).rejects.toThrow('超时');
  await vi.advanceTimersByTimeAsync(10_000);
  await timeout;
  expect(runtime.getQQLoginPhase()).toBe('offline');
  runtime.setRefreshQRCodeCallback(async () => { runtime.receiveLoginQRCode('synchronous'); });
  await expect(runtime.refreshQRCode()).resolves.toBe('synchronous');
});

test('native failure after scanning clears the code and allows an explicit retry', async () => {
  runtime.receiveLoginQRCode('phone-confirmation');
  runtime.markLoginQRCodeScanned();
  expect(runtime.failLoginQRCode(1, 10)).toBe(true);
  expect(runtime.getQQLoginStatus()).toBe(false);
  expect(runtime.getQQLoginPhase()).toBe('offline');
  expect(runtime.getQQLoginQrcodeURL()).toBe('');
  expect(runtime.getQQLoginError()).toContain('1/10');
  expect(runtime.receiveLoginQRCode('phone-confirmation')).toBe(false);
  expect(runtime.receiveLoginQRCode('late-picture')).toBe(false);
  expect(runtime.markLoginQRCodeScanned()).toBe(false);
  runtime.setRefreshQRCodeCallback(async () => { runtime.receiveLoginQRCode('phone-retry'); });
  await expect(runtime.refreshQRCode()).resolves.toBe('phone-retry');
  expect(runtime.getQQLoginError()).toBe('');
});

test('an old session failure while requesting a replacement cannot cancel the new request', async () => {
  runtime.receiveLoginQRCode('replace-before-error');
  const replacement = runtime.refreshQRCode();
  expect(runtime.failLoginQRCode(1, 10)).toBe(false);
  expect(runtime.getQQLoginPhase()).toBe('generating_qrcode');
  runtime.receiveLoginQRCode('replace-after-error');
  await expect(replacement).resolves.toBe('replace-after-error');
  expect(runtime.getQQLoginError()).toBe('');
});

test.each(['initializing', 'ready'] as const)('a late native session failure cannot roll back %s', phase => {
  runtime.setQQLoginError('');
  runtime.setQQLoginStatus(true);
  runtime.setQQLoginPhase(phase);
  expect(runtime.failLoginQRCode(1, 10)).toBe(false);
  expect(runtime.getQQLoginStatus()).toBe(true);
  expect(runtime.getQQLoginPhase()).toBe(phase);
  expect(runtime.getQQLoginError()).toBe('');
});

test('native failure cannot replace recovery state or its error', () => {
  runtime.setQQLoginError('recovery');
  runtime.setQQLoginPhase('reconnecting');
  expect(runtime.failLoginQRCode(1, 10)).toBe(false);
  expect(runtime.getQQLoginPhase()).toBe('reconnecting');
  expect(runtime.getQQLoginError()).toBe('recovery');
});
