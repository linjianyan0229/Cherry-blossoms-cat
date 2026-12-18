# [**Cherry-blossoms-cat**](https://github.com/linjianyan0229/Cherry-blossoms-cat)

**Cherry-blossoms-cat** 是一条面向个人使用的 NapCat 源码维护分支。项目以 NapCat `v4.18.42` 源码快照为基线，持续跟进 QQ/NTQQ 客户端版本变化，首个公开版本为 `0.0.1`。

本仓库的项目名称和发行包名称为 Cherry-blossoms-cat；底层核心源自 NapCat，保留原有版权、许可证和各组件的第三方许可声明。它不是对 NapCat 原项目来源或权利的替代声明。

## 公开发行包

GitHub Actions 会在推送 `v*` 版本标签时自动构建 Shell、Framework、Linux 启动包和 Linux amd64 Docker 安装包，并将它们作为 GitHub 正式发行版附件发布。本版为 [0.0.5](release-notes/v0.0.5.md)，更新日志列出了 OneBot 动作与事件修复、混合转发、踢人和精华通知修补、验证范围及升级方法。

发布附件：

- `Cherry-blossoms-cat-Shell-0.0.5.zip`：Shell 运行包
- `Cherry-blossoms-cat-Framework-0.0.5.zip`：Framework 运行包
- `SHA256SUMS.txt`：附件校验值
- `Cherry-blossoms-cat-Docker-linux-amd64-0.0.5.tar.gz`：Linux amd64 离线镜像
- `Cherry-blossoms-cat-Docker-deploy-0.0.5.zip`：Docker 部署安装包
- `Cherry-blossoms-cat-Docker-image-0.0.5.json`、`DOCKER-SHA256SUMS.txt`：镜像来源与校验文件

构建工作流仅负责打包，不在 GitHub Runner 上执行测试。所有类型检查和项目测试都必须在 [指定的隔离测试服务器](TESTING.md) 上执行。

### 部署后的版本检测与更新

版本检测和 WebUI 在线更新固定使用 [本仓库 Releases](https://github.com/linjianyan0229/Cherry-blossoms-cat/releases)。检测正式发行版本，按语义版本排序，只展示已公开发布且 Shell、Framework 和 `SHA256SUMS.txt` 附件齐全的发行；草稿、预发布版、单独 Git 标签和 Actions 审阅产物不作为在线更新版本。查询失败时显示错误，不回退到上游仓库。

文件部署在下载后先核对同一 Release 的 ZIP 大小和 SHA-256，再解压及替换程序文件，保留现有配置和用户插件。旧版未校验的待更新记录不会自动应用。Docker 部署同样检测本仓库版本，但通过宿主机部署目录中的 `update.sh` 替换镜像，详见 [Docker 更新说明](DOCKER.md)。构建版本由本次 `NAPCAT_VERSION` 或源码版本决定，不借用远端标签或旧版本缓存。

待更新记录绑定原安装目录和 Shell/Framework 类型，不能应用到另一个安装。如果核心文件被占用而留待启动时替换，替换发生时进程可能已经加载旧核心；此时启动日志会提示再次重启，随后核对 WebUI 的实际运行版本。

已运行的实例需要主动升级并重启，才会使用新版本。

## 主要功能

- Shell 和 Framework 两种运行方式。
- 基于 QQ/NTQQ 原生 `wrapper.node` 接入客户端会话，并通过 OneBot 11 暴露机器人 API 和事件。
- 提供 WebUI 用于登录、网络配置和插件管理。
- 支持按配置启用 OneBot HTTP、HTTP SSE、HTTP 回调、正向 WebSocket 和反向 WebSocket。
- 带有针对 QQ 客户端版本、Build、平台和架构的兼容性适配。

## 安装与使用

1. 在 [Releases](https://github.com/linjianyan0229/Cherry-blossoms-cat/releases) 下载与你的部署方式匹配的 Shell 或 Framework 包。
2. 依照随包目录结构部署，并按运行模式准备对应的 QQ/NTQQ 客户端及运行环境。
3. 启动后在 WebUI 中登录并按需配置 OneBot 连接与访问令牌。
4. 首次用于重要账号前，先在隔离环境验证登录、消息收发、重连和插件行为。

本仓库发布的是核心运行包，不包含 QQ 客户端。运行时需要匹配环境提供的 QQ 文件及原生模块。

### Windows 启动与退出

普通用户入口不等待按键，启动失败或程序结束后直接返回退出码。管理员入口只在已有管理员终端中运行；普通权限调用返回 740，不另开窗口。自动化调用方可以据此区分权限不足和程序自身的退出状态。

旧版 `KillQQ.bat` 无法确定哪个 QQ 实例属于当前启动器，现仅提示并返回非零状态。请在对应实例自己的窗口中关闭它，其他已登录实例不会被连带终止。

### Linux 启动入口

本维护分支新增 `launcher-linux.sh`，使用 Linux QQ 自身的定制 Electron 运行核心，并在专用工作目录准备完整 QQ 副本。它支持显式 QQ 数据目录、Xvfb、仅准备文件和恢复入口。使用方法见 [Linux 启动说明](packages/napcat-shell-loader/LINUX.md)，构建包中也包含 `LINUX.md`。系统 Node.js 20+ 负责文件准备和进程重启，QQ 核心仍由客户端自身的 Electron 运行。

`0.0.5` 的 Shell 包包含此启动器。运行验证仍须遵守 [TESTING.md](TESTING.md)。

## QQ/NTQQ 版本兼容

Cherry-blossoms-cat 发行版本 `0.0.5` 与 QQ/NTQQ 客户端的版本号是两套独立版本。客户端更新后，应依据完整 QQ 版本、Build、操作系统和架构检查版本参数、`wrapper.node` 接口与 native hook 适配，不能仅凭 TypeScript 构建成功认定客户端兼容。详细维护要点见 [MAINTAINING.md](MAINTAINING.md)。

Linux 维护清单记录在 [compatibility/linux-qq.json](compatibility/linux-qq.json)。`3.2.34-53644` x64 已完成隔离环境中的扫码登录，以及四账号消息、引用、转发、群管理和部分事件验收，范围见 [M07 验收记录](M07_E2E_ACCEPTANCE.md)；arm64 只核对了映射。`3.2.35-54395` x64 已补齐原生发包与 Napi hook 偏移，在独立隔离实例中完成扫码登录、双向协议回调以及最近联系人、群历史和按 ID 读取消息的验证，该 Build 尚未验证主动发送消息、长期事件推送或反检测效果。详细适配记录和验证边界见 [Linux QQ 版本维护](LINUX_QQ_MAINTENANCE.md)。

## 开发和提交

- 项目源码测试只能在 [指定隔离测试服务器](TESTING.md) 的独立容器内运行。
- GitHub Actions 只自动构建发布包，并校验 PR 提交标题格式，不运行项目测试。
- 提交标题严格使用中文格式：`1、功能：中文描述`、`2、修复：中文描述` 或 `3、文档维护：中文描述`。
- `main` 是稳定分支，日常变更走 PR；不得强推或绕过评审直接改写主分支。

细则见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 来源与许可证

核心源码基线为 NapCat `v4.18.42`，原始提交为 `9335843246e3b7a17944861f3ac8731a259732c2`。本分支保留根目录 [LICENSE](LICENSE) 和源码附带的组件许可证。请在修改、分发或改变用途前核对适用授权；第三方组件按其各自许可证处理。
