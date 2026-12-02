---
description: 新建同级目录的 Kimi 项目工作区，开会话并可选开启 tower / swarm，带上初始任务
argument-hint: <项目名> [tower|swarm] [初始任务...]
---

用户参数：`$ARGUMENTS`

请按 skill `kimi-new-project` 的规则解析参数并调用 MCP 工具 `kimi_workspace_create`：

1. 第一个 token = 项目目录名（必需，没有就问一次）。
2. 第二个 token 若恰好是 `tower` 或 `swarm` = 模式，其余为初始任务；否则从第二个 token 起全是初始任务。
3. **先用 Bash 执行 `pwd`**，把结果作为 `cwd` 传给工具（MCP 进程是宿主级单例，不传会把「同级目录」算错）。
4. 调用 `kimi_workspace_create`，传 `name` / `cwd` / `mode` / `initial_task`。`parent_dir` 仅在用户明确指定目录时才传。不要自己 mkdir / git init，不要默认传 `reuse_existing=true`。
5. 用人话汇报：工作区路径、会话 id、开了什么模式、初始任务是否已发出；并提示之后可用 `kimi_visit_read` 看进度、`kimi_visit_send` 追加指令。
