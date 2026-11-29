import fs from 'node:fs';
import { systemPlatform } from 'napcat-common/src/system';
import { getDefaultQQVersionConfigInfo, getQQPackageInfoPath, getQQVersionConfigPath, parseAppidFromMajor, parseAppidFromMajorV2 } from 'napcat-common/src/helper';
import AppidTable from '@/napcat-core/external/appid.json';
import { LogWrapper } from './log';
import { getMajorPath } from '@/napcat-core/index';
import { QQAppidTableType, QQPackageInfoType, QQVersionConfigType } from 'napcat-common/src/types';
import path from 'node:path';

function parseQQBuild (build: string | undefined, label: string): number {
  const value = Number(build);
  if (typeof build !== 'string' || build.trim() !== build || !/^\d+$/.test(build) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label}无效: ${String(build)}`);
  }
  return value;
}

function readQQVersion (fullVersion: string | undefined, build: string | undefined) {
  const match = typeof fullVersion === 'string' && fullVersion.trim() === fullVersion &&
    fullVersion.match(/^(\d+\.\d+\.\d+)(?:[-.](\d+))?$/);
  if (!match) throw new Error(`QQ版本格式无效: ${String(fullVersion)}`);
  const currentBuild = parseQQBuild(build ?? match[2], 'QQ当前构建号');
  if (match[2] !== undefined && parseQQBuild(match[2], 'QQ版本构建号') !== currentBuild) {
    throw new Error(`QQ version 与 buildVersion 不一致: ${fullVersion} / ${build}`);
  }
  return { version: match[1]!, build: String(currentBuild) };
}

export function formatQUAFallback (platform: NodeJS.Platform, fullVersion: string, build: string | undefined): string {
  const identity = readQQVersion(fullVersion, build);
  const platformMapping: Partial<Record<NodeJS.Platform, string>> = {
    win32: 'WIN',
    darwin: 'MAC',
    linux: 'LNX',
  };
  return `V1_${platformMapping[platform] ?? 'WIN'}_NQ_${identity.version}_${identity.build}_GW_B`;
}

export class QQBasicInfoWrapper {
  QQMainPath: string | undefined;
  QQPackageInfoPath: string | undefined;
  QQVersionConfigPath: string | undefined;
  isQuickUpdate: boolean | undefined;
  QQVersionConfig: QQVersionConfigType | undefined;
  QQPackageInfo: QQPackageInfoType | undefined;
  QQVersionAppid: string | undefined;
  QQVersionQua: string | undefined;
  context: { logger: LogWrapper; };

  constructor (context: { logger: LogWrapper; }) {
    // 基础目录获取
    this.context = context;
    this.QQMainPath = process.execPath;
    if (process.platform === 'darwin' && path.basename(this.QQMainPath) === 'QQ Helper') {
      // 实用进程特殊处理 实用进程目录和QQ差远了
      this.QQMainPath = path.resolve(path.dirname(this.QQMainPath), '../../../../', 'MacOS', 'QQ');
    }
    this.QQVersionConfigPath = getQQVersionConfigPath(this.QQMainPath);

    // 基础信息获取 无快更则启用默认模板填充
    this.isQuickUpdate = !!this.QQVersionConfigPath;
    this.QQVersionConfig = this.isQuickUpdate
      ? JSON.parse(fs.readFileSync(this.QQVersionConfigPath!).toString())
      : getDefaultQQVersionConfigInfo();

    this.QQPackageInfoPath = getQQPackageInfoPath(this.QQMainPath, this.QQVersionConfig?.curVersion);
    this.QQPackageInfo = JSON.parse(fs.readFileSync(this.QQPackageInfoPath).toString());
    const { appid: IQQVersionAppid, qua: IQQVersionQua } = this.getAppidV2();
    this.QQVersionAppid = IQQVersionAppid;
    this.QQVersionQua = IQQVersionQua;
  }

  // 基础函数
  private getVersionIdentity () {
    const installed = readQQVersion(this.QQPackageInfo?.version, this.QQPackageInfo?.buildVersion);
    if (this.isQuickUpdate) {
      const activeVersion = this.QQVersionConfig?.curVersion;
      // buildId 可能仍是基础安装的 Build；完整 curVersion 自带的 Build 优先。
      const activeBuild = activeVersion?.match(/^\d+\.\d+\.\d+[-.](\d+)$/)?.[1] ?? this.QQVersionConfig?.buildId;
      const active = readQQVersion(activeVersion, activeBuild);
      if (active.version !== installed.version || active.build !== installed.build) {
        throw new Error(`QQ快更版本与实际加载的 package.json 不一致: ${activeVersion} / ${this.QQPackageInfo?.version}`);
      }
    }
    return installed;
  }

  getQQBuildStr () {
    return this.getVersionIdentity().build;
  }

  getFullQQVersion () {
    this.getVersionIdentity();
    const version = this.isQuickUpdate ? this.QQVersionConfig?.curVersion : this.QQPackageInfo?.version;
    if (!version) throw new Error('QQ版本获取失败');
    return version;
  }

  requireMinNTQQBuild (buildStr: string) {
    const currentBuild = parseQQBuild(this.getQQBuildStr(), 'QQ当前构建号');
    const minimumBuild = parseQQBuild(buildStr, 'QQ最低构建号');
    return currentBuild >= minimumBuild;
  }

  // 此方法不要直接使用
  getQUAFallback () {
    return formatQUAFallback(systemPlatform, this.getFullQQVersion(), this.getQQBuildStr());
  }

  getAppIdFallback () {
    const platformMapping: Partial<Record<NodeJS.Platform, string>> = {
      win32: '537246092',
      darwin: '537246140',
      linux: '537246140',
    };
    return platformMapping[systemPlatform] ?? '537246092';
  }

  getAppidV2 (): { appid: string; qua: string; } {
    // 通过已有表 性能好
    const appidTable = AppidTable as unknown as QQAppidTableType;
    const fullVersion = this.getFullQQVersion();
    if (fullVersion) {
      // Linux 的无架构条目仅供 x64 使用，其他架构缺项时扫描实际安装包。
      const allowVersionOnly = systemPlatform !== 'linux' || process.arch === 'x64';
      const data = appidTable[`${fullVersion}-${process.arch}`] ?? (allowVersionOnly ? appidTable[fullVersion] : undefined);
      if (data) {
        return data;
      }
    }
    // 通过Major拉取 性能差
    try {
      const majorAppid = this.getAppidV2ByMajor(fullVersion);
      if (majorAppid) {
        this.context.logger.log('[QQ版本兼容性检测] 当前版本Appid未内置 通过Major获取 为了更好的性能请尝试更新NapCat');
        return { appid: majorAppid, qua: this.getQUAFallback() };
      }
    } catch {
      this.context.logger.log('[QQ版本兼容性检测] 通过Major 获取Appid异常 请检测NapCat/QQNT是否正常');
    }
    if (systemPlatform === 'linux' && process.arch !== 'x64') {
      throw new Error(`无法确定 Linux ${process.arch} QQ ${fullVersion} 的 AppID，请检查对应架构的 major.node 或补充架构专属映射`);
    }
    // 最终兜底为老版本
    this.context.logger.log('[QQ版本兼容性检测] 获取Appid异常 请检测NapCat/QQNT是否正常');
    this.context.logger.log(`[QQ版本兼容性检测] ${fullVersion} 版本兼容性不佳，可能会导致一些功能无法正常使用`);
    return { appid: this.getAppIdFallback(), qua: this.getQUAFallback() };
  }

  getAppidV2ByMajor (QQVersion: string) {
    if (!this.QQMainPath) {
      throw new Error('QQMainPath未定义 无法通过Major获取Appid');
    }
    const majorPath = getMajorPath(this.QQMainPath, QQVersion);
    // 优先通过 QQAppId/ 标记搜索
    const appidV2 = parseAppidFromMajorV2(majorPath);
    if (appidV2) {
      return appidV2;
    }
    // 回落到旧方式
    const appid = parseAppidFromMajor(majorPath);
    return appid;
  }
}
