# Axiom

[English](./README.md) | 简体中文

Axiom 是一个基于 OpenAI Responses API（`/v1/responses`）构建的沙箱化 AI 编程 Agent、运行框架（Harness）、终端界面（TUI）与局域网 WebUI 网关。项目采用 TypeScript Monorepo 架构，集成了原子级文件编辑、操作系统级命令沙箱、并发子任务图（DAG）、隔离 Git Worktree 工作流，以及本地、Docker 和远程 SSH Devbox 多环境运行能力。

## 核心特性

- **单一 Responses 主循环与上下文管理**：默认使用 WebSocket（兼容 HTTP SSE）流式传输，支持自动重试、多模态图片输入（`Ctrl+V` / `--image`）、服务端与客户端上下文压缩、追加式 JSONL 会话持久化，以及 `--resume`、`/retry` 与 `/rewind`。
- **沙箱执行与 Git 保护**：通过 `--connect` 严格限定目录边界；文件编辑采用 `BLAKE2s` 版本校验与内核文件锁（`lockf`/`flock`）实现原子替换；原生支持 macOS Seatbelt 与 Linux Bubblewrap 命令沙箱；对 Git 配置与钩子实施只读保护，并通过宿主审批的 `request_git_change` 安全变更。
- **并发任务图（DAG）**：单次任务图支持编排最多 16 个子任务，按可配置的并发槽位（`--agent-slots`，1–32）调度，自动校验环依赖与写作用域冲突，提供独立验证门禁及实时终端视图（`F3` / `/graphs`）。
- **结构化工作流**：内置 **Worktree Flow**（`-w` / `/worktree`、`F5` 变更审阅、引导式 Closeout 交付）用于隔离式 Git Worktree 开发；内置 **Sketch 模式**（`/sketch`、`F4`）将想法逐步梳理为有据可依的可执行方案。
- **多环境运行（Native / Docker / SSH Devbox）**：支持本机直接运行、Docker 容器运行（支持会话内动态 `/connect` 挂载与会话级端口转发 `--docker`），以及远程 Linux 开发机运行（`--ssh <alias>`）。
- **Axiom Bridge 与 WebUI**：提供本机及局域网 HTTP/SSE 网关（`axiom:bridge`），支持配对码认证、桌面与移动端 WebUI，以及与终端 TUI 会话的实时双向同步（`--bridge`）。
- **可扩展工具体系**：内置扩展（`semble` 语义代码搜索、`camoucat` 浏览器自动化、图像生成）、内置技能（`/skills`）、会话定时任务（`/schedule`），以及工作区跨会话状态广播与收件箱（`--broadcast`）。

## 环境要求

- **Node.js 26+**（通过原生 `--experimental-strip-types` 直接运行 TypeScript）
- 兼容 **OpenAI Responses API** 的服务端点与密钥（`AXIOM_API_KEY` 或 `OPENAI_API_KEY`）
- **可选依赖**：
  - **Docker**：用于 `--docker` 模式
  - **Bubblewrap（`bwrap`）**：Linux 原生命令沙箱（需启用 user namespaces）
  - **Semble**（`uv tool install semble`）：原生环境语义代码检索（Docker 镜像已内置）

## 快速开始

安装依赖：

```sh
npm ci
```

配置模型网关与 API 密钥：

```sh
export AXIOM_API_KEY="your-api-key"
export AXIOM_BASE_URL="https://api.openai.com/v1"   # 可选，默认为 OpenAI
export AXIOM_MODEL="gpt-5.4"                        # 或对应网关的模型 ID
```

在当前目录启动交互式终端：

```sh
npm run axiom
```

常用启动方式：

```sh
# 非交互式单次执行
npm run axiom -- -p "总结 packages/harness 的核心架构"

# 以只读权限连接多个目录
npm run axiom -- --permission read-only --connect /path/to/repo-a --connect /path/to/repo-b

# 在可信环境中直接运行 Bash
npm run axiom -- --permission bypass-permissions

# 恢复历史会话（无参数打开选择器，也可直接传入会话 ID 或路径）
npm run axiom -- --resume

# 直接在受管 Git Worktree 中启动
npm run axiom -- -w
```

默认权限仍为 `read-write`。启用 `--permission bypass-permissions` 后，主会话和**所有子任务**都直接运行 Bash，跳过命令沙箱和逐条审批。命令具有本机或 SSH 登录用户的权限，仍受 Docker 和虚拟机的外层隔离约束。即使 `writeScope` 为空或标记了 `workspace_access=read_only`，命令也能写入 `--connect` 和任务 `writeScope` 之外的文件。文件工具和命令起始目录仍受目录范围限制。恢复会话时沿用保存的权限；可通过 `/permission`（TUI 或 WebUI）或恢复时的 `--permission` 修改，详见[切换权限](docs/agent-harness.md#changing-the-permission)。

**仅在可信环境中启用 bypass。** 在提供相应工具的会话中，通过校验的目录连接、Docker Git 配置和钩子修改、定时任务提案会自动获批。宿主机上的 Git 之后可能执行这些钩子。即使设置 `AXIOM_NETWORK_ALLOWLISTS=1`，`web_fetch` 和浏览器也能访问任意合法 HTTP(S) 来源并跟随跨域重定向。用户问答和工作流选择仍需人工输入。

## 运行模式

### Docker 模式

构建内置运行镜像（预装 Node.js 26、ripgrep、Semble、Camoucat 以及实时挂载辅助程序）：

```sh
npm run docker:build
npm run axiom -- --docker --connect /path/to/project
```

- 模型 API 密钥仅保留在宿主机，请求通过受认证的 Docker attach 通道转发。
- 会话期间可通过 `/connect "/path/to/another project"` 动态挂载新的宿主机目录。
- 使用 `--permission read-only` 或 `--no-docker-sudo` 可移除容器特权并禁用免密 `sudo`。
- 添加 `--allow-port-forward` 后可通过 `/forward` 暴露容器内 TCP/UDP 端口。

### 远程 Linux Devbox（SSH）

在远程 Linux 开发机上安装 Node.js 26 与对应版本的 Axiom 仓库（`npm ci`），确保 `axiom` 位于非交互式 SSH 的 `PATH` 中，然后从本地启动：

```sh
# 远程 Bubblewrap 沙箱模式
npm run axiom -- --ssh devbox --connect /home/me/project

# 远程 Docker 容器模式
npm run axiom -- --ssh devbox --docker --connect /home/me/project
```

本地 CLI 负责终端渲染并使用本地凭据发起模型请求，Agent 工具执行、项目文件与会话日志均保存在远程开发机上。

### Axiom Bridge 与 WebUI

启动本机或局域网网关，在浏览器或手机端访问与操作会话：

```sh
npm run axiom:bridge -- --allow-dir /path/to/project
```

将本机终端会话实时同步到运行中的 Bridge：

```sh
npm run axiom -- --bridge
```

如需从局域网其他设备访问，请通过 `--bind <内网 IPv4>` 和 `--port <端口>` 指定监听地址（默认 `127.0.0.1:7420`，禁止绑定 `0.0.0.0`）。

## 交互命令与快捷键

运行 `npm run axiom -- --help` 可查看完整参数说明。终端常用命令与快捷键如下：

| 命令 / 快捷键 | 说明 |
| --- | --- |
| `/connect [dir]` | 查看已连接目录或动态授权新目录 |
| `/worktree`、`F5` | 打开 Worktree 选择器、查看状态、审阅差异（`F5`）或执行 Closeout（`/worktree exit`） |
| `/sketch`、`F4` | 进入/退出 Sketch 模式，或浏览决策图谱（`F4`） |
| `/tasks`、`/graphs`、`F3` | 查看执行清单、任务图 DAG 与子任务对话记录（`F3`） |
| `F2` | 打开工具调用历史并查看单次调用详情 |
| `/models`、`/effort`、`/fast` | 切换模型、推理强度（`none`–`max`，默认 `xhigh`）或服务档位 |
| `/permission [mode]` | 查看或切换会话权限（`read-only`、`read-write`、`bypass-permissions`） |
| `/extension`、`/skills` | 开关扩展（`semble`、`browser`、`image-generation`）或调用内置技能 |
| `/schedule` | 在当前会话中创建、查看、暂停、恢复或移除定时提示任务 |
| `/broadcast`、`/inbox` | 向工作区内的其他会话共享实时状态或发送持久化通知 |
| `/sessions`、`/rewind`、`/retry` | 浏览历史会话、回退到指定用户轮次之前，或重试中断的轮次 |
| `/status`、`/new`、`/exit` | 查看会话用量与延迟、新建会话，或保存并退出 |
| `Ctrl+V` / `Ctrl+R` / `Ctrl+C` | 粘贴剪贴板图片 / 反向搜索输入历史 / 清空草稿（连续按两次保存退出） |

## 常用配置

| 环境变量 | CLI 参数 | 说明 |
| --- | --- | --- |
| `AXIOM_API_KEY` / `OPENAI_API_KEY` | `--api-key` | Responses API 密钥 |
| `AXIOM_BASE_URL` | `--base-url` | Responses API 基础地址（默认 `https://api.openai.com/v1`） |
| `AXIOM_MODEL` | `--model` | 当前使用的模型 ID |
| `AXIOM_MAX_INPUT_TOKENS` | `--max-input-tokens` | 覆盖模型输入 Token 上限 |
| `AXIOM_MAX_OUTPUT_TOKENS` | `--max-output-tokens` | 覆盖上下文规划使用的输出 Token 上限 |
| `AXIOM_WORKTREE_DIR` | `--worktree-dir` | 受管 Git Worktree 的默认存放目录 |
| `AXIOM_VIRTUALIZED=1` | `--virtualized` | 在受控虚拟机或容器内直接执行 Bash |
| `AXIOM_NETWORK_ALLOWLISTS=1` | `--allow-origin`、`--browser-origin` | 开启后要求为 `web_fetch` 与浏览器显式授权 URL 或 Origin |
| `AXIOM_TEMP_PARENT_DIR` | — | 会话临时目录与文件锁的父目录（默认 `/tmp`） |
| `AXIOM_DEBUG_LOG` | — | 记录流式请求耗时与重试信息的日志文件路径 |

## 项目架构

Axiom 采用 npm workspace 管理，核心代码位于 `packages/` 下：

| 包名 | 职责 |
| --- | --- |
| `@axiom/core` | 无状态 Responses 客户端（WebSocket 与 SSE）、请求重试、内容类型、JSON Schema 参数校验与 `ToolRegistry`。 |
| `@axiom/harness` | `Agent.run()` 主循环、上下文投影与压缩、JSONL 会话存储与恢复、DAG 任务调度、内置工具、Flow 引擎、扩展宿主、技能、定时任务与共享广播/收件箱。 |
| `@axiom/tui` | `axiom` 命令行入口、终端编辑器与状态渲染、审批交互面板、Docker 启动与附着传输、SSH 客户端与 Worker。 |
| `@axiom/bridge` | `axiom-bridge` HTTP/SSE 网关、设备配对认证、桌面与移动端 WebUI，以及指向本地/Docker 会话的 Unix Socket 路由。 |
| `@axiom/settings` | 按子系统集中管理的运行默认值、配额限制、校验规则与目录解析。 |

可选插件位于 `plugins/`（如 `plugins/browser-camoucat`），Docker 底层 C 辅助程序（`live_mount.c`、`read_only_exec.c`）位于 `docker/`。

## 开发与测试

```sh
# 完整验证套件（格式检查、类型检查、单元测试与工具冒烟测试）
npm test

# 分项检查
npm run format:check
npm run format
npm run typecheck
npm run test:core
npm run test:harness
npm run test:tui
npm run test:bridge
```

环境与联调测试：

```sh
npm run smoke:sandbox      # macOS Seatbelt 沙箱检查
npm run test:web-local     # 本地 HTTP 与 web_fetch 集成测试
npm run test:browser-local # 本地 Camoucat 浏览器集成测试
npm run test:docker-live   # Docker 实时挂载、Git 保护与端口转发联调测试
```

## 设计文档

更多架构细节与契约规范请参阅 [`docs/README.md`](./docs/README.md)：

- [Agent Harness 架构](./docs/agent-harness.md)
- [Agent 主循环](./docs/agent-loop.md)
- [运行时限制](./docs/runtime-limits.md)
- [会话计划与任务图](./docs/task-progress-plan.md)
- [Flow 与 Worktree Flow](./docs/flow.md)
- [Sketch 模式](./docs/sketch-mode.md)
- [Axiom Bridge 与 WebUI](./docs/mobile-sync-chat-design.md)
- [Harness 扩展](./docs/extensions.md) 与 [内置技能](./docs/skills-design.md)
- [Camoucat 浏览器技能](./docs/browser-camoucat.md) 与 [Docker 端口转发](./docs/docker-port-forwarding-design.md)
