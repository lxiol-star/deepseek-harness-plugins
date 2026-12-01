# Changelog

## 0.4.4 — 2026-12-01

「工作空间」视图里，工具替单个会话建的工作区不再画成文件夹。

- dsh-superagent 每张工单在 `<stateDir>/superagent/<ticket>` 下给自己建一个目录，DSH 把每个目录登记成一个工作区，于是侧栏出现 **58 个只挂 1 个会话的文件夹**（本机实测：116 个工作区里 58 个是这样）。
- 现在「工作空间」视图里，路径匹配 `/state/superagent/` 的工作区**只去掉文件夹这一层**：隐藏它的头部行、该段去掉缩进，会话行照旧显示——读起来就是一串会话，而不是一串文件夹。
- **折叠的段不动**：段折叠时里面根本不渲染会话行，去掉头部会把会话一起藏掉，所以文件夹保留到你把它展开为止。
- 人在别处建的工作区完全不受影响（路径不匹配就不碰）。
- 单测：`test/client.smoke.mjs` 新增「工具建的工作区摊平 / 会话行仍在 / 人建的工作区保留 / 折叠段保留」四条；**变异验证**：去掉扁平标记后必红。

## 0.4.3 — 2026-11-28

「进行中」视图不再被 superagent 的工单会话刷屏——dsh-superagent 每张工单都会开一个 `worker-<工单ID>` 会话，它们是顶层会话，行却成排挂在侧栏里。

- **新增：`worker-` 开头的会话在「进行中」视图里按隐藏处理。** dsh-superagent 工单执行器的会话（`worker-<ticketId>`）是顶层会话，`origin` 不是 subagent，原来「子代理会话不算」那条规则抓不到它；但它的入口在 superagent 画板，不在侧栏。现在 `stateOf()` 在子代理判定之后、归档判定之前多判一条：会话 id 以 `worker-` 开头就归为 `worker`，`stateVisible()` 不认这个值——它不参与「工作区是否有可见会话」的计数，行本身也打隐藏标记。只凭 id 前缀判断，所以会话列表还没加载完时同样生效，也不受空白会话宽限期影响。
- **只是视图过滤，绝不归档。** 归档会破坏 `sessions.list.byId` 深链（画板的 openSession 依赖它）。只有 `worker-` + 已归档会话的工作区照常隐藏，已归档会话仍带自己的隐藏标记，归档判定没有被破坏。
- 「工作空间」视图不受影响：它保留每个工作区下的全部会话行，`worker-` 行在那里仍然可见、可展开，是现成的全量兜底。「已归档」视图的归档列表也未改动。
- 单测：`test/client.smoke.mjs` 末尾新增两条（结构照抄第 7 条）：只有 worker 的工作区隐藏；与真实会话并存时工作区保留、worker 行带隐藏标记；只有 worker + 已归档会话时隐藏；切到「工作空间」视图后 worker 行仍可见；另验证 worker 规则不需要会话摘要、也不受空白宽限期影响。回退规则后其中 6 项**必红**。client 冒烟 90 项、host 冒烟 9 项全部通过。

## 0.4.2 — 2026-11-27

修掉两处"整块消失"的问题——工作区树是嵌套的，隐藏一个节点会连带它的子树。

- **修复：隐藏一个工作区时，不再按"整段"打标记。** 原来 `sectionOf()` 只要父节点里只有这一个 `workspace:` 行，就把隐藏标记打在**父节点**上；当父节点同时还放着会话行或**嵌套的工作区分组**（worktree 画在它的项目下面，正是这种结构）时，父节点一整段连同里面的会话一起消失。现在只有当父节点**只装这一个行**时才上提，否则标记打在行本身。
- **修复：空的工作区不再连带隐藏它下面有可见会话的嵌套工作区。** 判断"空"只看本工作区的会话；一个项目节点自己没有会话、但它的 worktree 有可见会话时，隐藏父节点会把 worktree 的会话一起带走。现在按 `path` 前缀识别嵌套关系，是"可见工作区的祖先"就保持可见。
- 仓库补了 `devDependencies.jsdom`：`test/client.smoke.mjs` 一直 import 它，但 package.json 里没声明，新检出直接 `npm test` 会因缺模块失败。
- 单测：`test/client.smoke.mjs` 新增两条（空父节点 + 可见子节点保持可见；父节点里还有会话行时，只标记工作区行、不标记整段），并验证这两条在回退修复后**各自必红**。全部 30 项 check 通过。

## 0.4.1 — 2026-11-09

- **工作空间视图不再隐藏会话行**：之前该视图对所有非「进行中」档一律给原生会话行加隐藏属性，工作区树里只剩极少数行，看起来「没几个会话」。现在「工作空间」档保留每个工作区下的会话行（可正常展开/折叠、用「显示更多」），只有「已归档」档继续隐藏原生行（它用插件自己的归档面板替代列表）。
- 同步放宽「显示更多」行：只在已归档档隐藏，工作空间档可展开。
- 冒烟测试断言同步更新（工作空间视图保留会话行），client/host 两套全部通过。

## 0.4.0

- 视图选择与会话看板「管理面板」的三档筛选（进行中 / 已归档 / 工作空间）双向同步：任一侧切换都会通过 `dsh:sidebar-view-mode` 事件 + 共享 `localStorage` 键立即反映到另一侧，两个面板始终显示同一视图。
- 版本号与 README 安装引用更新。

## 0.3.9

- 「重新加载客户端插件」改为**强制重挂载第三方插件**：先从 Host 最新 graph 中移除 `dsh-*` 客户端插件并 sync（卸载旧 React 实例），再把真实 graph sync 回来（重新挂载），最后检查 `entries.state.failures`。这样已经打开的旧标签页（例如 better-sidebar 的编辑器 path 栏）也会重建，不再出现“按钮说已重新加载但界面仍是旧代码”。
- 核心 `@deepseek-ai/*` 插件与设置页自身不参与重挂载，避免把 shell 拆掉；失败原因会显示在设置页。
- 仍然不刷新页面、不重启、不中断会话。

## 0.3.8

- 设置页「刷新页面」改为**「重新加载客户端插件」**：通过 `/plugins/events` 读取 Host 最新的 client-module graph，再用 `modules.entries.sync()` 原地 reconcile 客户端插件；**不刷新页面、不重启应用、不中断会话**。插件更新后不必再 Cmd+Q。
- 桌面端不再调用 `location.reload()`（旧行为会拿到缓存的 boot 清单，插件文件更新后刷新直接触发 Web Boot 失败并弹“应用无法启动或已意外停止”）；失败时显示原因，并提示必要时完全退出重开。网页端在 soft reload 不可用时仍可回退到页面刷新。
- 版本对比提示改为“点重新加载客户端插件即可原地加载，不丢会话”；README/测试同步。

## 0.3.7

- 设置页“刷新页面”在桌面端（`dsh-app://`）改为**重启提示**：插件文件更新后刷新页面会拿到过期的 client-module 清单，导致 Web Boot 失败并弹“应用无法启动或已意外停止”；桌面端现在显示“完全退出并重开 DSH（⌘Q）”，不再触发 reload。网页端保留刷新按钮。
- “客户端 bundle 已过期”提示同步区分桌面端/网页端。

## 0.3.6

- The archive lists every archived Session; the 200-row cap and its "only the latest 200" hint are gone. Row count is now whatever the Workspace registry archives.

## 0.3.5

- Archive groups start collapsed and expand on a click on the Workspace header (chevron + count; the expanded set survives panel rebuilds).
- A Session row in an expanded group is clickable: it unarchives the Session and opens it, so archived content is one click away. The row's 取消归档 button still restores a Session without opening it.
- Rows stay inert (and unarchive stays disabled) when the host exposes no Workspace service.
- Carries 0.3.4's blank-session grace period: a freshly created blank Session keeps its Workspace visible for 10 minutes (configurable, `0` restores immediate hiding), and a blank Session without a usable `updatedAt` stays visible.

## 0.3.4

- Blank Sessions keep their Workspace visible for a grace period (default 10 minutes), so a freshly scaffolded or auto-registered Workspace is usable before anyone types.
- Add the `dsh.hideEmptyWorkspaces.blankGraceMinutes` setting and a Settings number input; `0` restores the immediate-hide rule.
- A blank Session without a usable `updatedAt` stays visible instead of being hidden on missing data.

## 0.3.3

- The archived view groups archived Sessions by Workspace: one group header per Workspace (with its archived count), Sessions inside a group newest first, Workspaces lead by their most recently archived Session, and archived Sessions outside every Workspace fall under 未分组.
- The per-row Workspace suffix moved into the group header, so rows carry title and time.

## 0.3.2

- The archive panel is rebuilt only when the archived set, titles or Workspace names change. Rebuilding it on every DOM mutation fed the plugin's own observer and kept a repaint loop alive in the archived view.
- The archive view injects nothing in the collapsed rail.

## 0.3.1

- The middle view is the **archive**, not "finished running Sessions": `已归档` now lists archived Sessions (newest first, capped) with their Workspace and an inline `取消归档` action, because the native browser never renders archived rows and the plugin must not mutate the native archived filter.
- Views are now `进行中` (active: native list minus archived, empty Workspaces hidden), `已归档` (the archive list) and `工作空间` (every Workspace, Session rows folded).
- `includeArchived` is retired: the archive has its own view. The stored 0.3.0 view values (`running` / `done`) fold into `active`.
- 0.3.0's running/no-running split is gone; the archive list is the history surface instead.

## 0.3.0

- Add a segmented sidebar view switch above the native Workspace browser: `进行中` (running Sessions), `已完成` (finished Sessions) and `工作空间` (every Workspace, including those with no visible Sessions).
- The `工作空间` view keeps Workspace rows and hides Session rows, so a historical Workspace's native hover actions (New Session / menu) start a new Session there without hunting through the tree.
- `进行中` / `已完成` filter Session rows and hide Workspaces left without a matching row; the list area shows a view-specific empty hint instead of a blank column.
- The view choice is persisted (`dsh.hideEmptyWorkspaces.mode`) and exposed in the Settings tab, which also gains a Default view selector.
- Empty Workspaces stay hidden in the two session views; the `工作空间` view is the way to reach them again. Version 0.2.2's visibility rule (archived unless opted in, blank unless opted in, never subagent) is unchanged.

## 0.2.2

- A Workspace whose only remaining Sessions are subagent children now counts as empty and is hidden. Subagent Sessions never render as Workspace rows (their rows live in the parent header's catalog), but they were counted as visible, so a Workspace left with only teammate/child Sessions kept showing with zero rows.
- The visible-Session rule now mirrors the native Workspace browser: archived (unless opted in), blank (unless opted in), and subagent Sessions do not count.

## 0.2.1

- A Workspace whose only Sessions are blank (created and never used) now counts as empty and is hidden.
- Add the `dsh.hideEmptyWorkspaces.includeBlank=1` opt-out and a matching Settings tab toggle.
- Unknown Session summaries stay visible, so a loading Session list never hides working Workspaces.

## 0.2.0

- Add a Settings -> Plugins tab: status, hidden count, both toggles, re-apply, reload page, diagnostics.
- Compare three versions: loaded client bundle, loaded host code, and the manifest on disk; warn which restart level is needed.
- Add a read-only host route `/hide-empty-workspaces/status` for the version comparison.

## 0.1.1

- Hide Workspaces whose sessions are all archived, not only Workspaces with zero sessions.
- Publish diagnostics at `window.__dshHideEmptyWorkspaces` (version, state, hidden ids, error).
- Add `dsh.hideEmptyWorkspaces.includeArchived=1` to count archived sessions as visible.

## 0.1.0

- Hide Workspaces with no sessions from the native sidebar.
- Emptiness comes from the Workspace Controller snapshot (`sessionIds`), not rendered rows.
- Re-applies after React re-renders; removes marks and the injected stylesheet on dispose.
- `localStorage['dsh.hideEmptyWorkspaces'] = '0'` opts out without uninstalling.
