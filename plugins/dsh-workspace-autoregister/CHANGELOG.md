# Changelog

## 0.1.3

- **不再收录 dsh-superagent 管理的目录**：路径含 `/.dsh-superagent/work/` 段的工单 worktree，以及位于 `<DSH home>/state/superagent/` 之下的工单目录，即使具备工作区签名（`AGENTS.md` / `AGENTS.local.md` + `README.md` + `plans/` + `reports/`）也不再注册为工作区、不再创建交接会话。此前这些目录会被当成用户工作区登记，并各挂一条「工作区交接提示词」会话。
- DSH home 按「显式配置 `dshHome` → `$DSH_HOME` → `~/.dsh`」解析，与 `docs/plugin-development-handoff.md` §2.3 的约定一致。排除只针对目录本身，不牵连 `.dsh-superagent/` 所在的用户工作区；被排除的目录不占用单次调用的目录名额；符号链接书写的路径按真实路径判断。
- 新增配置 `skipSuperagentDirectories`（默认 `true`，设为 `false` 恢复旧行为）与 `dshHome`（默认不写，自动解析）。已经误收录的残留不会被自动删除或注销，手动移除步骤见 README 与 USAGE。
- 测试补齐排除规则：两类目录不登记、普通工作区与 `.dsh-superagent/` 所在的工作区照常登记、开关关闭后恢复收录、DSH home 三级解析、符号链接、目录名额，共 53 项。

## 0.1.2

- **项目根自动注册**：当被收录的工作区是项目仓库内的嵌套 worktree（如 `<repo>/.worktrees/<branch>`）时，同时把主检出根目录注册为父工作区，让原生侧栏「按工作区树」自动把分支嵌到项目节点下；父节点不创建会话。同级 worktree（`../repo-branch`）不触发，避免制造无意义的父行。
- 新增配置 `registerProjectRoot`（默认 `true`）可关闭该行为；git 探测 2.5s 超时、失败静默降级，且不阻塞首个空白会话创建。
- 测试补充真实 git 仓库/worktree 场景（嵌套注册、同级不注册、开关关闭、路径规范化），共 41 项。

## 0.1.1

- A Workspace's `HANDOFF.md` (configurable) is sent as the first message of the auto-created Session, so the new chat starts with the scaffolding conversation's handoff.
- New config: `sendHandoff` (default true), `handoffFile` (default `HANDOFF.md`), `handoffMaxBytes` (default 32 KiB).
- Handoff failures are logged as warnings and never fail the registration.

## 0.1.0 — 2026-10-20

- 新增 Host-only 插件：监听已结束的工具调用，识别具备工作区特征的目录，并自动注册到 Workspace 列表；侧栏通过宿主现有实时 feed 更新，无需在侧栏手动点 **+**。
- 默认工作区特征：至少一个 `AGENTS.md` / `AGENTS.local.md`、`README.md`、`plans/` 与 `reports/`；可通过 `promptFiles`、`requiredFiles`、`requiredDirectories` 调整，`scanAncestors` 控制向上查找的父目录层数。
- 注册默认通过 `sessionController.create({ workspaceId })` 创建首个空白会话，使新工作区不为空；可用 `createSession: false` 关闭。
- 只处理成功结束的工具调用；注册幂等且串行执行，避免重复注册或重复建会话；失败只记录 `warn` 日志。
- 支持 `enabled`、`skipSessionDirectory` 等 7 个配置字段，通过 `cordis.patch.yml` 按行 id `workspace-autoregister` 覆写。
- 附带 Node 内置模块的测试：`node --test test/autoregister.test.mjs`（26 个用例）。
- 已在运行中的 desktop profile（DSH 0.2.1-rc.2）做 Host 侧端到端验证：真实会话里 scaffold 的工作区目录被自动注册并挂上首个空白会话；窗口内渲染未做 DOM 级核对。
- 加固：卸载/重载后不再产生新的注册或建会话副作用；`registry.create` 复用已有记录时只在工作区没有会话时才建首个会话；配置在校验失败或出现未知字段时激活报错；`skipSessionDirectory` 用规范化路径比较。
