# Axiom `/worktree` 入门使用指南

> 返回 [入门指南总目录](./README.md) · 架构契约与底层细节参见 [Flow and Worktree Flow](../flow.md)。

## 1. 它解决什么问题？

用 `/worktree` 可以在**不切分支、不污染 `main` 工作区**的前提下，开出一个或多个隔离工作区并行开发，并按需在多个会话之间做轻量通知与安全合入。

记住 3 个核心特点：

- **零分支污染**：默认以 detached `HEAD` 从 `main` 最新已提交 commit 创建，不再生成一堆 `worktree/*` 临时分支；只有需要提 PR 时才按需导出分支。
- **两条安全底线**：
  1. **绝不弄脏 `main`**：worktree 沙箱只读锁定分支引用；只有 `main` 显式合入时才做原子 Fast-Forward，如与 `main` 未提交改动重叠会自动拒绝，无关的未提交文件会原样保留。
  2. **绝不串味**：worktree 只基于已提交 commit，绝不会读进 `main` 还没提交的半成品代码（macOS 同磁盘下会自动用 APFS CoW 秒级复制 `node_modules` / `.venv`）。
- **乐观并发、少打扰**：默认**不订阅**任何其他会话，也不刷屏发状态变更；只有真有通知时才通过 **35 秒倒计时审批**让你决定要不要关注。

---

## 2. 两种最常用的上手流程

### 流程 A：单会话隔离开发（最简单）

适合临时做个功能或实验，不想弄乱主目录：

1. **进入隔离区**
   ```text
   /worktree
   ```
   也可以启动时直接用 `axiom -w`，或指定基线 `/worktree main`、`/worktree v1.2`。
2. **正常开发与查看改动**
   - 像平时一样对话、改代码、跑测试；
   - 按 `F5` 或输入 `/worktree changes` 随时看相对基线的完整 diff。
3. **收尾（三选一）**
   - **直接合入 `main`**：`/worktree ready --direct 修复登录超时`
   - **导出分支提 PR**：`/worktree branch feat/fix-login`
   - **不要了直接丢弃**：`/worktree discard`（会展示改动统计并二次确认）

### 流程 B：多会话并行协作（`main` 会话 + Worktree 会话）

适合 `main` 保持在线统筹，同时开 1 个或多个 Worktree 会话并行开发：

1. **在 Worktree 会话里进入隔离区**
   ```text
   /worktree
   ```
   如果检测到当前仓库有在线的 `main` 会话，会弹出一个 **35 秒倒计时审批**：
   - 按 `y`（或 WebUI 点 **Subscribe**）：持续接收 `main` 的新提交和通知；
   - 不选等 35 秒，或按 `n` / `Enter` / `Esc`：**不订阅并永久静默**，之后不再弹窗打扰。
2. **中途对齐 `main`（如果 `main` 前进了）**
   - 查看状态与冲突预演（内存级 `git merge-tree`，不改磁盘）：
     ```text
     /worktree status
     ```
   - 无 `git stash` 确定性同步到最新 `main`（有冲突会直接提示且不破坏工作区）：
     ```text
     /worktree sync
     ```
3. **开发完打包通知 `main`**
   ```text
   /worktree ready 实现消息重试机制
   ```
   会把当前改动打成一个不可变 commit，并向 `main` 会话发一条持久化通知（不会直接改 `main`）。
4. **切到 `main` 会话收货合入**
   - 查看待合入通知：
     ```text
     /worktree inbox
     ```
   - 确认无误后原子合入 `main`（只有一条时可省略 ID）：
     ```text
     /worktree accept
     ```
   - 如果合入后想撤回（且 `main` 还没产生新提交）：
     ```text
     /worktree undo
     ```

---

## 3. 35 秒订阅审批与延迟订阅

Worktree 跨会话通讯遵循**“默认不管，按需确认，一次决定持续生效”**：

- **确认订阅**：按 `y` 后，后续该对象的新通知会以简洁单行自动提醒，不再重复弹窗。
- **不选 / 拒绝**：35 秒倒计时结束未选，或直接按 `n` / `Enter` / `Esc`，该对象进入**静默（Muted）**状态，之后不再提醒、也不再弹窗。
- **延迟订阅**：一开始没订阅，写到一半想关注了，随时手动开启：
  ```text
  /worktree sub main
  /worktree sub <session-id>
  ```
- **随时退订并静默**：
  ```text
  /worktree unsub main
  /worktree unsub <session-id>
  ```
- **临时发一句简短提醒**（仅在真需要协调时使用）：
  ```text
  /worktree notify <session-id|*> 我准备改 auth.ts，你那边先别动它
  ```

---

## 4. 常用命令速查表

### 日常必用

| 命令 | 作用 |
| --- | --- |
| `/worktree [ref]` | 立即进入隔离 worktree（默认基于 `main` 当前提交） |
| `/worktree status` | 查看当前目录、与 `main` 的偏差/冲突预演、订阅与静默列表 |
| `/worktree changes` 或 `F5` | 查看相对基线的全部文件改动与 diff |
| `/worktree sync` | 对齐到 `main` 最新已提交 HEAD（冲突时不修改磁盘） |
| `/worktree ready [--direct] [说明]` | 打包提交并通知 `main`（无在线 `main` 时加 `--direct` 直接合入） |
| `/worktree discard` | 审核后彻底删除当前 worktree |

### 跨会话协作（`main` 侧与订阅）

| 命令 | 作用 |
| --- | --- |
| `/worktree inbox` | 查看待合入交付、跨会话通知与已订阅的在线会话 |
| `/worktree accept [id]` | `main` 侧原子 Fast-Forward 合入一条 `ready_for_main` 交付 |
| `/worktree undo` | `main` 侧安全撤回最近一次合入 |
| `/worktree notify <id\|*> <消息>` | 向指定会话或全部会话发一句简短通知 |
| `/worktree sub <main\|id>` | 订阅 / 延迟订阅 `main` 或指定会话 |
| `/worktree unsub <main\|id>` | 退订并永久静默该目标 |

### 进阶选项

| 命令 | 作用 |
| --- | --- |
| `/worktree branch <分支名>` | 按需把当前 worktree 改动导出为正式 Git 分支（用于推远端/提 PR） |
| `/worktree dir [路径\|reset]` | 查看、自定义或重置 worktree 的存放目录 |
| `/worktree resume` | 恢复此前中断的删除确认或重新校验工作区 |

> 配合 Bridge WebUI 使用时，同一仓库下的 `main` 会话与多个并行 worktree 会话会自动归入侧边栏的**仓库级多会话树**，实时显示 `↓N` / `conflict` / `N ready` 状态徽标，并支持一键跳 Diff 与 `main` 侧一键 **Accept into main** / **Undo**。详见 [Bridge 与 WebUI 指南](./bridge-webui-guide.md)。

---

## 5. 常见问题

- **提示无法使用 `/worktree`？**
  需要满足两个前提：① 会话连接的是 **Git 仓库根目录**（不能是子目录）；② 权限为可写模式（`read-write` 或 `bypass-permissions`，SSH 会话不可用）。
- **`/worktree accept` 提示因脏文件重叠被拒绝？**
  说明 `main` 工作区里存在**与本次合入文件重叠的未提交修改**。先在 `main` 保存或提交对应文件，再重新 `/worktree accept` 即可；不重叠的其他未提交改动不会受影响。
- **需要手动指挥 Agent 调工具吗？**
  不需要。Worktree 里的 Agent 默认专注本地乐观开发；你口头说“帮我同步下 main”或“帮我提交给 main”时，它会直接调用 `worktree_sync` / `worktree_ready`；在 `main` 会话里你说“看看收件箱并合入”时，它会调用 `worktree_inbox` / `worktree_integrate`。
