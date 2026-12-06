// launcher-linux 的守护进程只把此退出码解释为一次明确的重启请求。
export const SUPERVISED_RESTART_EXIT_CODE = 75;

export function createSingleProcessRestart (
  supervised = process.env['NAPCAT_RESTART_SUPERVISED'] === '1',
  exit: (code: number) => void = code => process.exit(code)
) {
  let scheduled = false;
  return async () => {
    if (!supervised) {
      return { result: false, message: '当前单进程启动方式不支持重启，请使用新版 launcher-linux.sh 启动，或从外部重启 QQ/NapCat' };
    }
    if (!scheduled) {
      scheduled = true;
      // 先让登录页的 HTTP 请求收到响应，再退出旧的原生登录会话。
      setTimeout(() => exit(SUPERVISED_RESTART_EXIT_CODE), 500);
    }
    return { result: true, message: '已安排重启，正在重新创建登录服务' };
  };
}
