# Axiom 入门使用指南总目录

本目录面向日常使用者，按功能分类整理了 Axiom 的上手流程、常用命令与注意事项。如需查看底层架构与协议契约，请前往 [架构与设计文档索引](../README.md)。

## 推荐阅读顺序

1. 第一次使用：先看 [快速上手与核心会话](./getting-started.md)（安装配置、权限边界、会话恢复与快捷键）。
2. 需要边想边规划或并行改代码：看 [Sketch 规划模式](./sketch-mode-guide.md)、[执行清单与并行任务图](./plans-and-task-graphs.md) 与 [Git Worktree 隔离开发](./worktree-guide.md)。
3. 想要远程、容器或手机/浏览器访问：看 [多环境运行指南](./environments-guide.md) 与 [Axiom Bridge 与 WebUI](./bridge-webui-guide.md)。

## 按功能分类

### 1. 基础入门与日常会话

| 指南 | 适用场景 | 对应设计文档 |
| --- | --- | --- |
| [快速上手与核心会话](./getting-started.md) | 安装启动、目录授权、三级权限、模型与推理设置、恢复/回溯/重试、TUI 快捷键与命令沙箱 | [agent-harness.md](../agent-harness.md) · [agent-loop.md](../agent-loop.md) |

### 2. 规划、并行编排与 Git 隔离

| 指南 | 适用场景 | 对应设计文档 |
| --- | --- | --- |
| [Sketch 规划模式](./sketch-mode-guide.md) | 把模糊想法整理为带优先级与证据链的结构化决策图和方案文档（`/sketch`、`F4`） | [sketch-mode.md](../sketch-mode.md) |
| [执行清单与并行任务图](./plans-and-task-graphs.md) | 多步骤任务清单（`/tasks`）与并行子 Agent DAG 编排、并发槽位与监控（`F2`/`F3`、`/graphs`） | [task-progress-plan.md](../task-progress-plan.md) |
| [Git Worktree 隔离开发](./worktree-guide.md) | 无分支污染的 detached worktree、确定性同步、原子合入 `main` 与 35 秒订阅审批（`/worktree`、`F5`） | [flow.md](../flow.md) |

### 3. 自动化与跨会话协同

| 指南 | 适用场景 | 对应设计文档 |
| --- | --- | --- |
| [跨会话广播与定时任务](./broadcast-and-schedules.md) | 同工作区多会话状态共享与持久化收件箱（`--broadcast`、`/inbox`），以及会话级定时提醒（`/schedule`） | [shared-status-broadcast-design.md](../shared-status-broadcast-design.md) · [scheduled-tasks.md](../scheduled-tasks.md) |

### 4. 运行环境与多端访问

| 指南 | 适用场景 | 对应设计文档 |
| --- | --- | --- |
| [多环境运行指南](./environments-guide.md) | 本地 OS 沙箱、Docker 容器实时挂载与端口转发（`--docker`、`/forward`）、SSH 远程开发机（`--ssh`） | [agent-harness.md](../agent-harness.md) · [docker-port-forwarding-design.md](../docker-port-forwarding-design.md) |
| [Axiom Bridge 与 WebUI](./bridge-webui-guide.md) | 本地/局域网网关、设备配对、手机与桌面端浏览器同步对话、审批仲裁与 Inspector（`axiom:bridge`、`--bridge`） | [mobile-sync-chat-design.md](../mobile-sync-chat-design.md) · [reliable-file-links.md](../reliable-file-links.md) |

### 5. 扩展、Skills 与多模态工具

| 指南 | 适用场景 | 对应设计文档 |
| --- | --- | --- |
| [扩展、Skills、图片与浏览器自动化](./extensions-skills-media.md) | `/extension` 开关、Semble 语义搜索、图片输入与生图、内置 `/skills` 工作流、Camoucat 浏览器自动化 | [extensions.md](../extensions.md) · [skills-design.md](../skills-design.md) · [media-capabilities.md](../media-capabilities.md) · [browser-camoucat.md](../browser-camoucat.md) |
