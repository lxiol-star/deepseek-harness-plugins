# pi-session-sync

[session-sync](../../skills/session-sync/) 的 pi 适配器：把每个 pi 会话实时同步到 Notion `wiki-sessions`。

pi 的转录在磁盘上（`~/.pi/agent/sessions/**.jsonl`，`parentId` 树），渲染由 `sync.py` 的 `PiReader` 完成；这个 extension 只决定**何时**触发。

## 行为

| 事件 | 动作 |
| --- | --- |
| `agent_end` | `sync.py sync`（一轮跑完，回合和工具结果都已落盘） |
| `session_shutdown` | `quit` 时 `close`；`new` / `resume` / `fork` 只是切走，仍 `sync` |

**fail-open**：失败只写 stderr，永不抛进 pi；凭据扫描拒绝时明确提示"未同步"。

## 安装

pi 会自动加载 `~/.pi/agent/extensions/*.ts`。用符号链接，改源码不用重装：

```sh
ln -sfn /path/to/deepseek-harness-plugins/extensions/pi-session-sync/session-sync.ts \
       ~/.pi/agent/extensions/session-sync.ts
```

## 配置（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SESSION_SYNC_PYTHON` | `python3` | 需要 Python ≥ 3.9 |
| `SESSION_SYNC_SCRIPT` | `~/.agents/skills/session-sync/scripts/sync.py` | skill 脚本位置 |

需要 [session-sync](../../skills/session-sync/) skill 和已登录的 `ntn`。
