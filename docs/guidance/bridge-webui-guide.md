# Axiom Bridge 与 WebUI 入门指南

> 返回 [入门指南总目录](./README.md) · 完整协议与 HTTP/SSE 接口参见 [Axiom Bridge and WebUI](../mobile-sync-chat-design.md) 与 [Reliable file links](../reliable-file-links.md)。

Axiom Bridge 是轻量级本地/局域网网关，让你可以在**桌面浏览器或手机浏览器（含 PWA）**里查看历史会话、新建会话，或与正在运行的终端 TUI **实时双向同步**。

---

## 1. 一键热启动（推荐）或手动启动网关

### 方式 1：终端内输入 `/bridge` 热启动 + 扫码接管（最省心）

在**任意已运行的本地 TUI 会话**中（即使启动时没加 `--bridge`），直接输入：

```text
/bridge
```

Axiom 会自动完成以下动作：
1. 检查本机是否已有在线的 Bridge 网关（通过私有 `gateway.json` 发现并探测连通性）；若没有，自动在后台拉起一个绑定本机最优私有局域网 IPv4（无局域网时回退 `127.0.0.1`）的网关进程；
2. 将**当前正在进行的终端会话热接入** Bridge，并开启双端并发仲裁；
3. 直接在终端打印带 `?session=<id>` 的直达链接、6 位配对码以及**黑白高对比半块字符二维码**——手机在同一 Wi-Fi 下扫码输入配对码即可直接接管当前会话。

常用子命令：
- `/bridge`：热接入当前会话并展示局域网链接与二维码；
- `/bridge local`：强制绑定 `127.0.0.1`（仅本机访问）；
- `/bridge <lan-ipv4> [port]`：显式指定私有局域网 IPv4 与端口（禁止 `0.0.0.0` 和公网 IP）；
- `/bridge status`：重新展示当前网关状态、链接与二维码；
- `/bridge off`：仅把当前终端会话从 Bridge 断开（不影响网关和其他会话）。

### 方式 2：手动独立启动 Bridge 网关

```sh
# 仅本机访问（默认监听 127.0.0.1:7420）
npm run axiom:bridge -- --allow-dir ~/Projects/axiom

# 允许局域网其他设备（如手机）访问：必须绑定具体私有 IPv4，禁止 0.0.0.0
npm run axiom:bridge -- --bind 192.168.1.20 --port 7420 --allow-dir ~/Projects/axiom
```

常用参数说明：
- `--allow-dir <目录>`（可重复）：授权允许 WebUI 新建会话或浏览历史日志的工作区目录（默认是启动网关时的当前目录）。
- `--image-model <id>`：为 WebUI 新建的会话指定默认生图模型。
- `--allow-port-forward` / `--port-forward-lan-address <ipv4>`：允许网关拉起的 Docker 会话使用端口转发。

### 浏览器配对登录

1. 网关启动后会在终端打印 6 位配对码（例如 `123456`）；
2. 在浏览器打开对应地址（如 `http://127.0.0.1:7420`），输入配对码并填写设备名即可完成配对（签发 `HttpOnly` Cookie；连续输错 5 次锁定 2 分钟）；
3. 随时可在右侧 Inspector 的 **Devices** 面板查看已配对设备或一键吊销旧设备。

---

## 2. 两种使用方式

### 方式 A：把终端会话同步到 WebUI（双端联动）

在本地或 Docker 启动终端时加上 `--bridge`：

```sh
# 本地会话接入 Bridge
npm run axiom -- --bridge

# Docker 会话接入 Bridge
npm run axiom -- --docker --bridge
```

接入后，终端和浏览器看到的是**同一场实时会话**：
- 任意一端发消息、排队、撤回草稿、切换 `/permission` 或 `/sketch` 都会实时同步；
- 宿主审批、目录授权、单选提问以及 **Worktree 35 秒订阅审批卡片**支持双端并发仲裁——哪一端先点确认或拒绝即刻生效，另一端同步收起。

### 方式 B：直接从浏览器新建或唤醒会话

- 在 WebUI 左侧选择已授权的工作区与运行环境（`local` 或 `docker`），无需先开终端即可直接拉起会话；
- 历史会话离线时可直接浏览完整对话、Sketch 决策图和文件预览；只要发送新消息就会按需唤醒后台进程（默认空闲 30 分钟后自动休眠，可用 `--idle-ms` 调整）。

---

## 3. WebUI 常用功能与快捷键

| 快捷键 / 入口 | 功能 |
| --- | --- |
| `⌘.` | 打开/关闭右侧 **Inspector** 面板（查看上下文与用量、权限、Task DAG 任务图详情、Worktree 实时 Changes diff、设备列表） |
| `⌘K` | 打开命令面板，快速搜索并执行斜杠命令（输入 `qr` / `扫码` 可直接呼出手机接管二维码） |
| 顶栏 **二维码图标** / 侧边栏左下角 **LAN 地址** / **Devices & connection** | 在桌面端 WebUI 一键弹出高清 SVG 二维码与 6 位配对码，支持切换 **This session**（直达当前会话）或 **All sessions**，手机扫码即可无缝接管 |
| `⌘⇧F` | 搜索对话记录 |
| 输入框下方 **Sketch 图标** | 开关 Sketch 模式或浏览决策图（历史会话也可直接打开） |
| 输入框上方 **Worktree 条 / Main workbench 条** | Worktree 会话：查看状态、展开 Changes 面板、一键 **Send to main** / **Sync with main** / **Discard**；`main` 会话在有待合入交付时自动展示 **Main workbench** 条，支持一键 **Inbox** / **Accept into main** / **Undo** |
| 左侧边栏 **仓库级多会话工作台** | 同一 Git 仓库下的 `main` 会话与并行 `/worktree` 会话自动折叠在同一仓库分组内（`main` 置顶，worktree 缩进在下方），实时展示 `1 ready`、`↓N`、`conflict` 徽标，并在每个在线 worktree 行提供一键 **Diff** 按钮直达改动面板 |
| 回复里的本地文件/图片链接 | 点击直接安全预览 Markdown / 图片或下载，离线 Docker 会话也会由宿主机只读校验路径，无需启动容器 |
| 排队消息条 | Agent 运行中发出的消息支持在队列里**撤回**或**立即插队发送** |

---

## 4. 安全提示

- Bridge 强制只允许绑定回环地址（`127.0.0.1`）或私有局域网 IPv4（禁止 `0.0.0.0` 和公网地址）。
- WebUI 内可通过 `/permission` 切换会话权限（含 `bypass-permissions`），因此**只在可信局域网内开放 `--bind`**，不用时及时关闭网关或在 Devices 中撤销不信任设备。
