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

## 可选环境用例

所有安装和执行操作均须遵守仓库根目录的 `TESTING.md`，在指定远端服务器的专用隔离容器中进行。

### 实际 ZIP 归档

`projectUpdate.test.ts` 使用 `PATH` 中的 `zip` 命令生成发行 runner 的实际 `zip -q -r archive .` 布局。准备 Info-ZIP 后执行以下命令，确认该用例通过。

```sh
pnpm --filter napcat-test test --run projectUpdate.test.ts
```

### QQ 原生参数转换

`groupAlbumCommentNative.test.ts` 的原生用例需要公开 QQ 安装包中的 `wrapper.node`。使用 QQ 定制运行时的 Linux 版本还需提供同一安装目录中的 QQ 可执行文件，并在容器中准备 `xvfb-run` 及 QQ 的系统依赖。

```sh
export NAPCAT_TEST_QQ_WRAPPER=/opt/QQ/resources/app/wrapper.node
export NAPCAT_TEST_QQ_EXECUTABLE=/opt/QQ/qq
pnpm --filter napcat-test test --run groupAlbumCommentNative.test.ts
```

探针在临时目录中复制 QQ 可执行文件和应用入口，通过只读资源启动 QQ 自带的 Electron/Node。独立的 HOME、XDG 目录用于此次运行，探针结束后删除临时目录。容器应使用测试资源并断开外部网络。

断言覆盖缺失 `like` 字段时的原生转换错误，以及完整六参数转换后到达未绑定服务检查。测试限定于未绑定的 `NodeIKernelAlbumService` 参数转换，成功标记仅在两条原生断言均通过后输出。

对于能够直接加载目标模块的 Node 运行时，可仅设置 `NAPCAT_TEST_QQ_WRAPPER`。QQ 定制模块可能依赖普通 Node 未导出的符号，此时应设置上述 QQ 可执行文件路径。

### Windows 批处理启动器

`loaderPaths.test.ts` 的批处理用例由 Windows 版 Node 执行时启用，使用 `cmd.exe` 调用实际 `napcat.bat`，验证含中文、空格、`#`、`%` 的目录、参数传递和退出码。

```sh
pnpm --filter napcat-test test --run loaderPaths.test.ts
```

在指定 Linux 测试服务器使用 Wine 时，需运行官方 Windows Node，并明确记录 Wine 版本、Node 版本和测试结果。该结果属于 Wine 兼容环境验证，原生 Windows 验证仍需指定服务器具备相应的隔离运行环境。

已知 Wine 11.0 的 `cmd` 会重新展开 `%~dp0` 插入的路径，删除其中未配对的 `%`，使此用例中的目录定位失败。2026-11-26 使用官方 Windows x64 Node 20.20.2 实测该文件为 4 项通过、此项失败。包含 `%` 的原始用例仍需在原生 Windows 隔离环境补验。
