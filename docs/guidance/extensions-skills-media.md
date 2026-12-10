# 扩展、Skills、图片与浏览器自动化指南

> 返回 [入门指南总目录](./README.md) · 详细规范参见 [Harness extensions](../extensions.md)、[Agent Skills](../skills-design.md)、[Image support](../media-capabilities.md) 与 [Browser automation with Camoucat](../browser-camoucat.md)。

---

## 一、扩展管理（`/extension`）

扩展为会话按需挂载额外工具，开关会在两轮对话之间生效，并随会话保存（`--resume` / `/rewind` 自动恢复）。

```text
/extension                    # 查看所有扩展及当前开关状态
/extension on <id>            # 开启指定扩展
/extension off <id>           # 关闭指定扩展
```

启动时也可以用 `--extension <id>`（可重复）显式指定要启用的扩展。

### 内置扩展一览

| 扩展 ID | 默认状态 | 提供工具 | 用途 |
| --- | --- | --- | --- |
| `semble` | 本机装有 `semble` CLI 或在 Docker 内默认开启 | `semble_search`、`semble_find_related` | 跨已连接目录的语义代码检索与关联文件查找 |
| `image-generation` | 未禁用图片时默认开启 | `generate_image` | 通过网关 Images API 生成或基于参考图编辑图片 |
| `browser-camoucat` | Docker 中默认开启；原生 Linux 需 `--browser camoucat` | `browser_*` | 无头浏览器页面读取、交互、截图与 Playwright 自动化 |

- **安装本地 Semble**（Docker 镜像已内置，无需额外安装）：
  ```sh
  uv tool install semble
  ```

---

## 二、内置 Skills 工作流（`/skills`）

Skills 封装了特定任务的最佳流程与按需参考资料（`SKILL.md` 规范），复用当前会话已有工具和权限，只在被加载时按需注入上下文。

### 当前内置 4 个 Skills

| Skill ID | 适用任务 |
| --- | --- |
| `builtin/browser-camoucat` | 引导浏览器任务选用合适的 Camoucat 工具、预设与验证流程 |
| `builtin/codebase-format` | 按仓库规范格式化当前修改过的源代码文件 |
| `builtin/frontend-design` | 指导界面视觉设计、排版、布局、动效与设计评审 |
| `builtin/release-notes` | 解析 Git 提交区间并按模板起草结构化发布说明 |

### 使用方式

```text
/skills                           # 列出所有可用 Skills
/skills show <id>                 # 查看某个 Skill 的说明与附带资源
/skills use <id> <任务描述>        # 显式使用该 Skill 开始一次任务
```

单次命令行运行（支持唯一短名）：

```sh
npm run axiom -- --skill codebase-format -p '格式化我当前未提交的代码文件'
npm run axiom -- --skill release-notes -p '整理 v1.4.0 到 v1.5.0 的发布说明'
```

---

## 三、图片输入、识图与生图

### 1. 发送图片给模型

- **交互式终端**：
  - 按 `Ctrl+V` 直接粘贴剪贴板图片，输入框会出现 `[Image N]` 占位符（删除占位符即移除附件）；
  - **macOS**：直接粘贴或拖入单个图片绝对路径 / `file://` URL 也会自动附加为 `[Image N]`。
- **单次命令行**（按参数顺序交错拼接图文）：
  ```sh
  npm run axiom -- --text "帮我看看这张报错截图" --image ./error.png --text "重点看底部堆栈"
  ```
- **让 Agent 自己看本地图**：在已连接目录或会话临时目录内的图片，Agent 可直接调用 `view_image` 读取（支持 PNG / JPEG / WebP / 单帧 GIF）。
- **关闭全部视觉能力**：如果当前模型不支持图片，启动时加 `--no-images`（同时会隐藏 `view_image` 和 `generate_image`）。

### 2. 图片生成与编辑（`generate_image`）

- 默认生图模型为 `gpt-image-2`，启动时可用 `--image-model <id>` 覆盖（Bridge 模式传给 `npm run axiom:bridge -- --image-model <id>`）。
- 直接在对话里描述画面，或基于刚才上传的图/上一张生成图让 Agent 修改即可；生成过程支持流式预览（Kitty 协议终端直接内联显示，WebUI 实时刷新），最终 PNG 保存在 `<session>.images/`，支持 `--resume` 复查与下载。

---

## 四、浏览器自动化（Camoucat）

Axiom 通过 `browser-camoucat` 插件提供无头 Firefox（Camoucat）浏览器能力，每个会话（及每个并行子 Agent）独立拥有隔离的临时浏览器上下文，退出即清理。

### 1. 启用方式

- **Docker（macOS 推荐 & 最省心，已预装驱动与浏览器）**：
  ```sh
  npm run docker:build
  npm run axiom -- --docker --skill browser-camoucat -p '打开 https://example.com 并检查页面结构'
  ```
  Docker 模式默认开启浏览器；不需要时传 `--browser off`。
- **原生 Linux（x64 / arm64）**：
  参考 [Browser automation with Camoucat](../browser-camoucat.md#native-installation) 安装驱动到 `~/.axiom/browser-camoucat` 后，启动时加 `--browser camoucat`。

### 2. 常用浏览器能力与启动参数

- **核心能力**：页面导航与历史控制、ARIA 无障碍树读取（带 `[ref=...]` 精准定位）、点击/输入/悬停/拖拽/滚动/文件上传/弹窗处理、截图、控制台日志与性能抓包、预设视觉测量、以及最多 32 步的批量页面断言检查（`browser_run_checks`）。
- **Playwright 代码直驱（`browser_run_code`）**：在 `read-write` 且启用浏览器时默认可用，适合多步复杂自动化；如想禁用自定义脚本执行，加 `--no-browser-allow-scripts`。
- **开发站自签名证书**：测试本地 HTTPS 开发服务时可加 `--browser-ignore-https-errors`。
- **严格域名白名单模式**：设置 `AXIOM_NETWORK_ALLOWLISTS=1`，并用可重复的 `--browser-origin <url>` 显式放行允许访问的源（精确匹配协议、主机和端口）。
