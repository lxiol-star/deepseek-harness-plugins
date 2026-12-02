# kimi-code-cross-session

让 **Kimi Code** 的 agent 能跨会话沟通、一键新建项目工作区。零依赖的 stdio **MCP server**，通过 Kimi Code 本地 server 的 KAP REST API 工作。

> 独立社区插件，与 Kimi / Moonshot 官方无隶属关系。

## 两块能力

### 1. 跨会话沟通

在一个会话里列出其他会话、读对方最近几轮对话、给对方发消息（插话或排队）、等对方回合结束。

| 工具 | 作用 | 读/写 |
| --- | --- | --- |
| `kimi_visit_list` | 列出本机其他会话：id / 标题 / 是否正在跑 / 所属工作区；可按标题模糊搜 | 只读 |
| `kimi_visit_read` | 读对方最近 N 轮的用户 / 助手文本，可选附带工具调用摘要 | 只读 |
| `kimi_visit_send` | 给对方发消息。默认 **steer**（对方正在跑时在下一个步边界注入，不等整轮结束）；`mode="queue"` 排队；`wait_for_reply=true` 阻塞等对方回合结束 | 写 |
| `kimi_visit_wait` | 等对方当前回合结束（最长 60 秒），返回活动状态与结果 | 只读 |
| `kimi_visit_cancel` | 取消对方正在进行的回合（破坏性） | 写 |

消息正文会自动带上 `[跨会话消息 · 来自会话 <id>；回复请用 kimi_visit_send 发到这个 id]` 前缀，对方看到就知道该回给谁。

### 2. 新建项目工作区（v0.2.0）

在当前工作区的**同级目录**建一个新项目，并开好带初始任务的会话，可选 tower / swarm 模式：

```
kimi_workspace_create
  ├─ mkdir <同级目录>/<name>（默认 git init）
  ├─ POST /workspaces  注册为 Kimi 工作区 + 信任（按路径幂等）
  ├─ POST /sessions    建会话，绑定 workspace_id
  ├─ tower → POST /sessions/{id}/profile 启用（创建时开不了，服务端限制）
  │  swarm → 创建时 swarm_mode: true
  ├─ POST /prompts     发送初始任务（作为会话第一条消息）
  └─ open kimi-code://open?root=…  在桌面版打开
```

目录已存在默认报错，要 `reuse_existing=true` 才复用（复用不会产生重复工作区）。

## 主动触发

三种方式，任选：

| 方式 | 怎么用 | 说明 |
| --- | --- | --- |
| **Skill** | `/skill:kimi-new-project <项目名> [tower\|swarm] [初始任务…]` | `install.sh` 会装到 `~/.kimi-code/skills/`（符号链接，改 SKILL.md 不用重装） |
| **插件命令** | `/kimi-code-cross-session:new-project <项目名> [tower\|swarm] [初始任务…]` | 走 `/plugins install` 安装插件时提供 |
| **自然语言** | 「开个新项目 xxx 用 tower 跑 yyy」 | skill 允许模型自动触发 |

参数解析：第一个 token 是项目名；第二个 token 恰好是 `tower` / `swarm` 就当模式；其余全部作为初始任务原文。

例：`/skill:kimi-new-project billing-fix tower 修复结算事务的死锁，参考 funding_source.go`

## 前置条件

- Kimi Code CLI ≥ 2.7 或 Kimi Code Desktop ≥ 1.4（提供 KAP REST API）
- `Kimi Code Desktop` 或 `kimi web` **正在运行**
- Node ≥ 20

连接发现遵循本地 server 的 `GET /api/v1/kap.md` 指引：读 `~/.kimi-code/server/instances/*.json`，`kimi-code-desktop` 优先、按 `started_at` 倒序，校验 pid 存活且 `/api/v1/kap.md` 返回 200；token 取自 `~/.kimi-code/server.token`。`KIMI_CODE_HOME` 可覆盖根目录。

## 安装

```bash
# 推荐：注册 MCP + 装 skill（幂等，自动备份 mcp.json）
./scripts/install.sh

# 或：作为 Kimi Code 插件安装（TUI 里；本地安装会被复制到 ~/.kimi-code/plugins/managed/，改源码需重装）
/plugins install /path/to/plugins/kimi-code-cross-session
```

`mcp.json` 的改动只对**之后新建**的会话生效。新会话里 `/mcp` 应看到 `kimi-cross-session` 为 connected。

## 一个重要事实：MCP server 是进程级单例

桌面版所有会话共用同一个 MCP server 子进程，所以环境变量 `KIMI_CODE_SESSION_ID` / `KIMI_CODE_WORKSPACE_ID` 反映的是**启动该进程时**的会话，不是当前调用者。插件的处理：

- `kimi_visit_list` 把 env 推断出的当前会话标为 `likely_self`（明确说"可能不准"）
- `kimi_visit_send` 接受显式 `from_session_id`；env 只在没传时兜底
- `kimi_workspace_create` 要求调用方传 `cwd`（skill 里强制先 `pwd`），否则「同级目录」会算到别的工作区

## 开发自检

```bash
node scripts/mcp-probe.mjs                       # 握手 + tools/list
node scripts/mcp-probe.mjs kimi_visit_list '{}'  # 真实调用
node scripts/mcp-probe.mjs kimi_workspace_create '{"name":"demo","cwd":"/tmp","initial_task":"hello","open":false}'
```

## 不做什么

- 不创建 / 删除 / 归档会话（除 `cancel` 当前回合）
- 不读离线会话的完整历史文件（只走 `turns` API）
- 不做看门狗 / 自动重试 / 循环检测

## 许可

Apache-2.0，见 [LICENSE](./LICENSE)；商标声明见 [NOTICE](./NOTICE)。
