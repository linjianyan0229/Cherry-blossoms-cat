'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { constants } = require('node:os');
const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');

const RESTART_EXIT_CODE = 75;

// 仅检查自己创建的进程组。僵尸已不再占用 QQ 数据/端口，留给容器 init 回收。
async function hasLiveGroupMembers (pid) {
  for (const entry of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = await fs.readFile(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[2]) === pid && fields[0] !== 'Z' && fields[0] !== 'X') return true;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  return false;
}

function signalGroup (pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function main () {
  const [command, ...args] = process.argv.slice(2);
  if (process.platform !== 'linux' || !command) throw new Error('需要 Linux 和 QQ 启动命令');
  const env = {
    ...process.env,
    NAPCAT_RESTART_SUPERVISED: '1',
    // 同一启动器生命周期共享密钥，重启后浏览器无需重新输入 WebUI token。
    NAPCAT_WEBUI_JWT_SECRET_KEY: process.env.NAPCAT_WEBUI_JWT_SECRET_KEY || randomBytes(32).toString('hex'),
  };
  let child;
  let stopCode;
  let killTimer;
  const stop = signal => {
    if (stopCode !== undefined) return;
    stopCode = signal === 'SIGINT' ? 130 : 143;
    signalGroup(child?.pid, signal);
    killTimer = setTimeout(() => signalGroup(child?.pid, 'SIGKILL'), 3000);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    while (true) {
      if (stopCode !== undefined) return stopCode;
      child = spawn(command, args, { env, detached: true, stdio: 'inherit' });
      const outcome = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      clearTimeout(killTimer);
      // 旧 QQ 已退出，再清理它自己的辅助进程；不能影响另一实例或 Xvfb。
      signalGroup(child.pid, 'SIGKILL');
      const deadline = Date.now() + 2000;
      while (await hasLiveGroupMembers(child.pid)) {
        if (Date.now() >= deadline) throw new Error('旧 QQ 进程组尚未退出，已停止重启');
        await delay(25);
      }
      child = undefined;
      if (stopCode !== undefined) return stopCode;
      if (outcome.code !== RESTART_EXIT_CODE || outcome.signal) {
        return outcome.code ?? (128 + (constants.signals[outcome.signal] || 1));
      }
      // 重启后等待新扫码，禁止命令行、环境变量和 WebUI 配置自动登录被踢账号。
      env.NAPCAT_SKIP_AUTO_LOGIN = '1';
    }
  } finally {
    clearTimeout(killTimer);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    signalGroup(child?.pid, 'SIGKILL');
  }
}

main().then(code => { process.exitCode = code; }, error => {
  console.error('[NapCat] Linux 重启守护进程失败:', error.message);
  process.exitCode = 1;
});
