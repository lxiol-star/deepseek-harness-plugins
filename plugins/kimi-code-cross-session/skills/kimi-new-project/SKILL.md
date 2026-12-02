---
name: kimi-new-project
description: "新建一个 Kimi Code 项目工作区并开启带初始任务的会话（可选 tower 或 swarm 模式）。当用户说『开个新项目』『新建工作区跑这个任务』『在同级目录建个项目』『给我开个 tower/swarm 会话做 X』『新项目：xxx』时使用。用户用 /skill:kimi-new-project <名字> [tower|swarm] [任务...] 主动触发。"
argumentHint: "<项目名> [tower|swarm] [初始任务...]"
disable-model-invocation: false
---

# kimi-new-project：新建项目工作区 + 初始任务会话

用户给了这些参数（可能为空）：`$ARGUMENTS`

## 参数解析

按顺序解析 `$ARGUMENTS`，用空白切分：

1. **第一个 token** = 项目目录名（必需）。没有就问用户一次，不要猜。
2. **第二个 token 如果恰好是 `tower` 或 `swarm`** = 模式，剩余全部为初始任务。
3. **否则** 没有模式，第二个 token 起全部为初始任务。
4. 没有初始任务就只建空会话，`initial_task` 不传。

例：`billing-fix tower 修复结算事务的死锁，参考 funding_source.go` →
`name=billing-fix`、`mode=tower`、`initial_task=修复结算事务的死锁，参考 funding_source.go`。

目录名只保留字母数字 `. _ -`，空格换成 `-`；任务原文不要改写。

## 执行

**先取当前目录**：用 Bash 执行 `pwd`，把结果作为 `cwd` 传给工具。这一步不能省——MCP server 是宿主级单例，它自己的环境变量反映的不是你这个会话，不传 `cwd` 会把「同级目录」算到别的工作区去。

然后调用 MCP 工具 `kimi_workspace_create`，参数：

- `name`：解析出的项目名
- `cwd`：刚才 `pwd` 的结果（必需）
- `mode`：`tower` / `swarm` / 不传
- `initial_task`：解析出的任务（有才传）
- `parent_dir`：默认不传（工具会在 **cwd 的同级目录**建）。用户明确说"放到 X 目录下"才传，此时 `cwd` 可以省。
- `open`：默认不传（会在桌面版打开该工作区）。

**不要**自己先 `mkdir` 或 `git init`——工具会做。**不要**传 `reuse_existing=true`，除非用户明确说目录已存在要复用；工具报"目录已存在"时把原话转给用户让他们决定。

## 汇报

把工具返回的内容用人话总结给用户，必须包含：

- 新工作区路径（`workspace.root`）和会话 id（`session.id`）
- 开了什么模式（tower / swarm / 普通）
- 初始任务是否已发出（`initial_task.status`）

然后说一句：之后可以用 `kimi_visit_read` 看它进度、`kimi_visit_send` 追加指令。不要替用户编造任务内容。
