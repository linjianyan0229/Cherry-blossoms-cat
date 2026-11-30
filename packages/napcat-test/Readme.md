# NapCat-Test

## 测试方向

常规自动化测试不涉及账号登录。单独的真实会话验证仅使用维护者授权的测试账号，并遵守根目录 `TESTING.md` 的远端隔离要求。

## M03 发包状态与监听器回归

`NTQQPacketApi.available` 表示本次客户端初始化和业务健康检查均成功；仅依赖底层客户端的检查使用 `sendAvailable`。重新初始化会立即撤销上一会话；旧的异步结果不能恢复能力或覆盖新诊断。原生初始化入口必须可调用，且只有布尔值 `true` 表示成功。

监听器按照事件开始时的订阅顺序及优先级分发；新增订阅从下一次事件生效，取消立即生效。`once` 在执行用户回调前注销。回归见 `packetLifecycle.test.ts` 与 `nativePacketClients.test.ts`，两者均不需要登录账号。

## M02 原生接口与回调契约回归

`nativeContracts.test.ts` 覆盖 wrapper 路径、服务返回早于/晚于回调、服务拒绝、thenable、多回调超时、任务与定时器清理、checker 异常隔离及可选 Session 代理不重复执行。`callNormalEventV2` 只有在服务成功且校验通过、收到指定次数的匹配回调后才返回；超时拒绝，不返回部分成功。

`nativeServiceSignatures.test.ts` 检查群相册删除的六参数调用、小程序启动的三个参数，以及可选的真实原生参数个数与字段读取。原生用例遍历未绑定服务，故意传入 32 个参数读取 argc 校验；只对原生明确报告参数个数的方法作断言，不把导出缺失直接判作错误。群相册第六参数的对象读取 `albumId`、`lloc`、`batchid`，小程序第三参数读取字符串数组元素。未绑定服务不会删除媒体或启动小程序。

```sh
# 仅在指定远端隔离容器执行
pnpm --filter napcat-test run test --run nativeContracts.test.ts nativeServiceSignatures.test.ts
export NAPCAT_TEST_QQ_WRAPPER=/opt/QQ/resources/app/wrapper.node
export NAPCAT_TEST_QQ_EXECUTABLE=/opt/QQ/qq
pnpm --filter napcat-test run test --run nativeServiceSignatures.test.ts groupAlbumCommentNative.test.ts
```

2026-11-29 修补验证：原始 M02 探针由 12/20 变为 20/20 通过；新增常规回归 37 项通过。53644、54395 Linux x64 各核对 1,218 个原生参数数量，37 处偏差全部消除；每版两个专项文件共 6 项通过。全量测试 1,032 项通过、4 项条件跳过，其中两项原生测试随后在两版 QQ 补测通过，实际 ZIP 用例补测 27/27 通过，Windows 批处理仍未运行。全项目类型检查、改动 TypeScript 文件 ESLint、Linux 维护测试 7/7、WebUI/Shell 构建通过。Linux 启动器测试需要可执行的临时目录；本轮将 `TMPDIR` 指向隔离 scratch，保留 `/tmp` 的限制。

2026-11-30 使用维护者扫码的测试账号，在 Linux x64 QQ 3.2.34-53644 的隔离实例完成 8/8 项只读验证。WebUI 核心在线，WebUI 与 OneBot 均返回预期账号；本人资料、好友列表、强制刷新群列表、群资料及群成员均可读取。两次并发强制刷新群列表都从原生回调返回，群号集合一致。此轮没有调用媒体删除或小程序启动，也未在 54395 上验证登录会话。

参数个数一致不代表全部字段、返回值和业务能力已验证；35 处无当前业务调用的声明使用 `unknown` 标注未验证字段，不能视为完整类型支持。保留 `getBuddyListV2` 的旧 Build 重载及会话旧版后备分支。证据见 [`2026-11-29-m02-native-contracts.json`](../../compatibility/evidence/2026-11-29-m02-native-contracts.json)。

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
