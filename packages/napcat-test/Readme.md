# NapCat-Test

## 测试方向

测试过程不涉及账号登录

## QQ 版本身份回归

`qqBasicInfo.test.ts` 覆盖完整版本和 Build 的一致性、最低 Build 边界、Linux 架构专属 AppID 选择以及三个平台的 QUA 格式。Linux 非 x64 缺少内置条目时扫描实际 `major.node`；扫描失败应报错，不使用其他架构或旧版通用 AppID。

`qqVersionPaths.test.ts` 使用临时文件检查 package、版本配置、wrapper 和 major 路径是否对应。Linux/macOS 有普通安装包时忽略 HOME 快更记录；显式版本配置与实际包不一致时拒绝初始化。保留 Linux 启动器的显式配置及 Windows/旧版版本目录，并模拟原生加载调用。

以下命令仅在指定远端隔离容器执行；模拟平台路径测试不代替原生 Windows/macOS、arm64 运行时及真实登录验证。

```sh
pnpm --filter napcat-test run test --run qqBasicInfo.test.ts qqVersionPaths.test.ts loadQQWrapper.test.ts nativePacketClients.test.ts
pnpm run typecheck
pnpm run test:linux-maintenance
```

2026-11-29 在指定服务器的 Node 20.20.2 / pnpm 9.15.9 隔离容器验证：上述四个文件 98 项通过，Linux 维护测试 7 项通过，类型检查和改动文件 ESLint 通过。M01 原始 19 项探针全部通过；53644 x64、54395 x64/arm64 包经大小及 SHA-256 核对后用于静态路径与 AppID 扫描。全量测试 996 项通过，QQ 原生参数及 Windows 批处理各跳过 1 项，未启动 QQ 或验证真实登录。
