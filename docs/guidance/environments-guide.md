# 多环境运行指南（本地沙箱 / Docker / SSH 开发机）

> 返回 [入门指南总目录](./README.md) · 底层实现参见 [Agent harness architecture](../agent-harness.md) 与 [Docker port forwarding](../docker-port-forwarding-design.md)。

Axiom 支持在三种环境中无缝切换，同一套会话模型与工具契约通用：

| 模式 | 启动参数 | 适合场景 | 特点 |
| --- | --- | --- | --- |
| **本地沙箱**（默认） | `npm run axiom` | 日常本机开发 | 零容器开销，macOS Seatbelt / Linux Bubblewrap 沙箱隔离 |
| **Docker 容器** | `npm run axiom -- --docker` | 需要完整 Linux 工具链、内置浏览器/Semble、强隔离执行 | API Key 留在宿主机，支持动态 `/connect` 挂载与端口转发 |
| **SSH 远程开发机** | `npm run axiom -- --ssh <alias>` | 代码与编译环境在远端 Linux 服务器 | 本地渲染 TUI + 本地发模型请求，文件与命令在远端执行 |

---

## 一、本地 OS 沙箱模式

- **macOS**：自动通过 `sandbox-exec`（Seatbelt）运行命令，只允许访问已连接目录和会话临时目录，默认断网，且只读保护 `.git` 配置与 hooks。
- **Linux（x64 / arm64）**：需安装 `bubblewrap` 并开启 user namespaces，同样提供目录隔离、网络命名空间阻断与 Git 保护。
- **外层已有 VM / 容器时**：可传 `--virtualized`（或设置 `AXIOM_VIRTUALIZED=1`），让 Bash 直接沿用外层容器/虚拟机的文件系统与网络边界（但仍会剥离 `AXIOM_API_KEY` / `OPENAI_API_KEY`）。

---

## 二、Docker 容器模式

### 1. 构建镜像并启动

内置镜像预装了 Node.js 26、ripgrep、Semble 语义搜索与 Camoucat 无头浏览器：

```sh
# 首次使用或升级后构建镜像
npm run docker:build

# 启动 Docker 会话并实时挂载项目目录
npm run axiom -- --docker --connect /path/to/project
```

### 2. 日常实用特性

- **API Key 不进容器**：模型请求通过受认证的宿主通道转发，容器内拿不到你的 API Key。
- **中途追加宿主机目录**：会话内运行 `/connect "/path/to/another project"` 即可实时挂载新目录。
- **安全加固选项**：
  - `--permission read-only`：以只读方式挂载工作区目录（后续需改回可写时，用 `--resume <id> --permission read-write` 重建挂载）。
  - `--no-docker-sudo`：关闭可写容器内的免密 `sudo`。
- **宿主机 Git 配置审批**：容器内对受保护的 `.git` 配置/hook 改动需由宿主机弹窗审批（`bypass-permissions` 下自动批准有效请求）。

### 3. Docker 端口转发（`/forward`）

想在宿主机（甚至局域网其他设备）访问容器里启动的 Web 服务或端口，启动时加上 `--allow-port-forward`：

```sh
# 仅转发到宿主机 127.0.0.1
npm run axiom -- --docker --allow-port-forward

# 如需允许指定局域网 IPv4 访问（必须指定精确宿主 IP，禁止 0.0.0.0）
npm run axiom -- --docker --allow-port-forward --port-forward-lan-address 192.168.1.20
```

会话内命令（Agent 也可主动调用 `forward_port` / `list_port_forwards` / `set_port_forward_lan` / `close_port_forward`）：

```text
/forward                         # 查看当前会话拥有的所有端口转发
/forward tcp 4173                # 转发容器 TCP 4173 到宿主机随机/指定端口
/forward tcp 4173 4173 lan       # 指定宿主机端口并开启已授权的 LAN 监听
/forward udp 7777 7777 lan       # 转发 UDP 端口
/forward lan <id> on|off         # 在不关闭本地监听的前提下开关 LAN 访问
/unforward <id>                  # 关闭指定端口转发
```

端口转发归当前会话所有：切换 `/new` 或退出会话时，宿主机监听会自动清理；Bridge 启动的 Docker 会话可把同样的 `--allow-port-forward` 参数传给 `npm run axiom:bridge --`。

---

## 三、SSH 远程 Linux 开发机模式

### 1. 远端一次性准备

1. 在目标 Linux 开发机安装 **Node.js 26** 与相同版本的 Axiom 代码并执行 `npm ci`；
2. 将 `axiom` 包装脚本放入非交互 SSH 的 `PATH` 中（例如调用 `exec node --disable-sigusr1 --experimental-strip-types /opt/axiom/packages/tui/src/cli.ts "$@"`）；
3. 本地配置好 OpenSSH 别名（如 `~/.ssh/config` 中的 `devbox`）与免密登录；
4. 若使用远端 Docker 模式，在远端开发机执行一次 `npm run docker:build`。

### 2. 启动与恢复

```sh
# 远端 Bubblewrap 沙箱模式
npm run axiom -- --ssh devbox --connect /home/me/project

# 远端 Docker 容器模式
npm run axiom -- --ssh devbox --docker --connect /home/me/project

# 断线后恢复远端会话（需保持原模式、目录与权限一致）
npm run axiom -- --ssh devbox --docker --connect /home/me/project --resume <SESSION_ID>
```

### 3. 使用边界提示

- 本地负责终端 UI 与模型 API 凭据；代码、命令执行与会话日志留在远端（`--connect` 须传远端绝对路径）。
- SSH 模式支持交互对话、`-p` 单次任务、管道输入和 `/connect`；暂不支持本地图片粘贴、Bridge、`/worktree`、`--broadcast`、`/schedule` 与 Docker 端口转发。
