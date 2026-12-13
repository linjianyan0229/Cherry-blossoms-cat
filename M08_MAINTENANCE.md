# M08 网络传输与协议适配器维护检测

检测日期：2026-12-13（Asia/Shanghai）。基线：`origin/main`，`a5943581ec09af677e047261bbc4b93c23bad92b`，项目版本 **0.0.5**。范围按项目维护清单 M08：OneBot HTTP、SSE、HTTP 回调、正反 WebSocket、网络配置重载、协议管理器及默认关闭的 NapCat 私有协议。

本次仅检测，未修复产品代码、合并主分支、发行或更新审阅部署。两名子代理分别审查 HTTP 系列和 WS／私有协议，主代理检查配置与协议生命周期并统一运行、复核远端探针。

## 结果

**新增 64 项探针：29 通过、35 失败、0 跳过。** 35 项失败中，34 项归入下列 **19 组已确认行为问题或实现缺口**；另外 1 项是尚待明确策略的跨源重定向。失败数量不是独立缺陷数量。

| 检查 | 通过 | 失败 | 跳过 | 说明 |
| --- | ---: | ---: | ---: | --- |
| 配置与管理器探针 | 4 | 14 | 0 | 实际 schema／重载编排，传输和原生服务使用替身 |
| HTTP／SSE／回调探针 | 6 | 10 | 0 | 真实容器内回环 HTTP、SSE、HTTP Upgrade WS；含 1 项策略待定 |
| 正反 WS／私有协议探针 | 19 | 11 | 0 | OneBot 使用真实回环 WS；私有协议仅已有基类 |
| 原有全量测试（排除新增探针） | 1309 | 0 | 4 | 本次重新执行，不引用历史通过数 |

工作区 `pnpm run typecheck`、最终新增 TS 探针的类型检查及三个探针文件 ESLint 均通过。原有 4 项跳过分别是原生群相册参数转换、Windows 批处理、Linux QQ 原生服务签名、需要额外 zip 工具的发行归档用例。

机器可读结果、逐项标题和探针 SHA-256：[results.json](compatibility/evidence/m08-20261213/results.json)。失败断言保留原预期，没有改为 `test.fails` 或跳过；本检测分支的全量测试因这些已知失败不会是绿色。

## 已确认问题

下表优先级表示修复顺序。源码行号对应上述基线；同组多个探针可能验证同一问题的不同入口。

| 编号 | 优先级 | 触发条件、实际结果与影响 | 证据／源码 |
| --- | --- | --- | --- |
| M08-01 | P1 | 未鉴权 HTTP／SSE POST 先累积并解析正文，之后才检查 Token。错误 JSON 得到 400；正文未结束时不返回 403。原始正文没有大小上限，URL 编码正文上限为 5000 MB，未授权连接可占用解析和内存资源。探针只发送最多 256 KiB，不做内存耗尽测试。 | H02、H03；[http-server.ts](packages/napcat-onebot/network/http-server.ts) 80–110 |
| M08-02 | P1 | HTTP 端口已被占用时没有产品级 `error` 监听，`open()` 在异步监听结果前置 `isEnable=true`。实际得到 `EADDRINUSE`，适配器仍显示启用；同步 try/catch 无法修正状态。 | H13；[http-server.ts](packages/napcat-onebot/network/http-server.ts) 46–58、74、114 |
| M08-03 | P1 | 关闭 SSE 不结束已有长连接或清空订阅引用；关闭前已接收、关闭后才完成的请求仍能进入动作处理。普通 HTTP 在相同条件下会拦截，SSE 覆写漏掉启用状态检查。 | H04-SSE、H06；[http-server-sse.ts](packages/napcat-onebot/network/http-server-sse.ts) 12–30；父类 close 在 [http-server.ts](packages/napcat-onebot/network/http-server.ts) 61–69 |
| M08-04 | P1 | HTTP 回调关闭时不取消在途请求；对端不回复时关闭不能释放 socket／Promise，迟到的有效回复仍执行快速操作。请求工具未设置截止时间，持续上报可积累在途任务。 | H08、H09；[http-client.ts](packages/napcat-onebot/network/http-client.ts) 28–40；[request.ts](packages/napcat-common/src/request.ts) 73–137 |
| M08-05 | P1 | 回调收到响应头后，正文中途断开：真实响应触发 aborted，但 Promise 没有 resolve/reject。工具只监听请求错误和响应 end，漏掉响应 error／aborted。 | H10；[request.ts](packages/napcat-common/src/request.ts) 89–126 |
| M08-06 | P2 | `enableCors=false` 仍返回 `Access-Control-Allow-Origin: *`，关闭跨域设置无效。Token 检查仍在，本项不代表可绕过 Token。 | H12；[http-server.ts](packages/napcat-onebot/network/http-server.ts) 80 |
| M08-07 | P1 | 正向 WS 使用请求 Host 拼 URL，`Host: [` 触发 `TypeError: Invalid URL`，连接回调的异步拒绝未在传输层处理；该路径尚未走到 Token 拒绝与关闭。HTTP Upgrade WS 有同样拼接实现，后者异常路径仅静态核对。 | WS-F02；[websocket-server.ts](packages/napcat-onebot/network/websocket-server.ts) 38–47、151–159；[http-server.ts](packages/napcat-onebot/network/http-server.ts) 131–138、208–215 |
| M08-08 | P1 | 反向 WS 改 URL 立即关闭再打开时，旧 socket 的 close 回调清空新 `connection` 并安排重连。新目标已完成握手，但适配器引用变 null，导致状态错误和多余连接。实际 `reload()` 与直接 close/open 两入口均复现。 | WS-R01、WS-R01-reload；[websocket-client.ts](packages/napcat-onebot/network/websocket-client.ts) 45–58、107–123、181–186；WebUI 调用入口 [onebot/index.ts](packages/napcat-onebot/index.ts) 272–275 |
| M08-09 | P1 | 反向 WS 动作响应使用可变 `this.connection`：旧请求完成前重连，结果带旧 echo 发给新连接；明确关闭后完成则产生传输层未处理的 Promise 拒绝。应绑定发起请求的 socket／连接代次。 | WS-R02、WS-R03；[websocket-client.ts](packages/napcat-onebot/network/websocket-client.ts) 61–68、104–105、159–164 |
| M08-10 | P1 | 反向 WS 只更新 Token、URL 不变时，配置值变化但不重新握手，仍使用旧授权连接。实际监听端仅收到旧 `Authorization`。证书策略单独修改也未参与重连判定，后者为静态证据。 | WS-R05；[websocket-client.ts](packages/napcat-onebot/network/websocket-client.ts) 167–204 |
| M08-11 | P2 | 对同一个正向 WS 实例直接 `reload(false)` 再 `reload(true)`，`isEnable=true` 但 listener 已关闭；`open()` 只改标志，不重建 server。触发入口为直接调用或保留同实例的 `OB11NetworkManager.readloadAdapter`；正常 WebUI 禁用会删除实例、启用会新建，不据此声称普通开关必失败。 | WS-F01；[websocket-server.ts](packages/napcat-onebot/network/websocket-server.ts) 107–120、205–218；[network/index.ts](packages/napcat-onebot/network/index.ts) 91–96 |
| M08-12 | P2 | 反向 WS 断开等待重连期间再次调用同实例 `open()`，旧心跳 timer 未清，新建第二个 timer 并覆盖引用，后续 close 只能清最后一个。正常自动 `tryConnect()` 重连路径没有新增 timer；风险在显式重复 open。 | WS-R04；[websocket-client.ts](packages/napcat-onebot/network/websocket-client.ts) 26–35、107–123 |
| M08-13 | P1 | 服务端配置接受同类／跨类型同名项，网络管理器按 name 直接 Map.set 覆盖旧实例，不关闭被替换资源。前端创建表单有重名检查，但配置文件、导入／后端配置入口未有同等保障。 | C02、C03 两种 parser 共 4 项、R02；[config/config.ts](packages/napcat-onebot/config/config.ts) 82–89、132–143；[network/index.ts](packages/napcat-onebot/network/index.ts) 52–54；[WebUI config](packages/napcat-webui-backend/src/onebot/config.ts) |
| M08-14 | P1 | 一次保存把同名配置从 WS server 移至 HTTP server，先用 HTTP 配置 reload 旧 WS，后处理旧 WS 列表时又删除该实例，最终没有目标适配器。反方向 HTTP→WS 控制用例通过，说明结果依赖处理顺序。该场景针对批量配置修改／导入，非单独编辑表单的类型切换。 | R04，控制 R03；[onebot/index.ts](packages/napcat-onebot/index.ts) 247–251、260–281 |
| M08-15 | P2 | 核心与 WebUI schema 都接受监听端口 -1、65536、3000.5，应在保存／打开 socket 前拒绝；当前使用无范围的 Type.Number。 | C04 两种 parser 共 6 项；[核心配置](packages/napcat-onebot/config/config.ts) 7、20、45；[WebUI 配置](packages/napcat-webui-backend/src/onebot/config.ts) |
| M08-16 | P2 | 核心支持反向 WS `verifyCertificate=false`，WebUI schema 未声明该字段，经读取／保存后丢弃；重新经核心加载变为 true，可能中断原有自签名测试连接。本项是配置丢失，不是降低证书验证。 | C05；[核心配置](packages/napcat-onebot/config/config.ts) 64；[WebUI 配置](packages/napcat-webui-backend/src/onebot/config.ts) 54–64 |
| M08-17 | P2 | 协议管理器 OneBot reload 的 close 只关闭网络，init 再注册消息、好友、群原生监听；两次初始化记录为 [2,2,2]。缺少 listener 清理／幂等保护，可导致重复处理。未发现当前产品页面调用该管理器 reload 的路径，仅对公开管理接口负责；未运行 QQ 原生重复事件测试。 | R06；[adapter/index.ts](packages/napcat-adapter/index.ts) 30–36、165–170；[onebot/index.ts](packages/napcat-onebot/index.ts) 222–224、432、461、550 |
| M08-18 | P1 | NapCat 私有协议配置允许 enable=true，初始化会报告完成，但没有注册具体 HTTP／WS 传输，没有动作注册，也没有连接 QQ 事件至传输的完整流程。它目前是实现骨架，不能视为可用协议或已验收的鉴权实现。 | P01 动作数为 0；[protocol/index.ts](packages/napcat-protocol/index.ts) 72–91；[action/index.ts](packages/napcat-protocol/action/index.ts) 44–50；network 仅 index／抽象 adapter |
| M08-19 | P2 | 私有协议基类对 void 成功结果直接放 undefined，序列化后丢必需 data 字段；捕获 `Object.create(null)` 之类无法转字符串的异常时 `String(e)` 再次抛错。当前无真实动作可触发，属于将来补齐协议前需处理的基础契约。 | P02、P05；[action/index.ts](packages/napcat-protocol/action/index.ts) 20–34；[types/index.ts](packages/napcat-protocol/types/index.ts) 49–55 |

Shell／Framework 已设置进程级 `uncaughtException`／`unhandledRejection` 日志处理器，因此 M08-02、07、09 不直接推断为进程必然退出；问题是传输层状态、资源及错误处理不完整。未证明任何 Token 绕过。

## 策略待定项

H11 在两个不同端口的本地 HTTP fixture 间验证：回调跟随跨源 302，保留原 POST 正文和 `x-signature`，随后执行目标返回的快速操作。[request.ts](packages/napcat-common/src/request.ts) 90–103 对 301／302／307／308 共用该处理。若期望事件仅发往所配置 origin，则需限制／显式允许跨源重定向；若产品有意支持跨域回调代理，应明确授权和凭证转发规则。本轮未将此项直接定为安全漏洞。35 个失败中有且仅有这 1 项采用了待确认的目标策略。

## 已通过范围与限制

正常 HTTP／SSE Token 的 Header／Query 校验、HTTP Upgrade WS 拒绝错 Token 与 echo、SSE 事件投递和客户端主动断开清理、回调精确正文 HMAC 与正常快速操作均通过。正反 WS 的动作正常返回、异常封装、畸形请求拒绝、不同类型 echo、流式响应通过；正向 /api 与事件连接隔离、在线状态心跳、反向远端关闭重连及鉴权失败后重试也通过。

HTTP／WS 使用真实 sockets，所有端点为容器内 `127.0.0.1` 动态端口；core／动作执行使用合成 fixture。配置编排使用传输替身；R06 使用记录调用的原生服务替身。私有协议只验证现有 BaseAction 和事件基类元数据，不将其视为网络／真实消息验收。

未测：真实 QQ 账号、原生会话、浏览器界面、真实代理／TLS 与自签名握手矩阵、Windows／macOS、长时间运行与压力／网络黑洞测试。私有协议真实动作、事件、echo、鉴权、心跳、重连由缺失的具体实现阻塞。无需本轮扫码。

## 复现

遵守 [TESTING.md](TESTING.md)，仅在指定远端新专用容器内执行。此次 Node 20.20.2、pnpm 9.15.9、提交的 frozen lockfile，UID/GID 1000:1000、drop ALL、no-new-privileges、只读容器根目录、独立 bridge、无发布端口、无真实账号数据／Docker socket／SSH agent。只有任务输入和结果目录绑定挂载，源码与依赖放入 disposable tmpfs。

```sh
pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store
pnpm --filter napcat-test exec vitest run --exclude '**/m08*Audit.test.*' --maxWorkers=2
pnpm run typecheck
pnpm --filter napcat-test exec vitest run m08ConfigAudit.test.mjs m08HttpAudit.test.ts m08WsProtocolAudit.test.ts --maxWorkers=2 --reporter=verbose --reporter=json --outputFile=/results/m08-final.json
pnpm --filter napcat-test run typecheck
pnpm exec eslint packages/napcat-test/m08ConfigAudit.test.mjs packages/napcat-test/m08HttpAudit.test.ts packages/napcat-test/m08WsProtocolAudit.test.ts
```

专项命令当前预期退出码为 1；不要将失败退出码解释为 harness 未运行。JSON 逐项断言记录区分成功控制、已确认行为差异和策略待定项。测试对悬挂请求和遗留 socket/timer 进行独立兜底清理，该清理不计为产品已能正确关闭。

建议先修 M08-01～05、07～10 的资源／连接隔离问题，再统一配置校验与重载；私有协议需明确补全实现或拒绝启用尚不可用的配置。修复后保留这些原始失败断言作为回归验收，再补 TLS、代理和长时运行验证。
