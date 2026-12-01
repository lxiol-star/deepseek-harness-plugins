# kimi-code-cross-session

让 **Kimi Code** 的 agent 能跨会话沟通：在一个会话里列出其他会话、读对方最近几轮对话、给对方发消息（插话或排队）、等对方回合结束。零依赖的 stdio **MCP server**，通过 Kimi Code 本地 server 的 KAP REST API 工作。

> 独立社区插件，与 Kimi / Moonshot 官方无隶属关系。

## 它解决什么

Kimi Code 的每个会话是孤立的：A 会话里查到的东西，B 会话不知道；想让另一个正在跑的会话改方向，只能人工切窗口去敲。这个插件把"串门"变成模型可直接调用的工具：

| 工具 | 作用 | 读/写 |
| --- | --- | --- |
| `kimi_visit_list` | 列出本机其他会话：id / 标题 / 是否正在跑 / 所属工作区；可按标题模糊搜 | 只读 |
| `kimi_visit_read` | 读对方最近 N 轮的用户 / 助手文本，可选附带工具调用摘要 | 只读 |
| `kimi_visit_send` | 给对方发消息。默认 **steer**（对方正在跑时在下一个步边界注入，不等整轮结束）；`mode="queue"` 排队；`wait_for_reply=true` 阻塞等对方回合结束 | 写 |
| `kimi_visit_wait` | 等对方当前回合结束（最长 60 秒），返回活动状态与结果 | 只读 |
| `kimi_visit_cancel` | 取消对方正在进行的回合（破坏性） | 写 |

消息正文会自动加上 `[跨会话消息 · 来自会话 <id>；回复请用 kimi_visit_send 发到这个 id]` 前缀，对方看到就知道该回给谁。

## 前置条件

- Kimi Code CLI ≥ 2.7 或 Kimi Code Desktop ≥ 1.4（提供 KAP REST API）
- `Kimi Code Desktop` 或 `kimi web` **正在运行**——server 通过本地 HTTP API 找会话、发消息
- Node ≥ 20

连接发现遵循本地 server 的 `GET /api/v1/kap.md` 指引：读 `~/.kimi-code/server/instances/*.json`，`kimi-code-desktop` 优先、按 `started_at` 倒序，校验 pid 存活且 `/api/v1/kap.md` 返回 200；token 取自 `~/.kimi-code/server.token`。`KIMI_CODE_HOME` 可覆盖根目录。

## 安装

```bash
# 方式一：注册到 ~/.kimi-code/mcp.json（推荐，幂等）
./scripts/install.sh

# 方式二：作为 Kimi Code 插件安装（TUI 里）
/plugins install /path/to/plugins/kimi-code-cross-session
```

`mcp.json` 的改动只对**之后新建**的会话生效。新会话里执行 `/mcp` 应看到 `kimi-cross-session` 为 connected。

## 一个重要事实：MCP server 是进程级单例

桌面版所有会话共用同一个 MCP server 子进程，所以 `KIMI_CODE_SESSION_ID` 环境变量反映的是**启动该进程时**的会话，不是当前调用者。插件的处理：

- `kimi_visit_list` 把 env 推断出的当前会话标为 `likely_self`（明确说"可能不准"）
- `kimi_visit_send` 接受显式 `from_session_id`；env 只在没传时兜底
- 发送时拒绝 `session_id == env session id`，防止自己给自己发

## 开发自检

```bash
node scripts/mcp-probe.mjs                       # 握手 + tools/list
node scripts/mcp-probe.mjs kimi_visit_list '{}'  # 真实调用
node scripts/mcp-probe.mjs kimi_visit_read '{"session_id":"session_…","turns":2}'
```

## 不做什么

- 不创建 / 删除 / 归档会话
- 不读离线会话的完整历史文件（只走 `turns` API）
- 不做看门狗 / 自动重试 / 循环检测

## 许可

Apache-2.0，见 [LICENSE](./LICENSE)；商标声明见 [NOTICE](./NOTICE)。
