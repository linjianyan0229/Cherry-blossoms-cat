# M06：OneBot 动作、参数与返回契约修复

日期：2026-12-05。基线：`31165b28bc1a845bba414aacafc7e45cd71cb259`（0.0.3）。本记录面向后续合并与发行，不改变当前发行版本。

## 修复内容

| 审计项 | 修复后的行为 |
| --- | --- |
| F01 默认参数 | 禁言默认 1800 秒、管理员默认启用；显式 0/false 保留原义。 |
| F02 原生失败 | 踢人、管理员、退群及解散传播原生非零结果；兼容旧原生接口的 void 返回。 |
| F03 异常封装 | 校验抛错和非 Error 异常均转为协议失败；三个 WS 入口拒绝非对象请求及非法 params。 |
| F04 后缀调用 | `_async` 后台执行；`_rate_limited` 共享 FIFO，等待前一动作结束并限制启动间隔；接受后返回 async/1/null。 |
| F05 内部调用 | 成功的 null、false、0、空字符串均能经 `ActionMap.call()` 返回。 |
| F06 echo/HTTP | 成功和失败均保留显式 echo，包括 null；未知 HTTP 动作返回 HTTP 404。 |
| F07 空结果 | 无返回值动作序列化为 `data: null`。 |
| F08 参数校验 | 查询与发送拒绝布尔 ID、小数消息 ID、负禁言时长；发送调用实际 schema 校验，保留数字及长字符串 ID。 |
| F09 缓存控制 | `get_group_info` 的 `no_cache: true` 跳过群列表缓存。 |
| F10 转发格式 | `get_forward_msg` 增加标准 `message` 节点及嵌套 `content`，保留旧 `messages`；发送兼容 message/messages、引用节点和 uin/name。 |
| F11 协议分类 | 加入标准、Go-CQHTTP、NapCat 分类模块及兼容说明，并用于 OpenAPI。 |
| F12 schema/示例 | 补齐缺失 schema，修正请求和返回示例；生成文档保留 null 与空数组。 |
| F13 注册唯一性 | 移除重复的 check_url_safely 注册，重复动作或后缀名称立即报错。 |

限速间隔由 `api.rateLimitInterval` 配置（正整数毫秒，默认 500），同步 WebUI 后端校验、前端类型、默认值和表单。配置读取与保存保留该值。新增发送校验仍允许不带接收结果的骰子/猜拳消息。

## 验证与复现

所有项目检查遵守 [TESTING.md](TESTING.md)，仅在指定远端的专用隔离容器执行。使用 Node 20.20.2、pnpm 9.15.9 和锁定依赖；容器 UID/GID 1000、drop ALL、no-new-privileges、独立 internal 网络、无发布端口，仅挂载源码和临时 scratch。

```sh
pnpm --filter napcat-test exec vitest run onebotContracts.test.mjs onebotCompatibility.test.ts onebotDispatch.test.ts
pnpm --filter napcat-test run test --run
pnpm run typecheck
pnpm run build:openapi
pnpm run build:webui
```

验证结果：原 73 项探针全部通过；专项 142/142 通过；全量 1163 项中 1159 通过、0 失败、4 跳过；工作区类型检查、修改文件 ESLint、OpenAPI 与 WebUI 构建通过。204 个唯一动作、408 个请求/返回 schema 及所有现有示例通过核对；协议分类为标准 37、Go-CQHTTP 36、扩展 131。

原 73 项探针保持原验收预期；新增回归覆盖异步先响应、队列顺序/间隔、失败后继续、共用队列、流式别名、原生 void/成功/失败、三种 WS 入口、转发节点和配置往返。4 项既有跳过分别依赖群相册原生转换、Windows Node 批处理、Linux QQ 原生签名、现有 zip 工具，不计为通过。

## 验证边界

- HTTP/WS 实际网络测试只使用容器回环；原生业务由 fixture 驱动真实动作实现，没有登录 QQ、发送真实消息或操作真实群。
- 原生方法返回 void 仅表示没有结构化结果，不能由此确认服务端执行成功；本轮没有改写原生声明或扩大该保证。
- 异步队列不跨进程重启持久化；异步失败写日志，不发送第二次响应。不同动作共用当前适配器的队列。
- Guild 兼容动作仍为现有占位实现；示例返回 null，不代表已实现频道业务。Windows 原生会话和 M07/M08 的完整行为不属于本次验收。

协议与配置细节见 [ONEBOT_API_COMPATIBILITY.md](ONEBOT_API_COMPATIBILITY.md)。
