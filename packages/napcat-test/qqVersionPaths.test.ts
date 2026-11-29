import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getQQPackageInfoPath, getQQVersionConfigPath } from '@/napcat-common/src/helper';
import { getMajorPath, loadQQWrapper } from '@/napcat-core/index';
import { QQBasicInfoWrapper } from '@/napcat-core/helper/qq-basic-info';
import type { LogWrapper } from '@/napcat-core/helper/log';

const execDescriptor = Object.getOwnPropertyDescriptor(process, 'execPath')!;
let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-version-paths-'));
  for (const name of ['NAPCAT_QQ_PACKAGE_INFO_PATH', 'NAPCAT_QQ_VERSION_CONFIG_PATH', 'NAPCAT_WRAPPER_PATH']) {
    vi.stubEnv(name, '');
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.defineProperty(process, 'execPath', execDescriptor);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function write (filename: string, content: unknown) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, typeof content === 'string' ? content : JSON.stringify(content));
}

function fixture (platform: 'linux' | 'darwin' | 'win32', legacy = false) {
  vi.spyOn(os, 'platform').mockReturnValue(platform);
  const userHome = path.join(scratch, 'home');
  vi.spyOn(os, 'homedir').mockReturnValue(userHome);
  const version = platform === 'linux' ? '3.2.34-53644' : platform === 'darwin' ? '7.0.2-53644' : '9.9.36-53644';
  const install = path.join(scratch, 'QQ installation');
  const executable = platform === 'darwin' ? path.join(install, 'Contents/MacOS/QQ') : path.join(install, 'QQ');
  const app = legacy
    ? path.join(path.dirname(executable), 'resources/app/versions', version)
    : platform === 'darwin'
      ? path.join(install, 'Contents/Resources/app')
      : platform === 'win32'
        ? path.join(install, 'versions', version, 'resources/app')
        : path.join(install, 'resources/app');
  const config = legacy
    ? path.join(path.dirname(executable), 'resources/app/versions/config.json')
    : platform === 'linux'
      ? path.join(userHome, '.config/QQ/versions/config.json')
      : platform === 'darwin'
        ? path.join(userHome, 'Library/Application Support/QQ/versions/config.json')
        : path.join(install, 'versions/config.json');
  const packageInfo = { version, buildVersion: '53644', platform, eleArch: process.arch };
  write(path.join(app, 'package.json'), packageInfo);
  write(path.join(app, 'wrapper.node'), 'fixture: never load native code');
  write(path.join(app, 'major.node'), 'QQAppId/537391664\0');
  Object.defineProperty(process, 'execPath', { ...execDescriptor, value: executable });
  const log = vi.fn();
  const logger = { log } as unknown as LogWrapper;
  const configInfo = { baseVersion: version, curVersion: version, buildId: '53644', prevVersion: '', onErrorVersions: [] };
  return { version, executable, app, config, packageInfo, configInfo, logger };
}

function expectNativePaths (info: QQBasicInfoWrapper, app: string) {
  expect(info.QQPackageInfoPath).toBe(path.join(app, 'package.json'));
  expect(getMajorPath(info.QQMainPath!, info.getFullQQVersion())).toBe(path.join(app, 'major.node'));
  const dlopen = vi.spyOn(process, 'dlopen').mockImplementation(() => {});
  loadQQWrapper(info.QQMainPath, info.getFullQQVersion());
  expect(dlopen).toHaveBeenCalledExactlyOnceWith(expect.anything(), path.join(app, 'wrapper.node'));
}

describe('QQ metadata and native path identity', () => {
  it.each(['linux', 'darwin'] as const)('ignores unrelated HOME quick-update metadata beside a complete %s installation', (platform) => {
    const f = fixture(platform);
    write(f.config, { ...f.configInfo, curVersion: '3.2.35-54395', buildId: '54395' });
    const info = new QQBasicInfoWrapper({ logger: f.logger });
    expect(info.isQuickUpdate).toBe(false);
    expect(info.getFullQQVersion()).toBe(f.version);
    expect(info.getQQBuildStr()).toBe('53644');
    expectNativePaths(info, f.app);
  });

  it.each(['linux', 'darwin'] as const)('does not parse a corrupt ambient %s config when loading the installed package', (platform) => {
    const f = fixture(platform);
    write(f.config, 'not JSON');
    expect(new QQBasicInfoWrapper({ logger: f.logger }).getFullQQVersion()).toBe(f.version);
  });

  it('preserves the Linux launcher explicit version/package/wrapper configuration', () => {
    const f = fixture('linux');
    write(f.config, { ...f.configInfo, curVersion: '3.2.35-54395' });
    const explicit = path.join(scratch, 'runtime/qq-version.json');
    write(explicit, f.configInfo);
    vi.stubEnv('NAPCAT_QQ_VERSION_CONFIG_PATH', explicit);
    vi.stubEnv('NAPCAT_QQ_PACKAGE_INFO_PATH', path.join(f.app, 'package.json'));
    vi.stubEnv('NAPCAT_WRAPPER_PATH', path.join(f.app, 'wrapper.node'));
    expect(getQQVersionConfigPath(f.executable)).toBe(explicit);
    const info = new QQBasicInfoWrapper({ logger: f.logger });
    expect(info.isQuickUpdate).toBe(true);
    expect(info.getFullQQVersion()).toBe(f.version);
    expectNativePaths(info, f.app);
  });

  it.each(['linux', 'darwin', 'win32'] as const)('rejects an explicit %s quick-update mismatch before AppID lookup', (platform) => {
    const f = fixture(platform);
    write(f.config, { ...f.configInfo, curVersion: f.version.replace('53644', '54395'), buildId: '54395' });
    vi.stubEnv('NAPCAT_QQ_VERSION_CONFIG_PATH', f.config);
    vi.stubEnv('NAPCAT_QQ_PACKAGE_INFO_PATH', path.join(f.app, 'package.json'));
    const lookup = vi.spyOn(QQBasicInfoWrapper.prototype, 'getAppidV2ByMajor');
    expect(() => new QQBasicInfoWrapper({ logger: f.logger })).toThrow('QQ快更版本与实际加载的 package.json 不一致');
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(['linux', 'darwin', 'win32'] as const)('rejects inconsistent %s package fields before initialization', (platform) => {
    const f = fixture(platform);
    write(path.join(f.app, 'package.json'), { ...f.packageInfo, buildVersion: '40767' });
    write(f.config, f.configInfo);
    expect(() => new QQBasicInfoWrapper({ logger: f.logger })).toThrow('version 与 buildVersion 不一致');
  });

  it.each(['linux', 'darwin', 'win32'] as const)('preserves the legacy versioned %s package and native layout', (platform) => {
    const f = fixture(platform, true);
    write(f.config, f.configInfo);
    expect(getQQVersionConfigPath(f.executable)).toBe(f.config);
    expect(getQQPackageInfoPath(f.executable, f.version)).toBe(path.join(f.app, 'package.json'));
    const info = new QQBasicInfoWrapper({ logger: f.logger });
    expect(info.isQuickUpdate).toBe(true);
    expect(info.getFullQQVersion()).toBe(f.version);
    expectNativePaths(info, f.app);
  });

  it('preserves the modern Windows version directory', () => {
    const f = fixture('win32');
    write(f.config, { ...f.configInfo, buildId: '52892' });
    const info = new QQBasicInfoWrapper({ logger: f.logger });
    expect(info.getFullQQVersion()).toBe(f.version);
    expect(info.getQQBuildStr()).toBe('53644');
    expectNativePaths(info, f.app);
  });
});
