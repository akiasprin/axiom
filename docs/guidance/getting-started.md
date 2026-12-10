# 快速上手与核心会话指南

> 返回 [入门指南总目录](./README.md) · 底层架构与恢复机制参见 [Agent harness architecture](../agent-harness.md) 与 [Agent loop](../agent-loop.md)。

## 1. 安装与首次启动

### 环境要求

- **Node.js 26+**（直接通过 `--experimental-strip-types` 运行 TypeScript）
- 兼容 **OpenAI Responses API**（`/v1/responses`）的网关地址与 API Key

### 安装依赖与配置环境变量

```sh
npm ci

export AXIOM_API_KEY="your-api-key"                 # 或使用 OPENAI_API_KEY
export AXIOM_BASE_URL="https://api.openai.com/v1"   # 可选，默认 OpenAI
export AXIOM_MODEL="gpt-5.4"                        # 替换为你网关的模型 ID
```

### 启动方式

```sh
# 1. 在当前目录启动交互式 TUI
npm run axiom

# 2. 单次非交互执行（适合脚本或快速问答）
npm run axiom -- -p "总结 packages/harness 的模块职责"

# 3. 连接指定目录（可重复多次）
npm run axiom -- --connect /path/to/repo-a --connect /path/to/repo-b

# 4. 只读模式安全审查代码
npm run axiom -- --permission read-only
```

---

## 2. 目录范围与三级权限

Axiom 默认只允许访问你显式授权的目录（默认是启动时的当前目录）和当前会话的临时工作区。

### 动态连接更多目录

- 查看已连接目录：`/connect`
- 会话中途追加目录：`/connect /path/to/another-dir`
- 如果 Agent 主动调用 `connect_directory`，终端/WebUI 会弹出审批框，由你按 `y` 确认或 `n` 拒绝。动态连接仅在当前进程生效，`/new` 会重置为初始目录。

### 三级权限模型

| 权限级别 | 能力范围 | 适用场景 |
| --- | --- | --- |
| `read-only` | 只读文件工具、只读沙箱命令，禁止写文件与修改 Git | 代码审查、排查问题、不可信仓库 |
| `read-write`（默认） | 可编辑已连接目录文件、在 OS 沙箱内跑命令、保护 `.git` 配置与 hooks；越权宿主命令需单次审批 | 日常开发 |
| `bypass-permissions` | 关闭命令沙箱与大部分审批（含所有子 Agent 任务）；**自动批准**有效目录连接、Docker Git 变更和定时任务提议 | **仅限完全受信任的环境或独立容器** |

会话中途随时可用 `/permission [read-only|read-write|bypass-permissions]` 切换权限；降低权限会自动停止正在运行的高权限任务。

---

## 3. 模型、推理强度与上下文管理

| 命令 / 参数 | 作用 |
| --- | --- |
| `/models [完整模型ID]` | 从网关选择或直接切换模型（自动重建兼容上下文） |
| `/effort [none\|low\|medium\|high\|xhigh\|max]` | 查看或调整推理强度 |
| `/fast [on\|off\|ultra\|status]` | 开关 Fast 模式或切换服务等级 |
| `/instructions [set <文本>\|clear]` | 查看、设置或清空本次会话的自定义指令 |
| `/status` | 查看当前模型、权限、上下文窗口占用、Token 统计与缓存命中 |
| `--model-transport <websocket\|http>` | 切换响应流传输协议（默认 `websocket`） |
| `--no-server-compaction` | 禁用服务端自动压缩，改用客户端摘要压缩 |

---

## 4. 会话保存、恢复、重试与回溯

每个会话都会以只追加 JSONL 日志保存在 `~/.axiom/sessions/`（可用 `--sessions-dir <目录>` 覆盖）。

- **恢复历史会话**：
  ```sh
  npm run axiom -- --resume              # 打开交互式历史会话选择器
  npm run axiom -- --resume <id或路径>    # 直接按 ID 或文件路径恢复
  ```
- **查看与命名**：`/sessions` 列出最近会话；`/rename <标题>` 重命名当前会话。
- **中断后继续**：网络错误或异常退出导致上一轮未完成时，用 `/retry` 恢复中断的回合。
- **时间回溯**：`/rewind` 打开历史消息选择器，或 `/rewind <序号|last>` 直接回退到某条用户消息之前（会还原上下文、清单、Sketch 图和统计，但不会回滚磁盘上已修改的文件）。
- **开新会话 / 退出**：`/new` 清空上下文开启全新会话；`/exit`（或 `/quit`、连按两次 `Ctrl+C`）保存并退出。

---

## 5. 输入队列与常用快捷键

Agent 正在运行期间，你仍可以继续输入并回车——新消息会自动排队，在当前回合结束后按顺序发送。

| 快捷键 | 作用 |
| --- | --- |
| `/` | 打开命令菜单（`↑`/`↓` 选择，`Tab` 补全，`Enter` 执行） |
| `↑` / `↓` | 在输入框边缘翻阅历史消息；空输入框按 `↑` 可恢复被撤回的草稿 |
| `Ctrl+R` | 反向搜索历史输入 |
| `Ctrl+V` | 从剪贴板粘贴图片为 `[Image N]`（macOS 也支持直接粘贴单张图片路径） |
| `⌘X` 再按 `⌘S` | 立即插队发送当前排队中的消息（需终端支持转发 `Cmd` 键） |
| `Esc` | 依次关闭最内层的弹窗/面板/菜单；无弹窗时中断当前运行和任务图 |
| `Ctrl+C` | 清空当前草稿；连按两次保存并退出（审批弹窗中按 `Ctrl+C` 会拒绝并停止运行） |
| `F2` / `F3` / `F4` / `F5` | 依次打开：工具历史 / 任务图（DAG） / Sketch 决策图 / Worktree 改动对比 |

---

## 6. 命令沙箱、审批与网络访问

- **OS 级沙箱**：`read-write` 下，macOS 使用 Seatbelt，Linux 使用 Bubblewrap，默认阻断命令外网并保护 `.git` 配置与 hooks。
- **宿主单次审批**：当命令明确需要访问宿主环境（`require_escalated`）时，界面会展示完整命令、工作目录与原因：按 `y` 仅放行这一次，按 `n`/`Enter`/`Esc` 拒绝，按 `↑`/`↓` 滚动查看长命令（不丢输入草稿）。
- **网页抓取 (`web_fetch`)**：默认不限制目标域名；如需严格白名单模式，启动时设置 `AXIOM_NETWORK_ALLOWLISTS=1`，并用 `--allow-origin <url>`（可重复）或在消息里直接写出目标 URL 授权。
- **服务端网页搜索**：默认开启，可用 `--web-search off` 关闭。
