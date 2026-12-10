# 跨会话广播与定时任务指南

> 返回 [入门指南总目录](./README.md) · 底层实现参见 [Shared broadcast across conversations](../shared-status-broadcast-design.md) 与 [Scheduled tasks](../scheduled-tasks.md)。

本文介绍两项轻量自动化能力：
1. **跨会话广播与收件箱（`--broadcast`）**：同一工作区下多个本地 CLI 会话直接互通状态与持久化消息（无需后台守护进程）。
2. **会话级定时任务（`/schedule`）**：让当前会话按固定时间或间隔自动运行指定提示词。

---

## 一、跨会话广播与持久化收件箱（`--broadcast`）

### 1. 开启方式

在同一项目目录下启动两个或多个本地 CLI 会话并加上 `--broadcast`：

```sh
npm run axiom -- --broadcast --connect /path/to/workspace
```

同一规范工作区路径下的会话会自动加入同一个广播组，通过本地私有 Unix Socket 直接通讯（默认目录 `~/.axiom/broadcast/`，可用 `AXIOM_BROADCAST_DIR` 覆盖）。

### 2. 常用命令

| 命令 | 作用 |
| --- | --- |
| `/broadcast` 或 `/broadcast status` | 查看本会话 ID、已发布状态，以及同组在线会话的状态 |
| `/broadcast set <ids\|*> <文本>` | 发布实时状态（可指定逗号分隔的会话 ID，或 `*` 对全组可见） |
| `/broadcast clear` | 清空自己当前发布的实时状态 |
| `/broadcast notify <ids\|*> <文本>` | 给在线会话发送即时通知（会汇报送达、离线和不可用名单） |
| `/broadcast notify --persist [--id <id>] <ids\|*> <文本>` | 发送**持久化收件箱消息**（对方离线也能收到；重复使用同 `--id` 具备幂等性） |
| `/inbox [页码]` | 分页查看本会话未确认的持久化消息（每页 20 条，最新在前） |
| `/inbox ack <delivery-id>` | 确认（已读）某条收件箱消息，不影响其他接收方 |

> **与 `/worktree` 通知的区别**：`--broadcast` 适合你手工在多个普通会话之间发状态/留消息；而 `/worktree` 会自动按 Git 仓库启用独立的 `worktree_coord` 主题（带 35 秒订阅审批与 `ready_for_main` 合入闭环），无需手动加 `--broadcast`。

### 3. 生命周期说明

- 通知会在接收端空闲时显示；`--resume` 恢复会话时会提醒当前未读的收件箱消息数量。
- `/new` 会清空实时状态并开启全新的收件箱；持久化消息默认保留 7 天自动清理。

---

## 二、会话级定时任务（`/schedule`）

定时任务会按触发规则向**所属的打开会话**自动发送一段提示词，沿用当前会话的上下文、模型和权限（支持本地终端与 Docker 会话）。

### 1. 创建与管理命令

```text
# 固定间隔：每 30 分钟执行一次
/schedule add --every 30m -- 总结当前工作区未提交的改动

# 一次性任务：指定具体 UTC/带时区偏移的时间
/schedule add --at 2026-12-20T09:00:00+08:00 -- 检查发布前清单

# 每日 / 每周 / 每月（需配合 --tz 指定时区）
/schedule add --daily 09:30 --tz Asia/Shanghai -- 整理今日待办
/schedule add --weekly mon,wed,fri 18:00 --tz Asia/Shanghai -- 生成阶段进度摘要
/schedule add --monthly 1,15 10:00 --tz Asia/Shanghai -- 检查依赖过期情况

# 查看、修改、暂停、恢复与删除
/schedule list
/schedule show <id>
/schedule edit <id> --daily 09:00 --tz Asia/Shanghai -- 整理今日待办
/schedule pause <id>
/schedule resume <id>
/schedule remove <id>
```

### 2. 让 Agent 帮你创建定时任务

你也可以直接口头说：“每天早上 9 点帮我检查一次测试状态”。Agent 会调用 `propose_schedule` 弹出审批面板，展示目标会话、规则、下次运行时间与完整提示词：
- 普通权限下按 `y` 确认保存，按 `n`/`Enter`/`Esc` 拒绝，按 `↑`/`↓` 滚动阅读提示词；
- `bypass-permissions` 下有效提议会自动批准。
- 定时触发的回合不允许再嵌套提议新的定时任务。

### 3. 运行规则与注意事项

- **不抢占当前对话**：到点时如果正在执行任务或还有排队中的用户消息，定时任务会排队等待空闲后再跑；执行中按 `Esc` 或 `Ctrl+C` 可随时中断。
- **关闭会话即停止调度**：定时任务不会在关闭终端后偷偷在后台唤醒；下次用 `--resume` 重新打开该会话后，会自动重新挂起后续排期（关机期间错过的历史时间点会跳过，不会补跑雪崩）。
- **回溯行为**：`/rewind` 会清空尚未触发的挂起触发项，但保留已保存的定时任务定义。
