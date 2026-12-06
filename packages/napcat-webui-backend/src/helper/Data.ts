import store from 'napcat-common/src/store';
import { napCatVersion } from 'napcat-common/src/version';
import { NapCatCoreWorkingEnv, type LoginRuntimeType, type QQLoginPhase } from '../types';

const LoginRuntime: LoginRuntimeType = {
  workingEnv: NapCatCoreWorkingEnv.Unknown,
  LoginCurrentTime: Date.now(),
  LoginCurrentRate: 0,
  QQLoginStatus: false, // 已实现 但太傻了 得去那边注册个回调刷新
  QQLoginPhase: 'waiting_qrcode',
  QQQRCodeURL: '',
  QQLoginUin: '',
  QQLoginInfo: {
    uid: '',
    uin: '',
    nick: '',
  },
  QQLoginError: '',
  QQVersion: 'unknown',
  QQDataPath: '',
  OneBotContext: null,
  onQQLoginStatusChange: async (status: boolean) => {
    WebUiDataRuntime.setQQLoginStatus(status);
  },
  onWebUiTokenChange: async (_token: string) => {

  },
  onRefreshQRCode: async () => {
    // 默认空实现，由 shell 注册真实回调
  },
  NapCatHelper: {
    onOB11ConfigChanged: async () => {

    },
    onQuickLoginRequested: async () => {
      return { result: false, message: '' };
    },
    onPasswordLoginRequested: async () => {
      return { result: false, message: '密码登录功能未初始化' };
    },
    onCaptchaLoginRequested: async () => {
      return { result: false, message: '验证码登录功能未初始化' };
    },
    onNewDeviceLoginRequested: async () => {
      return { result: false, message: '新设备登录功能未初始化' };
    },
    onRestartProcessRequested: async () => {
      return { result: false, message: '当前启动方式不支持进程重启，请从外部重启 QQ/NapCat' };
    },
    QQLoginList: [],
    NewQQLoginList: [],
  },
  NapCatVersion: napCatVersion,
  WebUiConfigQuickFunction: async () => {

  },
};

// QQ 的取码回调不带请求 ID；同一时间只允许一个刷新在等待回调。
let refresh: { promise: Promise<string>; resolve: (url: string) => void; reject: (error: Error) => void; } | undefined;
let retiredQRCode = '';
// 被踢的原生 Session 只能随进程重建，不能通过再次扫码或迟到的成功事件复用。
let loginSessionInvalidated = false;
let restartRequest: Promise<{ result: boolean; message: string; }> | undefined;
const recoveryMessage = '登录服务正在恢复，请等待新二维码；恢复失败时请点击重启 NapCat';

function retireQRCode () {
  if (LoginRuntime.QQQRCodeURL) retiredQRCode = LoginRuntime.QQQRCodeURL;
  LoginRuntime.QQQRCodeURL = '';
}

export const WebUiDataRuntime = {
  setWorkingEnv (env: NapCatCoreWorkingEnv): void {
    LoginRuntime.workingEnv = env;
  },
  getWorkingEnv (): NapCatCoreWorkingEnv {
    return LoginRuntime.workingEnv;
  },
  setWebUiTokenChangeCallback (func: (token: string) => Promise<void>): void {
    LoginRuntime.onWebUiTokenChange = func;
  },
  getWebUiTokenChangeCallback (): (token: string) => Promise<void> {
    return LoginRuntime.onWebUiTokenChange;
  },
  checkLoginRate (ip: string, RateLimit: number): boolean {
    const key = `login_rate:${ip}`;
    const count = store.get<number>(key) || 0;

    if (count === 0) {
      // 第一次访问，设置计数器为1，并设置60秒过期
      store.set(key, 1, 60);
      return true;
    }

    if (count >= RateLimit) {
      return false;
    }

    store.set(key, count + 1);
    return true;
  },

  getQQLoginStatus (): LoginRuntimeType['QQLoginStatus'] {
    // 原生在线事件与离线恢复回调之间也不能把已离线账号报成“已登录”。
    if (LoginRuntime.QQLoginStatus && LoginRuntime.OneBotContext?.core?.selfInfo?.online === false) {
      LoginRuntime.QQLoginStatus = false;
      if (LoginRuntime.QQLoginPhase !== 'reconnecting') WebUiDataRuntime.setQQLoginPhase('offline');
    }
    return LoginRuntime.QQLoginStatus;
  },

  setQQLoginCallback (func: (status: boolean) => Promise<void>): void {
    LoginRuntime.onQQLoginStatusChange = func;
  },

  getQQLoginCallback (): (status: boolean) => Promise<void> {
    return LoginRuntime.onQQLoginStatusChange;
  },

  setQQLoginStatus (status: LoginRuntimeType['QQLoginStatus']): void {
    if (status && loginSessionInvalidated) return;
    LoginRuntime.QQLoginStatus = status;
    if (status) {
      WebUiDataRuntime.setQQLoginPhase(LoginRuntime.QQLoginPhase === 'ready' ? 'ready' : 'initializing');
    }
  },

  setQQLoginPhase (phase: QQLoginPhase): void {
    if (loginSessionInvalidated && phase !== 'reconnecting' && phase !== 'offline') return;
    LoginRuntime.QQLoginPhase = phase;
    if (phase === 'ready' || phase === 'initializing' || phase === 'reconnecting' || phase === 'offline') {
      retireQRCode();
      refresh?.reject(new Error(phase === 'reconnecting' ? 'QQ_LOGIN_SERVICE_RESTARTING' : '登录状态已变化，已停止刷新二维码'));
    }
  },

  getQQLoginPhase (): QQLoginPhase {
    return LoginRuntime.QQLoginPhase;
  },

  isLoginSessionInvalidated (): boolean {
    return loginSessionInvalidated;
  },

  acceptLoginSuccess (): boolean {
    if (loginSessionInvalidated || LoginRuntime.QQLoginPhase === 'reconnecting') return false;
    const selfInfo = LoginRuntime.OneBotContext?.core?.selfInfo;
    // 已初始化的 Core 必须以原生在线事件为准，登录回调不能把旧 Core 改成在线。
    if (selfInfo && selfInfo.online !== true) return false;
    WebUiDataRuntime.setQQLoginStatus(true);
    LoginRuntime.QQLoginError = '';
    WebUiDataRuntime.setQQLoginPhase(selfInfo ? 'ready' : 'initializing');
    return true;
  },

  invalidateLoginSession (message: string): void {
    loginSessionInvalidated = true;
    LoginRuntime.QQLoginStatus = false;
    LoginRuntime.QQLoginError = message;
    WebUiDataRuntime.setQQLoginPhase('reconnecting');
  },

  async recoverLoginSession (message = recoveryMessage) {
    WebUiDataRuntime.invalidateLoginSession(message);
    const result = await WebUiDataRuntime.requestRestartProcess();
    if (!result.result) {
      WebUiDataRuntime.setQQLoginPhase('offline');
      LoginRuntime.QQLoginError = `${message}\n登录服务重启失败：${result.message}`;
    }
    return result;
  },

  async handleAlreadyLoggedIn (): Promise<boolean> {
    const selfInfo = LoginRuntime.OneBotContext?.core?.selfInfo;
    if (!loginSessionInvalidated && LoginRuntime.QQLoginStatus && (!selfInfo || selfInfo.online === true)) return false;
    await WebUiDataRuntime.recoverLoginSession('检测到旧 QQ 登录会话残留，正在重新创建登录服务');
    return true;
  },

  prepareLoginQRCodeOnConnect (): boolean {
    const phase = LoginRuntime.QQLoginPhase;
    if (loginSessionInvalidated || LoginRuntime.QQLoginStatus || LoginRuntime.QQQRCodeURL ||
      (phase !== 'waiting_qrcode' && phase !== 'generating_qrcode' && phase !== 'offline')) return false;
    LoginRuntime.QQLoginPhase = 'generating_qrcode';
    return true;
  },

  receiveLoginQRCode (url: string): boolean {
    const phase = LoginRuntime.QQLoginPhase;
    if (loginSessionInvalidated || LoginRuntime.QQLoginStatus || (phase !== 'generating_qrcode' && phase !== 'waiting_qrcode') || !url || url === retiredQRCode) return false;
    if (LoginRuntime.QQQRCodeURL !== url) retireQRCode();
    LoginRuntime.QQQRCodeURL = url;
    LoginRuntime.QQLoginPhase = 'waiting_qrcode';
    LoginRuntime.QQLoginError = '';
    refresh?.resolve(url);
    return true;
  },

  markLoginQRCodeScanned (): boolean {
    if (!LoginRuntime.QQQRCodeURL || LoginRuntime.QQLoginPhase !== 'waiting_qrcode' || LoginRuntime.QQLoginStatus) return false;
    LoginRuntime.QQLoginPhase = 'qrcode_scanned';
    return true;
  },

  expireLoginQRCode (): boolean {
    if (LoginRuntime.QQLoginStatus || !LoginRuntime.QQQRCodeURL) return false;
    retireQRCode();
    LoginRuntime.QQLoginPhase = 'waiting_qrcode';
    LoginRuntime.QQLoginError = '二维码已过期，请刷新';
    return true;
  },

  failLoginQRCode (errType: number, errCode: number): boolean {
    const phase = LoginRuntime.QQLoginPhase;
    // 失败回调没有会话 ID；换码期间的回调可能属于旧码，不能取消新请求。
    if (LoginRuntime.QQLoginStatus || !LoginRuntime.QQQRCodeURL ||
      (phase !== 'waiting_qrcode' && phase !== 'qrcode_scanned')) return false;
    const error = `二维码登录失败（错误码 ${errType}/${errCode}），请重新获取二维码后扫码`;
    LoginRuntime.QQLoginError = error;
    retireQRCode();
    LoginRuntime.QQLoginPhase = 'offline';
    return true;
  },

  getQQLoginQrcodeURL (): LoginRuntimeType['QQQRCodeURL'] {
    return LoginRuntime.QQQRCodeURL;
  },

  setQQLoginInfo (info: LoginRuntimeType['QQLoginInfo']): void {
    LoginRuntime.QQLoginInfo = info;
    LoginRuntime.QQLoginUin = info.uin.toString();
  },

  getQQLoginInfo (): LoginRuntimeType['QQLoginInfo'] {
    return LoginRuntime.QQLoginInfo;
  },

  getQQLoginUin (): LoginRuntimeType['QQLoginUin'] {
    return LoginRuntime.QQLoginUin;
  },

  getQQQuickLoginList (): LoginRuntimeType['NapCatHelper']['QQLoginList'] {
    return LoginRuntime.NapCatHelper.QQLoginList;
  },

  setQQQuickLoginList (list: LoginRuntimeType['NapCatHelper']['QQLoginList']): void {
    LoginRuntime.NapCatHelper.QQLoginList = list;
  },

  getQQNewLoginList (): LoginRuntimeType['NapCatHelper']['NewQQLoginList'] {
    return LoginRuntime.NapCatHelper.NewQQLoginList;
  },

  setQQNewLoginList (list: LoginRuntimeType['NapCatHelper']['NewQQLoginList']): void {
    LoginRuntime.NapCatHelper.NewQQLoginList = list;
  },

  setQuickLoginCall (func: LoginRuntimeType['NapCatHelper']['onQuickLoginRequested']): void {
    LoginRuntime.NapCatHelper.onQuickLoginRequested = func;
  },

  requestQuickLogin: function (uin) {
    if (loginSessionInvalidated || LoginRuntime.QQLoginPhase === 'reconnecting' || LoginRuntime.OneBotContext?.core?.selfInfo?.online === false) return Promise.resolve({ result: false, message: recoveryMessage });
    return LoginRuntime.NapCatHelper.onQuickLoginRequested(uin);
  } as LoginRuntimeType['NapCatHelper']['onQuickLoginRequested'],

  setPasswordLoginCall (func: LoginRuntimeType['NapCatHelper']['onPasswordLoginRequested']): void {
    LoginRuntime.NapCatHelper.onPasswordLoginRequested = func;
  },

  requestPasswordLogin: function (uin: string, passwordMd5: string) {
    if (loginSessionInvalidated || LoginRuntime.QQLoginPhase === 'reconnecting' || LoginRuntime.OneBotContext?.core?.selfInfo?.online === false) return Promise.resolve({ result: false, message: recoveryMessage });
    return LoginRuntime.NapCatHelper.onPasswordLoginRequested(uin, passwordMd5);
  } as LoginRuntimeType['NapCatHelper']['onPasswordLoginRequested'],

  setCaptchaLoginCall (func: LoginRuntimeType['NapCatHelper']['onCaptchaLoginRequested']): void {
    LoginRuntime.NapCatHelper.onCaptchaLoginRequested = func;
  },

  requestCaptchaLogin: function (uin: string, passwordMd5: string, ticket: string, randstr: string, sid: string) {
    if (loginSessionInvalidated || LoginRuntime.QQLoginPhase === 'reconnecting' || LoginRuntime.OneBotContext?.core?.selfInfo?.online === false) return Promise.resolve({ result: false, message: recoveryMessage });
    return LoginRuntime.NapCatHelper.onCaptchaLoginRequested(uin, passwordMd5, ticket, randstr, sid);
  } as LoginRuntimeType['NapCatHelper']['onCaptchaLoginRequested'],

  setNewDeviceLoginCall (func: LoginRuntimeType['NapCatHelper']['onNewDeviceLoginRequested']): void {
    LoginRuntime.NapCatHelper.onNewDeviceLoginRequested = func;
  },

  requestNewDeviceLogin: function (uin: string, passwordMd5: string, newDevicePullQrCodeSig: string) {
    if (loginSessionInvalidated || LoginRuntime.QQLoginPhase === 'reconnecting' || LoginRuntime.OneBotContext?.core?.selfInfo?.online === false) return Promise.resolve({ result: false, message: recoveryMessage });
    return LoginRuntime.NapCatHelper.onNewDeviceLoginRequested(uin, passwordMd5, newDevicePullQrCodeSig);
  } as LoginRuntimeType['NapCatHelper']['onNewDeviceLoginRequested'],

  setOnOB11ConfigChanged (func: LoginRuntimeType['NapCatHelper']['onOB11ConfigChanged']): void {
    LoginRuntime.NapCatHelper.onOB11ConfigChanged = func;
  },

  setOB11Config: function (ob11) {
    return LoginRuntime.NapCatHelper.onOB11ConfigChanged(ob11);
  } as LoginRuntimeType['NapCatHelper']['onOB11ConfigChanged'],

  GetNapCatVersion () {
    return LoginRuntime.NapCatVersion;
  },

  setQQVersion (version: string) {
    LoginRuntime.QQVersion = version;
  },

  getQQVersion () {
    return LoginRuntime.QQVersion;
  },

  setQQDataPath (dataPath: string) {
    LoginRuntime.QQDataPath = dataPath;
  },

  getQQDataPath (): string {
    return LoginRuntime.QQDataPath;
  },

  setWebUiConfigQuickFunction (func: LoginRuntimeType['WebUiConfigQuickFunction']): void {
    LoginRuntime.WebUiConfigQuickFunction = func;
  },
  runWebUiConfigQuickFunction: async function () {
    await LoginRuntime.WebUiConfigQuickFunction();
  },

  setOneBotContext (context: any): void {
    LoginRuntime.OneBotContext = context;
  },

  getOneBotContext (): any | null {
    return LoginRuntime.OneBotContext;
  },

  setRestartProcessCall (func: () => Promise<{ result: boolean; message: string; }>): void {
    LoginRuntime.NapCatHelper.onRestartProcessRequested = func;
  },

  requestRestartProcess: async function () {
    if (restartRequest) return restartRequest;
    const pending = Promise.resolve().then(() => LoginRuntime.NapCatHelper.onRestartProcessRequested()).catch((error: unknown) => ({
      result: false, message: error instanceof Error ? error.message : String(error),
    }));
    restartRequest = pending;
    const result = await pending;
    if (result.result) {
      WebUiDataRuntime.invalidateLoginSession('正在重启 NapCat，请等待新的二维码');
    } else {
      restartRequest = undefined;
    }
    return result;
  },

  setQQLoginError (error: string): void {
    if (loginSessionInvalidated) return;
    LoginRuntime.QQLoginError = error;
  },

  getQQLoginError (): string {
    return LoginRuntime.QQLoginError;
  },

  setRefreshQRCodeCallback (func: () => Promise<void>): void {
    LoginRuntime.onRefreshQRCode = func;
  },

  getRefreshQRCodeCallback (): () => Promise<void> {
    return LoginRuntime.onRefreshQRCode;
  },

  async refreshQRCode (): Promise<string> {
    if (loginSessionInvalidated || (LoginRuntime.OneBotContext?.core?.selfInfo?.online === false && LoginRuntime.QQLoginPhase !== 'reconnecting')) {
      const result = await WebUiDataRuntime.recoverLoginSession();
      throw new Error(result.result ? 'QQ_LOGIN_SERVICE_RESTARTING' : result.message);
    }
    if (refresh) return refresh.promise;
    if (LoginRuntime.QQLoginStatus || LoginRuntime.QQLoginPhase === 'qrcode_scanned' || LoginRuntime.QQLoginPhase === 'reconnecting') {
      throw new Error('当前登录阶段无法刷新二维码');
    }
    retireQRCode();
    LoginRuntime.QQLoginError = '';
    LoginRuntime.QQLoginPhase = 'generating_qrcode';
    let resolveCode!: (url: string) => void;
    let rejectCode!: (error: Error) => void;
    const promise = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
    const pending = {
      promise,
      resolve: (url: string) => { clearTimeout(timer); refresh = undefined; resolveCode(url); },
      reject: (error: Error) => { clearTimeout(timer); refresh = undefined; rejectCode(error); },
    };
    const fail = (cause: unknown) => {
      if (refresh !== pending) return;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (!loginSessionInvalidated) {
        LoginRuntime.QQLoginPhase = 'offline';
        LoginRuntime.QQLoginError = error.message;
      }
      pending.reject(error);
    };
    const timer = setTimeout(() => fail(new Error('二维码刷新超时：QQ 登录服务未返回新的二维码')), 10_000);
    refresh = pending;
    try {
      // 先登记请求，原生服务可能在调用返回前就同步交付新码。
      LoginRuntime.onRefreshQRCode().catch(fail);
    } catch (error) {
      fail(error);
    }
    return promise;
  },
};
