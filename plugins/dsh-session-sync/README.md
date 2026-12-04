# dsh-session-sync

把每个 DSH 会话实时同步到 Notion `wiki-sessions`，作为跨设备、跨 agent 工具的共享上下文库。

页面由 [session-sync](../../skills/session-sync/) skill 落库；本插件只是 DSH 适配器——宿主内的 `sessionQuery` 只有插件进程能访问，所以由它渲染回合并通过 `sync.py push --stdin` 送出。

## 行为

| 事件 | 动作 |
| --- | --- |
| `session/event` 的 `turn/end` | 读 `sessionQuery.readSession()` → 渲染 → `push --stdin` |
| `agent/disposed` | 最后一次同步后 `close` |

- **立即同步，不去抖**：`dsh headless` 跑完任务就退出，延迟的同步永远等不到。
- **结果按 FIFO 配对**：DSH 的 `tool/result` 事件不带 `callId`（日志里 keys 只有 message / meta / step / turn），所以结果配给最早的未应答调用。
- **工具调用去重**：0.2.2 起同一个调用既在 `assistant/message` 的 content block 里、又作为独立 `tool/call` 事件出现，按 `callId` 只渲染一次。
- 跳过 `surfaceOp: replacement`（压缩重建会重复文本）和非用户来源的 `user/message`。
- **fail-open**：所有失败只写日志，永不抛进宿主。凭据扫描拒绝（退出码 4）会明确告警。

## 安装

```sh
dsh plugin --profile <name> add link:/path/to/deepseek-harness-plugins/plugins/dsh-session-sync
```

然后在该 profile 的 `cordis.patch.yml` 里加一条：

```yaml
- insert:
    - id: dsh-session-sync
      name: dsh-session-sync
```

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后不做任何事 |
| `python` | `/usr/bin/python3` | 宿主 PATH 很干净，用绝对路径 |
| `syncScript` | `~/.agents/skills/session-sync/scripts/sync.py` | skill 脚本位置 |
| `ntnPath` | 空 | `ntn` 可执行文件，非默认位置时指定 |

需要 [session-sync](../../skills/session-sync/) skill 和已登录的 `ntn`。
