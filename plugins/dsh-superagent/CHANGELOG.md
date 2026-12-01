# Changelog

## 0.2.27 — 2026-12-01

插件整行**无法激活**（插件页显示「异常」、`/orchestrator/api/*` 全部 404）的根因与修复。

- **根因**：持久化的设置里 `executor.maxWorkers = 30`，而本版本的上限是 16（`LIMITS.maxWorkers.max`，自 0.2.0 起未变）。旧版本迁移时把老值原样带了过来（`migrateSettings` 里 `...(old.maxWorkers ? { maxWorkers: old.maxWorkers } : {})`），于是**每次启动 `SettingsSchema.parse` 都抛 `Too big: expected number to be <=16`**，cordis 判该行未激活，整套路由与运行时都不挂载。诊断原文：`dsh-superagent (dsh-superagent): [{ code: "too_big", path: ["executor","maxWorkers"], maximum: 16 }]`。
- **修复**：新增 `parseSettings()`（`src/policy.ts`）——先严格解析，失败则把越界数值**夹到本版本范围内**再解析；`store.settings()` 改走它。范围表 `CLAMPED` 覆盖 `eval.timeoutSeconds` 与 `executor.maxWorkers`。插件的其余行为不变：写入口仍严格校验，只有"读一个旧版本留下的值"会被修复。
- **在真实库上验证**：把 `~/.dsh/state/superagent/orchestrator.sqlite` 复制一份，用本版本读，`executor.maxWorkers` 得 **16**（修复前抛 `Too big: expected number to be <=600`/`<=16`）。
- 测试：`policy.spec` 与 `store.spec` 各加一条（越界值被夹到上限、范围内原值不变、直写 KV 模拟旧版本留下 30）。**变异验证**：把 `store.settings()` 改回严格 `parse`，store 用例必红并复现同一条 `Too big` 报错。

## 0.2.26 — 2026-11-30

画布里的**子会话**按状态分类，并支持勾选与批量归档——这是 superagent 自己的画布，不是 dsh-session-board。

> 与 0.2.25 的分工：0.2.25 归档的是**工单的执行器会话**（任务条菜单里归档到 Notion 再隐藏）；这一条处理的是**主会话的子会话**（画布分组、勾选与 DSH 归档）。两者作用于不同的会话，互不覆盖。

- **分类**：主会话的子会话按「等待你处理 / 执行中 / 空闲」分组，组标题带数量。判断顺序是**等待优先**——一个 turn 卡在你身上的会话属于「等待你处理」，不会被算进「执行中」。卡片上同时显示它此刻跑的工具。
- **勾选**：每张子会话卡带勾选框；组标题旁「全选本组」一次勾选该组，已全选时再点即取消。
- **批量归档**：勾选后出现工具栏（已选 N 个会话 / DSH 归档 / 清空选择）。归档走 Web UI 自己的 `uiWorkspace.archiveSession`，写的是宿主同一份 `archivedSessionIds`，所以侧栏与画布口径一致；逐条执行并汇总失败原因。宿主没有该服务时不显示归档按钮（不出现"点了没反应"的按钮）。
- 宿主侧 `children()` 补 `waiting` 与 `tool` 两个字段（复用已有 `waiting()` / `toolNow()`）。
- 测试：`canvas.spec` 新增分类/全选/批量归档用例，并把两条旧用例改成分组断言。**变异验证**：让 waiting 不再优先 → 新用例必红。全量 1353 通过。

## 0.2.25 — 2026-11-30

任务条能把一张工单的执行器会话归档到 Notion，然后把会话从列表里隐藏。参照 session-board 的「归档并隐藏」，发送走 `notion-current-session` 技能的 `scripts/session_push.py`：那个脚本不渲染、不判断，只做凭据门控（exit 4）和推送。本版写的是脚本周围的一切——读 transcript、渲染、本地预扫、两段式确认、批量语义、DSH 原生归档与恢复。

- **只归档执行器会话，只归档停下来的**（`archiveRefusal`，`src/app/views/tasks.ts`）：`!live` 且最新 report ∈ {ready, dropped, blocked, failed}；没有执行器会话（`archiveNoWorker`）、仍在写（`archiveLive`）、这一轮没结束（`archiveUnsettled`）一律按 code 拒绝。对主会话 id、或任何算出来不带 `worker-` 前缀的 id 发起 → `archiveMainSession`。没有加主会话工具：归档是人的操作，模型预算 60,800 / 40,500 不动。
- **`src/app/archive.ts`**（新）：
  - 读 transcript：`$DSH_HOME/sessions/*/<worker-id>/session.v4.jsonl.zstd`，按「目录名 = 会话 id」精确查找并核对首行 id（不猜项目编码），多份取最新；Node 内置 `zlib.zstdDecompressSync`；解不开、首行不是本会话 → `archiveUnreadable`；末尾撕裂的行计数后跳过。**只读**：不删、不改、不移动。
  - `renderSessionMarkdown`：照 SKILL §2——H1 `# 会话原文 · dsh · <worker-id>` + 四行元信息（工具/项目、来源、归档时间、渲染口径）+ `---`；条目 `## 👤 用户 / 🤖 助手 / 🛠 工具 · <本地时间>`，工具条目 = 名称+参数摘要 + `结果：`。单条按**字节**截断 user 800 / assistant 550 / tool desc 70 + result 100（字符边界，`…` 标记）；控制记录 / 快照 / reasoning 不收录。仍超则按 turn 拆页，每页 ≤150KB（第 2 页起 H1 带 `-p<n>` 后缀，各页是独立的 Notion 页、同 slug 幂等更新）；单轮自己就超页的在条目间切。
  - `scanSecrets`：把 `session_push.py` 第 29-40 行的 8 条高置信正则 + 通用「赋值」正则 + 占位符白名单**复制**进来（不调 Python 来预扫），行号口径同 `str.splitlines()`；只报行号与规则名，命中的文本不出模块。脚本是 Python，`\b` / `\s` 认全 Unicode，而 JavaScript 的只认 ASCII——`是sk-…`（紧贴汉字）在脚本那里不算命中，这里也照 Python 的 `\w` / `\s` 集合写成 lookaround 和字符类，两边口径一致：拿脚本的 `scan()` 逐行对过 411 种形状（命中 / 擦边 / CRLF / 汉字相邻），**命中完全相同、顺序相同**。
  - `pushPage`：用 `Commands` 跑 `/usr/bin/python3 <skill>/scripts/session_push.py /tmp/notion-session-<workerId>[-<n>].md`（0600；推完即删，成败都删）；exit 4 → `gated`（带脚本打印的 `L<行> [规则]`），其他 → `error`。不重试、不改道。
  - `archiveStatus`：技能脚本在 + `ntn auth token` 成功；**不自动登录**（`ntn login` 从不被运行），token 用完即弃、不进日志。结果缓存 60 秒，每次预览必新查。
- **HTTP**（`src/app/http.ts`，契约 `src/app/api.ts`；同源校验沿用 `sameOrigin()`）：
  - `GET archive/status` → `{ available: true, skill }` | `{ available: false, problem: 'skill-missing' | 'ntn-missing' | 'ntn-logged-out', detail }`。
  - `POST tickets/archive/preview` `{ ticketIds }` → `{ state: 'ready', token, expires, tickets: [{ id, title, sessionId, pages, bytes, warnings }] }`。**命中凭据** → `{ state: 'blocked', tickets }`：**不发 token**、`session_push.py` 未被运行、页面不落 `/tmp`（渲染页只留在进程内的 token 记录里）。`warnings` 是结构化的：`secret{page,line,name}` / `intranet{count}` / `path{count}` / `clipped` / `split` / `log` / `copies`；内网地址与绝对路径只提示、不拦截（技能只门控凭据）。
  - `POST tickets/archive/confirm` `{ token }` → `{ state: 'archived' | 'failed' | 'failed-gated', tickets: [{ id, state, pages, notion[], hidden, reason?, skipped?, gated? }] }`。token 32 位 hex、5 分钟、只能用一次；confirm 时复核资格（`skipped: 'running' | 'unsettled' | 'gone'`，跳过它、整批继续）。逐页推送：**任一页 exit 4 → 整批立刻中止、`failed-gated`**；其他失败 → `failed`；已推上去的页保留（幂等可重推）；**一张工单自己的全部页成功后**才调 `workspaceRegistry.archiveSession(id)`（DSH 原生归档集，与客户端归档写的是同一份，不带 `stopActivity`，有活动就拒绝并报原因）并写 `ticket.archived = { at, pages, notion }`。失败不归档、不写记录。
  - `POST tickets/unarchive` `{ ticket_id }` → `workspaceRegistry.unarchiveSession` + `archived` 移入 `restored[]`（Notion 页保留不删）。从别处归档、工单没记录的会话也能恢复。
- **`Ticket.archived?` / `Ticket.restored?`**（`src/core/model.ts`）：JSON 列里的可选键，不改 schema 版本；老数据无此键即「未归档」。恢复时 `archived` 挪到 `restored` 末尾并记 `restoredAt`——Notion URL 不丢，「曾经归档过」可追溯。
- **`ArchivedSessionGate` 的坑与修法**（`Sessions.ensure`，`src/app/sessions.ts`）：DSH 的 `ArchivedSessionGate` 规定已归档会话（含子代理后代）在恢复前不得跑模型步，迟到的唤醒会以 blocked 结束且不发请求——所以归档过的 failed 工单被 retry / 新输入唤醒时会卡死，而且会话还藏着（这个缺口在 `workspaces` 归档工具下本来就在）。现在 `ensure` 复用 `worker-*` 会话前先查**宿主的** `archivedSessionIds`，在集合里就先 `unarchiveSession`，再清 `archived` → `restored`。**主会话不自动恢复**（那是人的明确意图），只 `logger.warn`。判定以宿主归档集为准，不以 `ticket.archived` 为准。M5 的 `close()` 不动：关闭既不归档也不恢复。
- **任务条**（`src/client/dock.tsx`）：`⋯` 改成真菜单（`role="menu"`：打开时焦点落在第一项，↑↓ 在条目间移动并环绕，Enter 选中，Esc 关闭并把焦点还回按钮，外点关闭）：「关闭工单…」（`aria-haspopup="dialog"`，打开的仍是 0.2.24 那个对话框，一字未改）+「归档执行器会话到 Notion」（不可用时灰掉，`title` 写明原因：执行器在跑 / 这一轮没结束 / 没有会话 / 找不到技能 / ntn 没装 / ntn 未登录）；已归档或已隐藏的卡显示「取消归档（恢复会话显示）」。归档对话框两段式：预览（每张工单的页数、字节、warnings；凭据命中时只有「关闭」）→ 确认（token）→ 结果（每页的 Notion 链接 / 门控行号 / 失败原因）。关闭对话框里对可归档的工单多一个勾选「同时归档执行器会话到 Notion」：勾上后先走归档的预览与确认，**全部页成功才关单**；门控拦下时可「返回」或「仅关闭工单」。归档成功的卡显示「已归档到 Notion」+ 每页链接（新标签页、`noopener noreferrer`）。`TaskView` 新增可选键 `canArchive` / `archived` / `hidden`，只在对应情形出现。
- **配置** `notionSkillDir`（`src/deployment.ts`）：技能目录，绝对路径；留空读 `~/.agents/skills/notion-current-session`。
- **`CliError` 多一个可选 `stdout`**（`src/infra/commands.ts`）：技能脚本把阻断原因打在 stdout 上，之前失败时会丢。
- **中英同步**：新增 `dock.*` / `archiveProblem.*` 53 个键 + `USER_ERRORS` 9 个 `archive*` code（`tests/locales.spec.ts` 校验占位符一致）；`dock.closeTicket`（原 `⋯` 的标签）随菜单不再使用，删去。
- 测试：`tests/archive.spec.ts` 36 例——H1 与元信息、按字节截断、按轮拆页、zstd 直读与首行核对、凭据扫描与脚本同口径（含 Unicode 边界）、预览即停且 `session_push.py` 未被调用、exit 4 → `failed-gated` 且 `archiveSession` 未被调用、多页第 2 页失败 → 第 1 页保留整批失败不归档、全部成功 → 归档 + `archived`、live / 未结束 / 没有会话 / 主会话被拒、unavailable 不自动登录、unarchive、预览过期；`tests/dock.spec.tsx` +10（菜单与键盘、灰掉的原因、归档两段式、门控与失败、关闭对话框的勾选、卡片链接与取消归档）；`tests/runtime.spec.ts` +2（gate 修复：worker 恢复并留痕、未归档不多调、主会话不恢复只 warn）；`tests/deployment.spec.ts` +1。全量 68 文件 / 1358 例。
- 边界：transcript 只读；不把 ntn token、凭据、内网地址写进任何会提交的文件（测试里的 key 形状与内网 IP 都是运行时拼出来的）；测试不调真实 Notion API（`Commands` 全程是 spy）；没有在 worktree 里跑过真实的 `session_push.py`。

## 0.2.24 — 2026-11-30

做完的工单有了正式的出口。此前 `dismiss()` 对一切未结束工单一律 `end(id, 'human', 'stopped', …, 'dismissed')`：worker 已报 `ready`、等人验收的工单被「清除」后，审计上写着「人工停止」。而 `dismissed` 的语义是「这条记录不该存在」，会连历史一起藏。`Tickets.end()` 才是正规出口，`TicketOutcome` 本来就有 `'completed'`，但它有副作用——`letGo()` 丢弃 worker 没读的消息、清 `attention` / `delivery`——所以「做完了」该走 end，而批量关之前必须让人看见会丢什么。

- **`Tickets.close(ticketId, outcome, reason?)`**（`src/core/tickets.ts`）：复用 `end(ticketId, 'human', outcome, now, reason)`，**不设 `dismissed`**；`outcome` 取 `CloseOutcome = 'completed' | 'dropped' | 'stopped'`（`merged` / `closed` 是线程关闭的事实，不是人说了算的）。已结束的工单原样不动。`Engine.closeTicket` 同时进 `EngineForMainSession` 与 `EngineForPeople`。
- **修正 `dismiss()`**：对最新 report 为 `ready` 的未结束工单改记 `outcome: 'completed'`，其余仍是 `'stopped'`；`reason` 仍是 `'dismissed'`，历史照旧保留。
- **主会话工具 `orchestrator_ticket_close`**（`src/app/tools/main.ts`）：参数 `ticket_id` + `outcome`（枚举），描述写明三种 outcome 的适用场景；返回会报「它的 worker 有 N 条消息没收到、已丢弃」，对已结束的工单则说「已按 X 结束、未改动」。`orchestrator_ticket_dismiss` 的描述指向它，免得主会话把「做完了」又拿去清除。
- **HTTP**（`src/app/http.ts`，契约在 `src/app/api.ts`）：
  - `POST tickets/close` `{ ticket_id, outcome, reason? }` → `{ closed, outcome, unreadDropped }`。对已结束的工单返回 `closed: false` 和它真正的 outcome（可能是 `merged`），不谎报。
  - `POST tickets/close/preview` `{ buckets }` → `{ token, outcome, tickets: [{ id, title, bucket, progress?, unread }], unreadWillDrop }`。服务端固定映射：`review → completed`，`queued | idle → dropped`；`failed` / `answer` / `running` 返回 **400 并说明原因**（这三组逐张判断，不批量）；两组 outcome 不同（如 `review` + `idle`）也 400。`unread` 来自 `ticket.undelivered.length`，正是 `end()` 会丢的那批。preview 接受 bucket 数组是因为 dock 把排队中 + 等待新触发合成一个「其他」组、共用一个标题。
  - `POST tickets/close/confirm` `{ token }` → `{ outcome, closed[], skipped[], unreadDropped }`。token 随机 32 位 hex、**5 分钟过期、只能用一次**、绑定预览列出的精确 id 集合；confirm **只关这些**，期间已结束的（`reason: 'ended'`）或已离开该分组的（`'moved'`，比如 idle 工单刚被触发开始跑）跳过并在响应里报告。请求体 `.strict()`，往里塞 `ticket_ids` 直接 400。
- **任务条**（`src/client/dock.tsx`）：每张卡一个「⋯」→ `Modal`（`SegmentedControl` 三选一，默认按分组：待你审阅→已完成，排队 / 等待→无需处理，其余→人工停止；可选原因；确定 / 取消）。「待你审阅」组标题右侧是「全部标记完成」，「其他」组是「全部关闭（无需处理）」——点击先预览（列出每张工单 + 各自未读数，总数 >0 时警示），确认才发 confirm。需处理 / 等你回答 / 执行中三组**没有**批量入口，也不新增重试（重试留在画布）。「查看报告」和「⋯」是两个独立控件。`aria-label` 走 locales；`Modal` 自带焦点进入 / Esc 关闭 / 焦点还回原按钮。没勾选工单时，提示显示在标题行。
- **中英同步**：新增 `dock.close*` / `dock.closed*` 共 24 个键；`tests/locales.spec.ts` 校验占位符一致。
- **没动 `client.css`**：复用 `Modal` / `Button` / `SegmentedControl` / `Tag` / `KeyValues`，组标题行与预览列表用少量内联 style（沿用 M4 的先例）。
- 已知限制：单张关闭的对话框只能给通用提示「worker 还没读到的消息会被丢弃」，具体数字要等响应（`unreadDropped`）才知道——`TaskView` 没带 `undelivered` 数，本版不改 `GET tasks` 的契约。
- **主会话工具的字符预算**（`tests/model-surface.spec.ts`）：60,500 → 60,800。新工具的固定成本 ≈320（name 25 + 参数 JSON 252 + 包装 40），加它之前的剩余额度只有 ≈331——描述写成 0 字都顶格，所以这次提额走的是棘轮自己注释里立的规矩（"a capability the model cannot reach otherwise"）：没有 `orchestrator_ticket_close`，主会话只能用 `dismiss` 把做完工单记成「人工停止」。核实过表面没有别的增长：与 base 逐一对比，只多了这一个工具（描述 227 字符），且只有 `orchestrator_ticket_dismiss` 的描述变长（99 → 144，指向 `close` 的那句话）；prompts / skills / 其余描述一字未动。worker 预算 40,500 不变。

## 0.2.23 — 2026-11-30

任务条按**谁在等什么**分组。截图里 40 张工单混作一列：至少 7 张进度 100%（8/8、9/9、10/10、7/7）的工单和「等待新触发」排在一起，看不出哪些要人动手。原因不是没分类，而是 `ticketStage()` 只有 4 种粗粒度 stage，旧排序把所有 `person` 混成第一档——worker 报 `ready` 之后「等人审阅」和「执行器在回合里问你一个问题」挤在一处。

- **分组是展示层映射，不改 `TicketStage`**（engine / executor 共用）。`src/app/views/tasks.ts` 新增纯函数 `ticketBucket(task)` 与 `TaskBucket` 类型，第一条命中者胜：`failed`（person + failed / blocked / delivery，需处理）→ `answer`（person + answer，等你回答）→ `review`（person + review，worker 已报 ready、待你审阅）→ `running`（working 且非 queued）→ `queued`（working + queued）→ `idle`。`review` 与 `answer` 必须分开：前者是 worker 收工等人验收（`src/core/stage.ts:15` 的设计，不是 bug），后者是 worker 还在回合里问人。
- **`GET tasks`**：每张 `TaskView` 多一个 `bucket`，顶层多一个 `buckets: Record<TaskBucket, number>`（六个分组都计，空组为 0，加起来等于 `total`）。列表排序改为按分组 failed → answer → review → running → queued → idle（原 `taskRank` 把 running 排最前），同组内仍是最新在前。`running` / `awaiting` / `queued` 三个旧计数的语义不变。
- **任务条（`src/client/dock.tsx`）**：按分组渲染，每组一行标题「<分组名> (N)」。排队中和等待新触发合成「其他」，默认折叠，折叠与否以 `dsh-superagent.dock.folded` 记在 localStorage。任一组都可折叠，但**只有「其他」被记住**：需处理 / 等你回答 / 待你审阅 / 执行中某一组收起来只管本次挂载，刷新或再次打开会话就重新展开，免得之后才来的工单被一次旧操作长期藏住。折叠的组不列卡、也不占 `DOCK_TASKS=12` 的名额；展开的组按顺序共享名额，每组至少露出第一张，所以展开一组总看得到东西。每组标题计的是该组总数，「还有 N 个」这个无信息的计数随之去掉。bucket 不在四组之内的工单一律归「其他」，不会冒出一个没有名字的组。
- **「待你审阅」先看报告再决定**：该组每张卡唯一的动作是「查看报告」，打开那张工单的执行器会话（复用 `openSession(task.sessionId)`，与原「执行器会话」链接同一去处，所以不另画第二条）。任务条**不提供**一键接受 / 关闭——那是下一版的 `orchestrator_ticket_close`。
- 中英文案同步：新增 `bucket.*` 六个分组名，以及 `dock.other` / `dock.fold` / `dock.unfold` / `dock.viewReport`；删掉不再使用的 `dock.omitted`。
- 已知限制：分组标题跨列占位用的是内联样式（`client.css` 不在本版范围内），没有吸顶；工单多时在 264px 的列表里滚动，组标题会随卡片滚走。
- **连带变化（`canvas.tsx` 未改）**：画布的「勾选一张待你处理的工单」取的是列表里第一张 `person` 工单，列表改序后它现在按 需处理 → 等你回答 → 待你审阅 的优先级取（同组内最新在前），不再是最晚更新的那张。这是共享同一份 `GET tasks` 顺序的结果；要改成显式按 bucket 取，得动 `canvas.tsx`，留作后续。
- 单测：`tasks.spec` +1（`ticketBucket` 六组各一条、`buckets` 与列表一致、`GET tasks` 路由返回 `buckets`、新排序）、`dock.spec` +3（分组标题与折叠记忆 / 名额分配的纯函数，含 bucket 不认识的工单归「其他」/ 「待你审阅」的卡只有「查看报告」且无关闭按钮）；`canvas.spec`、`client.spec`、`installed-bundle.spec` 与 `panel-server` 夹具补上 `bucket` / `buckets`。变基到 0.2.22 后全量 67 文件 / 1291 用例全过。`lib/` 在变基后的树上重建并一并提交。

## 0.2.22 — 2026-11-30

主会话开的 tower 子任务在画布上看不出来——现在能看了。

- **读 tower 自己的计划**：`src/app/tower.ts` 读工作区里的 `.tower/comms/state.json`（相对主会话的 `cwd`），把 `missions` 映射成画布卡片所需的数据：标题、状态、类型、分支、负责人、清单完成度 `done/total`、阻塞数，并用 `roster` 把 mission 关联到它的 worker 会话。
- **接进 `GET tasks`**：多一个可选字段 `tower: { workspace, missions[] }`。读不到（没装 tower、没跑过、文件损坏、没有 cwd）就是**没有这个字段**，工单列表照常返回——画布不会因为 tower 而 500。
- **画布新增「Tower 任务」分组**：每张卡显示 mission 标题、状态、`清单 x/y`、分支/负责人、阻塞数；有关联会话的给「打开会话」按钮；阻塞的任务红点、在跑的转圈、完成/合并的实心点。
- 单测：`tests/tower.spec.ts`（4 条：进度与会话关联、无 worker 的 mission 仍显示、非 tower 文件/坏 JSON/无 cwd 都读成 undefined、路径与 workspace）；`tasks.spec` 加"路由合并 tower + 读失败不影响工单"；`canvas.spec` 加渲染断言。**变异验证**：让"还没有 worker 的 mission"被过滤掉，3 条用例必红，恢复后全绿。

## 0.2.21 — 2026-11-30

执行器模型的服务商下拉里只剩 `deepseek-account` 的问题。

- **原因不是缺数据**：字段本来就取 DSH 自己的 `sessionController.modelCatalog()`（`GET models`），实测该机返回 **6 个**服务商（deepseek-account 2 个模型、kimi 3、stepx-chat 1、magpie 10、magpie-responses 3、magpie-anthropic 7）。问题在控件用了 `<input list>` + `<datalist>`——浏览器会按输入框里已有的文字过滤候选，框里写着 `deepseek-account`，下拉就只剩它。
- **服务商 / 模型 / 推理强度改成真正的 `<select>`**：服务商列出目录里的**全部** provider（`routableProviders` 里的排前面，其余按名字），模型跟随所选服务商，强度跟随所选模型。
- 切换服务商时清空模型与强度（模型 id 只在服务商内有意义）。
- 目录里没有的值（老配置手填的）不会被吞掉：追加一条标注「不在 DSH 目录中」的选项。
- `failures` 非空时提示哪些服务商目录读取失败。
- 测试：fixture 改成两个服务商；`panel-settings.spec` 新增「列出全部服务商、可路由优先、模型跟随服务商、切换服务商清空模型」用例，并已验证把目录截断成第一个时该用例**必红**。全量 1281 通过。

## 0.2.20 — 2026-11-28

侧栏不再列出执行器会话之后，画布接住侧栏那一行独有的两个信息：**回合已结束但没人看**，与**执行器在等你的审批/回答**。两者不同源，因为宿主把它们放在不同的地方。

- **取证**（DSH 0.2.2-rc.5，只读 `app.asar` 里的源码）：侧栏的 `status.completionUnread` 是 **Web 客户端自己记的**——`UiSession.completionUnread` 在 `api-session/status` 从 running 变 stopped、且该会话不在主视图时记一笔，打开它或它再次开跑即清除；"主视图"是 `SessionRetainInfo`（"Local ownership counts … never persisted"）。宿主没有任何已读/未读接口，`AgentStatus` 只有 `idle | running`，所以后端说不了"没人看"。`pendingInteraction` 在宿主侧有对应事实：会话事件 `approval/asked` → `approval/decided`（按 `id` 配对），以及 `userQuestions` 会话投影（`questions.active`，含 approval / plan-review / question 三种 intent）。`TaskView` 此前两者都没有：`stage: 'person'` 说的是**工单**在等人，执行器会话里卡着一个审批时工单仍是 `working` + `live: true`。
- **未读：与侧栏同源，后端不加字段。** 画布订阅宿主前端的 `uiSession.sessionStatus`——侧栏读的就是这份快照——按 `task.sessionId` 读它的 `completionUnread`。"打开那个会话 = 已读"由宿主自己维护：插件不保存任何已读状态，也不新增接口。该服务的包不在插件依赖里，所以句柄用 cordis 的服务名查找（`ctx.get('uiSession')`）拿到，无类型，每个字段在运行时收窄，不用 `any`。
- **拿不到就不显示。** 服务不存在、不是带 `subscribe` / `getSnapshot` 的对象、订阅不上、快照不是 Map、没有该会话的条目、字段不是 `true`——角标一律不画，不抛错，不影响画板轮询。宿主升级改了内部形状时，结果是角标安静地消失。
- **等你处理：`GET tasks` 新增 `waiting`**（只在为真时出现）：执行器会话在回合里等人——自己发起的审批没人裁决、`ask_user_question` 正在问、或问过的问题仍可回答。来自会话日志与宿主的 `userQuestions` 投影；没有该投影的宿主上，前两种照样成立。
- **画布**：
  - 执行器卡：`completionUnread` → 「已完成 · 未读」角标；`waiting` → 「等你处理」角标（运行中也显示，因为等人的执行器本来就还在回合里）；两者都没有的卡保持原样。卡片左边框随最强的角标着色，缩小时也看得见。
  - 底部 bar：在「需要你处理」旁加「已隐藏 N 个执行器会话」（N = 有 worker 会话的工单数），点一下把平面移到第一张执行器卡；小地图的点击改用同一个 `centerOn`。
- 单测：`canvas.spec` +5（等你处理角标 / 未读角标随宿主快照出现与消失、只订阅一次并在卸载时退订 / 无服务与各种坏形状下不画不抛 / 纯函数）、`runtime.spec` +1（`waiting` 的三种来源与投影读不到时的退路）、`tasks.spec` +1。全量 1280 通过（基线 1273）。

## 0.2.19 — 2026-11-28

工具级进度在**真实隔离实例**里跑通了，并补上一个"永远挂着"的边界。

- **实机验收通过**：worker 连续调 bash 期间采样 `GET tasks` 得到 `tool: "bash"`；worker 派子 agent 期间 `children` 长度 = 1。两处都是 0.2.17 / 0.2.14 的验收点，此前因为采样窗口错过工具调用而误判为"没生效"。
- **新增对账**：`tool/result` 丢失（会话被打断、调用超时）会让卡片永远显示"正在跑 X"。现在 `step/end` 与 `turn/end` 都会清掉该会话的运行中记录——一个 step 或一个 turn 不可能在调用仍在飞行时结束。
- 单测：`runtime.spec` 新增"调用没有 result，靠 step/end 清空"与"turn/end 清空"两条。全量 1273 通过。

## 0.2.18 — 2026-11-27

画布连线重做：不再是一把压在卡片上的扇子。

- **问题**（来自实际使用截图）：6 张工单时，主会话到每张工单、每张工单到执行器的连线是三次贝塞尔扇形，彼此交叉并**压在卡片文字上**；每条 run 边各带一个「执行」标签，缝隙里堆了 6 个同样的字。
- **改法**：
  1. 折线 + **共享干线**：从卡片面向目标的那条边出发，水平走到两列缝隙的中线，圆角转弯，再垂直走到目标卡片中心高度，最后水平进入目标卡。同一张卡出发的所有边共用同一个 trunk x，于是读起来是一根总线加短支线；源与目标高度相同时直接一条水平线。
  2. **层级**：线放到卡片下面（`.dt-canvas-edges` z-index 0，`.dt-canvas-lane` z-index 1），文字不再被划。
  3. **标签**：dispatch 不再带标签（图例已说明）；run 标签只画一次，放在干线右侧并加 3px 描边衬底。
- 单测：新增几何用例——折线端点确实落在卡片边缘、所有 run 边共用 `x=840` 干线、对齐时退化为直线、dispatch 无标签、run 标签恰好 1 个。全量 1272 通过。

## 0.2.17 — 2026-11-27

工具级进度在真实宿主里**一直没生效**，这次改到真正可靠的事件源上。

- **根因**：`tools/execute` 是在**带作用域的 carrier** 上派发的（`scopeTarget(tools, exec.agent)`），宿主级 `ctx.on('tools/execute', …)` 监听收不到它。实测：worker 在 11:15:02 连续调 `bash`，而 `GET tasks` 的 `tool` 在 30 次采样（15 秒）里**全为空**。
- **改法**：改从会话日志的 `session/event` 读——`tool/call` 带 `data.name` 与毫秒 `time`，`tool/result` 结束一次调用。这条通道对 worker 本来就是通的（任务卡上的 `2/7` 待办进度就来自它）。同一 step 可能并行多个调用、而 `tool/result` 不带 callId，所以按**计数**判断"是否还在干活"。
- 已被证明不生效的 `tools/execute` 监听删除，避免以后有人以为它在工作。
- 单测：新增用例按生产日志的真实形状发事件（call → 有值；并行 call + result → 仍报最后一个；全部 result → 清空）。全量 1269 通过。

## 0.2.16 — 2026-11-27

测试从 6 个红变成**全绿**，而最后 5 个红是产品里的一处浪费。

- **修复：启动器白等 20 秒。**（`scripts/dsh-superagent` 不在发布包里，它是仓库里的运维脚本，所以这条只影响从检出直接跑服务的人。） `scripts/dsh-superagent start` 即使已经拿到显式 `--url`，仍会去最新日志里找 `dsh web: <url>`，最长等 20 秒才进入健康检查。对"服务本来就跑在别处/由别人启动"的场景，这段等待永远等不到，只是拖慢启动（测试里直接表现为 5 个超时）。现在显式给了 URL 就跳过日志探测。
- **修复：`dispose()` 没清派生缓存。** 见过的会话集合与"正在跑的工具"表会越过一次 release 存活，热重载后会报告已经不属于它的东西。
- **修正一条过期断言**：`resolveDeployment` 早已改成"没配仓库就返回空仓库、由 GitHub Source 自己报 `repositoryUnset`"，测试仍在断言必然抛错。
- 合计：**66 个测试文件 / 1269 项全部通过**（此前 6 红）。

## 0.2.15 — 2026-11-27

任务条不再对已经勾选的工单重复喊"勾选一张工单"。

- 勾选一张工单后，底部会出现"关于「…」"的目标行，此时那句提示已经没有信息量；现在它随勾选消失，取消勾选再回来。
- 顺带修正一条既有测试：它原本断言"勾选后提示仍显示"，那是旧行为。
- 全量 1263 通过 / 6 个既有环境噪声。

## 0.2.14 — 2026-11-27

子会话挂到"长出它的那张卡"下面。

- 上一版只画主会话的子会话，但**主会话自己派不出子会话**（它只有编排工具），所以那个分组在真实使用里几乎总是空的。真正会长子会话的是**执行器**：它可以 `subagent`，tower 模式也会给它子 agent。
- 现在 `children` 每一项都带 `parentId`：主会话的子会话仍画成「其他子会话 · N」分组；某个执行器的子会话则画在**那张执行器卡内部**（虚线缩进列表，带状态点、标题、来源），归属一眼可见。
- 单测：`runtime.spec` 覆盖"执行器的子会话也在列表里、且 parentId 指向执行器"；`canvas.spec` 覆盖"分组只数主会话的子会话""子会话出现在长出它的那张卡里"。全量 1263 通过 / 6 个既有环境噪声。

## 0.2.13 — 2026-11-27

实测（隔离实例 + 真实模型 + 真跑一次工单）抓出并修掉两处，都是"看起来正常、实际干不了活"的那种。

- **修复：worker 又只剩几个工具了（我 0.2.12 引入的）。** `tower_*` 是全局工具，它们让 `restrict()` 的白名单**非空**，于是"空名单就下手"的保护被绕过，`restrict({allow: ['tower_activate']})` 成功执行并把继承来的 bash/read/write 全藏了——worker 只剩 6 个 `orchestrator_*` 加一个 `tower_activate`，而它会照常"汇报已执行"。现在只有当白名单里**仍包含核心工作工具**（read/write/edit/bash/grep）时才会应用限制，否则只留按名字拒绝的守卫。
- **修复：工单目录是空仓库，需要底座 commit 的工具用不了。** 建工单目录后若它还不是 git 仓库，就用一个临时身份 `git init` 并留一个空提交；已经是仓库的原样不动，没有 git 的宿主保持普通目录、不影响开单。依据是 tower 的原话：`the repository has no commits yet — create an initial commit first`。
- **实机验证**（隔离 home，模型真跑）：worker 25 个工具（bash/read/write 齐）→ `bash -c "echo shell-ok && pwd"` 退出码 0 → 调 `tower_activate` 返回 `Tower mode: ON (base main, checkout main)` 且工作目录出现 `.git` + `.tower/` → 激活后 schema 动态长出 13 个 tower 工具（`tower_status`/`tower_inbox` 已实调成功）。
- 单测：`environment.spec` 新增两条（空目录播种后一个提交、二次播种不变、已有仓原样保留）；全量 1262 通过 / 6 个既有环境噪声。

## 0.2.12 — 2026-11-26

画布上能看见主会话自己开出来的子会话了，而且和工单执行器分得清。

- **两类节点**：「执行器」这一列现在画两批卡片——工单执行器（实线边框、`running` 图标）和**其他子会话**（虚线边框、`user` 图标，另有分组标题「其他子会话 · N」）。子会话卡显示标题、来源（`子 agent`，未知来源原样显示宿主给的值）以及它在跑还是在等，也可以直接「在对话中打开」。
- **数据来源**：`GET tasks` 多一个 `children` 字段——主会话的子会话（`parentSession` 等于主会话），按"在跑优先、再按 id"排序。工单执行器是工单自己的顶层会话，不会被算进这批。
- 采集方式值得记一笔：没有依赖 `agents.list()`（在插件的宿主上下文里拿不到），而是用插件自己在 `agent/created` 里见过的会话集合。代价是**只覆盖本进程加载过的会话**——重启前开过、之后没再打开的子会话不会出现。
- 单测：`runtime.spec` 覆盖「只报主会话的子会话、别家的不报、工单执行器不算」；`tasks.spec` 覆盖视图与路由字段；`canvas.spec` 覆盖两类卡片并存、分组计数、无标题子会话、未知来源原样显示。全量 1260 通过 / 6 个既有环境噪声。

## 0.2.11 — 2026-11-26

看得到执行器"此刻在做什么"，而不是只等它汇报。

- **工具级进度**：宿主监听 DSH 的 `tools/execute`（waterfall 事件），把"哪个会话在跑哪个工具、什么时候开始的"记成一棵只在内存里的表；`GET tasks` 里每张工单多一个 `tool: { name, since }`，主会话自己也有 `masterTool`。
- **任务条与画布显示它**：任务条卡片一行「正在读文件 / 正在跑命令 / 正在看图…」，画布的执行器卡和主会话卡同理。认识的工具用中文短语（读文件、写文件、改文件、搜文件、搜内容、跑命令、看后台输出、查网页、载入技能、整理待办、派子 agent…），不认识的原样显示宿主给的工具名，不会因为新工具而空白。
- 一处实现细节值得记：`tools/execute` 是 waterfall，处理器必须把调用继续下去（`next()`），且在 `finally` 里**不能** `return`——那会把工具的返回结果吞掉。这条在实现时就踩到过，类型检查当场报错。
- 单测：`tests/tasks.spec.ts` 覆盖 `tool`/`masterTool` 与路由接线；`tests/dock.spec.tsx`、`tests/canvas.spec.tsx` 覆盖两处渲染（含"不认识的工具原样显示"和"缩放工具栏的 `.dt-canvas-tool` 不受影响"）。全量 1257 通过 / 6 个既有环境噪声。

## 0.2.10 — 2026-11-26

在 DSH `0.2.2-rc.5` 上执行器**干不了活**的根因找到了，并且画布发的文件现在真的能被打开。

- **修复：执行器（worker）拿不到任何工具。** 根因在我们自己的 `workOnly()`：它用 `scopeParentOf(agent)` 取允许的工具名，rc.5 里这个查找返回空，于是把一个**空的 allow-list** 交给 `tools.restrict()`——而空的 allow-list 不是"不限制"，是"把继承来的工具全藏起来"。执行器因此只剩插件自己的 `orchestrator_*`，读不了文件、跑不了命令。
  - 现在按 rc.5 的真实语义算白名单：`restrict` 只过滤**继承**的工具，会话自身作用域（预设挂载的）工具是豁免的、且**点名会报错**；所以先读父作用域、再读会话自身，两级都为空时**不下空名单**，改用按名字拒绝的守卫兜底。
  - 实测（隔离实例 + 真实模型）：worker 的 `bash` 跑出 `final-check` / `fix-verified`，退出码 0；schema 里 32 个名字，其中 `WORK_TOOLS` 的 18 个可调用，越界调用被拒并给出原因（`wait_agent` 实测：`An executor Session works with its ticket's tools only, not "wait_agent"`）。
- **修复：工单永远停在 `working`、worker 起不来或结束不了。** rc.5 把 `subagents` 服务换成了基于 projection/lifecycle 的新实现，我们依赖的 `waitForChildren` / `listChildren` / `drainChildren` 三个方法都不存在，于是收尾时抛 `TypeError: subagents.waitForChildren is not a function`（更早还表现为 `AggregateError: Stopping the background work ... failed`）。三者改为**可选**：宿主没有就视为没有子 agent 后台工作要等，工单正常收尾。
- **修复：工单结束后没有收回执行器工具。** 上一版把 `tools.guard()` 的返回值（注销器）当成检查函数再调用了一次，导致"工单已结束"的拒绝在兜底路径里恒为放行；现在把检查函数单独抽出，两处共用。
- **画布发的文件现在真的能被打开**：上传 → 路径随消息 → 主会话开单时把路径带给执行器 → 执行器 `read_image` 读取。实测让 worker 打开我上传的一张画布截图，它准确说出「主会话 / 任务 / 执行器」三列、图例文字与卡片内容。**注意链路是"文件 → 工单 → 执行器"**：主会话本身没有 `read`/`read_image`（它只有编排工具，这是设计如此），所以不勾选工单直接发给主会话的文件，主会话也读不了，只有它开出的工单能让执行器读。
- 单测：`runtime.spec.ts` 91 项全绿（含执行器/子 agent 的工具收窄、工单结束后的拒绝）；全量 1255 通过 / 6 个既有环境噪声（本机无 tmux ×5、一个 setup 断言）。

## 0.2.9 — 2026-11-25

在真正登录的页面里（另起的隔离实例，不碰你自己的实例）测出来的问题，以及画布发文件。

- **修复：主会话空闲时，画布/任务条提的问题永远没人回。** relay 一直用 `steer` 投递，而 `steer` 只把消息送进**正在跑的那一轮**，空闲会话不会被唤醒——于是消息排在队列里，`relay` 健康项还显示 `ready`，界面上看不出异常。实测：同一句话，`steer` 模式下 25 分钟没有任何反应；改成按会话状态选择后（空闲用 `followup`、运行中用 `steer`），5 秒内就开了一轮并回答。这个问题从 0.2.6 就存在。
- **画布 Composer 可以直接发给主会话了**：不勾选工单时，消息经新增的 `POST session/say` 送达主会话，由它决定开不开工单；勾选时仍是就那张工单提问。占位符与说明文案随之改正（此前写着“可直接发送”但按钮是禁用的）。
- **画布 Composer 支持发文件**：`＋` 选文件、直接粘贴截图、把文件拖进卡片都可以。文件由新增的 `POST uploads` 写进状态目录（`asks/<日期>/`，单文件 12 MB、每条消息最多 8 个），再随消息把**绝对路径**交给主会话。宿主只接受自己写出的路径，浏览器无法让主会话去打开 `/etc/passwd`。文字文件用 `read`、图片用 `read_image` 打开。
- **仍然阻塞（不是本插件能单独修的）**：在 DSH `0.2.2-rc.5` 上，主会话和执行器 Session **都拿不到文件/命令工具**——主会话只有 `orchestrator_*`，执行器也只有 `orchestrator_*`（实测原文：“This worker Session exposes only the orchestrator_* tools… no bash, filesystem-read, or read_image”）。所以文件虽然传上去了、路径也送到了，目前**没有 Session 能打开它**；同理，工单里的执行器也做不了实际工作。已确认不是权限或路径问题，也不是 `workOnly` 白名单把它过滤掉（试过父/自身两处都查，工具依然不存在），指向插件里的 `dsh-agent-preset` 内层插件在 rc.5 上未挂载，正在另查。
- 单测：`tests/uploads.spec.ts`（文件名净化、落盘、拒绝非法体、路径白名单、保留期、三条路由）、`tests/canvas.spec.tsx` 增加附件与“不勾选也发”的用例；`queue/health/followups` 三个 spec 按新的投递通道更新。

## 0.2.8 — 2026-11-25

在 Harness Dev（`~/.dsh-dev`，另起的独立实例）上第一次对着**真实页面**测任务条与画布之后的修正版。0.2.6、0.2.7 的页面行为此前只在 jsdom 里验证过，下面这些都是在真实页面里才暴露的。

- **修复 0.2.7 的任务条「提问」完全失效**：点「提问」没有任何反应、没有提示。宿主给的 `useInput` 是一个 **React Hook**（`useInput(selector)`，rc.5 自带的输入栏就是 `useInput(s => s)`），0.2.7 却在点击处理器里无参调用它，React 抛出 `Invalid hook call`（压缩后是 error #321），`ask` 在得出结果前被打断：既不发送，也不清空，也不提示。现在在组件体里以选择器形式调用，每次输入框变化都会重渲染，发问时读到的是当次渲染的最新状态。**0.2.7 的这一功能不可用，请升级。**
- **为什么测试没抓到**：测试里 `useInput` 的替身是一个普通函数，在哪里调用都不会出错。现在的替身（`tests/fixtures/panel.tsx` 的 `composerHook`）内部调用真实的 React Hook，在事件处理器里调用会像宿主一样抛 `Invalid hook call`；把旧写法放回去，6 个用例当场变红。`tests/installed-bundle.spec.tsx`（加载 profile 里实际安装的 `lib/client.js`）对 0.2.7 的失败也因此能复现。
- **画布第三列被挤出视口**：适配只量了卡片，空的泳道（还没有工单分到执行器时）不在范围里，三列的总宽超过视口也不会缩小。现在泳道作为画布的骨架一起量，并以它为适配范围。
- **图例盖住「主会话」泳道标题**：适配会把图例占的上边留出来（`fitView` 新增 `reserve` 参数，读图例底边）。
- **主会话卡片无条件带选中描边，小地图里是个黑块**：现在只有被勾选的工单才算选中；小地图画出泳道作底、卡片在上。
- **任务条头部**：计数现在紧跟标题（0.2.7 加提示语时把它挤到了句尾，成了一个没有标签的数字）；工单少时卡片撑满整行（`auto-fill` → `auto-fit`）。
- **画布的问答列表停在最旧的一条**，最新的回答被卡片底部盖住。现在新回答到达时列表跟到底部；你往上翻着看旧的时不会被拽回去。列表项的 key 也改成按整段对话里的位置，不再随「只取最近 4 条」而每次新增都变。
- 仍未做：任务条里的卡片会因执行器开始/结束而重排；画布上的相对时间不随时间刷新；「勾选一张待你处理的工单」在已勾选后仍显示。

## 0.2.7 — 2026-11-25

一次独立的 UI/UX 评审（读代码，未看运行中的页面）之后的修正版。没有新功能。

- **任务条不再可能覆盖你没发出去的话**：此前它靠槽位传入的输入框快照判断「输入框是否为空」，而那份快照是否随每次击键更新由宿主决定——如果是旧的，你正在写的话会被问题盖掉。现在优先用槽位提供的实时钩子 `useInput` 读，并且**读不到输入框状态时一律不发**（回一句说明），因为未知的输入框里可能有你的草稿。输入框在处理你输入的斜杠命令时也不发（此前会被说成「正在发送」）。
- **画布上的工单不再被截到 12 张**：此前宿主对任务条和画布都用同一个上限，第 13 张起在画布上直接看不见、也不提示。现在宿主返回全部未结束工单，由任务条自己只列前 12 张并计数「还有 N 个」。
- **提问连线画反了**：任务在中间一列、Composer 在左边，线却从任务的右缘出发再绕回来，穿过任务列。现在从面向目标的那条边出发。顺带修了 `edgePath` 里方向参数正负号语义自相矛盾的问题，以及两张卡贴得很近时控制点落到卡片外面的问题。
- **画布上的列表能滚动**：问答列表和输入框上的滚轮此前一律被拿去平移画布，最新的回答沉在列表下面看不到。现在这些地方各滚各的，⌘/Ctrl + 滚轮仍然是缩放。
- **打开画布时不再只对着空骨架适配**：此前只适配一次（那时还没有工单），真实工单到达后下面和右边的列跑到屏幕外。现在卡片增多时会重新适配，直到你手动平移或缩放过为止。
- 小处：拖动卡片时切走窗口不再让拖动「粘住」；卡片标题可以用键盘够到；没勾选工单时按 Enter 会提示「先勾选一张工单」；任务条在勾选前就说明勾选的用途，提交后有确认提示；英文文案统一用插件既有的 "Executor" 而不是 "Worker"。
- 仍未做（评审提出、留待有真实页面可看时再定）：图例遮住左上角的卡片标题；任务条里的卡片会因执行器开始/结束而重排；画布相对时间不随时间刷新。

## 0.2.6 — 2026-11-24

- **任务列表与任务画布**：主会话现在有两个看任务的地方，都不经过桌面 UI 自动化。
  - **输入框上方的任务条（dock）**：挂在 `conversation.input.dock` 槽位（DSH `0.2.2-rc.5` 起由 `dsh-client-ui-conversation` 声明），只在主会话里出现。列出每张未结束工单的阶段、进度和执行器是否在跑，可收起成一颗带计数的药丸并记住收起状态，没有未结束工单时不渲染。
  - **任务画布**：侧栏独立入口「Superagent 画布」。主会话、任务、执行器三列卡片，可拖动空白处平移、⌘/Ctrl + 滚轮缩放、拖动卡片标题移动位置（记在本地），主会话 → 工单、工单 → 执行器用实线箭头相连，右下小地图、左上图例、底部状态栏。
  - **勾选任务后向主会话提问**：勾选一张工单，画布上的 Composer 或任务条里的提问框就能就它提问。画布走新路由 `POST tasks/:id/ask`，由宿主经 `Effects` 的 relay 送达主会话（有序、重试、每个 `requestId` 至多一次）；任务条则把问题写进输入框并像点「发送」一样提交，输入框里有未发送的草稿、附件或正在发送时一律不写。
  - 问题带一行 `[ticket <id> · <title>]`，主会话提示词据此识别「这是关于该工单的提问」，按工单记录回答，不开新单。
  - **进度口径**：worker 最近一次 `todo/write` 的 `已完成/总数` 与当前项；没有待办时显示最近一次汇报；等人处理时显示等人做什么。重启后待办要等 worker 下一次写入才有。
- 新增只读路由 `GET tasks`（任务条与画布共用的快照）与 `POST tasks/:id/ask`。
- 主会话提示词末尾重写为三句（原「不要等」「不要走桌面 UI」「不要自己做」三句合并进同一预算）：`masterPrompt` 仍 < 1400 字符。
- 单测：`tests/tasks.spec.ts`（排序、列表、ticket 行、待办与回复读取、两条路由）、`tests/dock.spec.tsx`、`tests/canvas.spec.tsx`、`tests/installed-bundle.spec.tsx`（加载 **profile 里实际安装的** `lib/client.js`，而不是源码）。
- 兼容：`dsh.client.inject` 增加 `@deepseek-ai/dsh-client-ui-conversation`。宿主半边在真实 DSH `0.2.2-rc.5` 上热重载后 `GET tasks` 返回 200；客户端半边在 jsdom 中对着已安装产物验证了加载、注册、渲染与提问请求——**真实页面里的视觉效果尚未人工确认**。

## 0.2.5 — 2026-11-18

- **主会话可以直接管理自己创建的子级工作区了**：新工具 `orchestrator_workspaces`（`op=list|archive|delete`），此前这类清理只能靠桌面 UI 自动化（osascript 盲点 DevTools 控制台粘 IIFE，实测把脚本粘进了别的会话和侧栏终端）。
  - `op=list`：只列本插件为工单执行器创建的工作区（路径里带 `.dsh-superagent/work/` 的那些），带对应 ticket、每个 Session 的归档状态和仍在运行的工作（`turn`/`job`/`subagent`/`schedule` 按族列出）。
  - `op=archive`：按 DSH 客户端的归档语义写同一份 durable archive set——会话离开分组视图、日志保留；仍在跑的 Session 默认报成 `blocked`，`stop_active=true` 才先停再归档。
  - `op=delete`：**默认不删**，只返回「按 confirm 会发生什么」；`confirm=true` 时也只删这条**工作区注册**（目录与全部 Session 日志都在），且只要有 Session 在跑、或有 Session 尚未归档就拒绝。
  - 越界保护：不是子级工作区的路径（操作者自己的工作区）一律 `notChildWorkspace` 拒绝，`confirm` 也不放行。
- 主会话提示词加一条硬规则：子级工作区只用这些工具管，**不要走桌面 UI**。
- 模型可见面预算（`tests/model-surface.spec.ts`）59_000 → 60_500，只因为多了这一个工具；worker 面不变。
- 单测：`tests/workspaces.spec.ts` 覆盖路径标记、分页列表、归档集、无活跃会话/未归档/未确认三类拒绝；`tests/tools.spec.ts` 覆盖工具层接线与「默认不删」。

## 0.2.4 — 2026-11-09

- **修复主会话仍能等待子 agent**：装了 Agent Teams 的 profile 把 `wait_agent`/`spawn_teammate`/`team_task_*` 注册在**会话自己的 scope**，而 `tools.restrict` 只过滤继承来的全局工具，白名单管不到它们——于是主会话拿到 `wait_agent` 后会阻塞（实测一次会话 17:11–17:22 连续 `wait_agent` 180s/240s）。
- 现在 guard 按名字拒绝会「等别的 agent」的工具：`wait_agent`、`subagent`、`subagent_fork`、`ralph`、`workflow`，并回一句「对方的报告会自己作为消息到达，结束本轮」。只派发/发消息的工具（`spawn_teammate`、`send_message`、`interrupt_agent`、`list_agents`、`team_task_*`）不受影响。
- 单测覆盖：主会话拒绝上述 5 个工具、放行派发类工具；worker 行为不变。

## 0.2.3 — 2026-11-09

- 主会话提示词增加一条硬规则：**不要在会话里等待或轮询**——开一张工单或一个后台任务，结束本轮，结果会以消息的形式回来触发下一次处理（I/O 多路复用的写法）。配合既定 preset（无 wait/poll 工具、前台命令 5 秒转后台、禁写文件），主会话只接请求与答问。

## 0.2.2 — 2026-11-09

- 修复「清除」在部分行不出现：工单列表行只有在传入 `onChanged` 时才渲染动作区，执行页的普通行（已结束/等待触发等）没传，所以看不到清除按钮。现在每行都传刷新回调，失败/阻塞/已结束工单都能直接清除。

## 0.2.1 — 2026-11-09

- **工单记录可以清除了**：新增「清除」动作（面板工单行与工单详情页），把失败/阻塞/已结束的工单从列表里移走；仍在运行的会先按「人停止」结束，记录保留在历史里、不删除数据。
- 新增 `POST tickets/:id/dismiss` 与主会话工具 `orchestrator_ticket_dismiss`，`Ticket.dismissed` 字段用于列表过滤（概览、工单列表）。
- 修复：来源为另一台设备时，模型配置错误造成的失败工单此前没有任何清理入口，只能一直挂在「待处理失败」。
- 测试：新增 dismiss 单测；`docs/007-architecture.md` 补上 workspace/session 源；主线 prompt 预算内。

## 0.2.0 — 2026-11-09

从 `hxh230802/dsh-superagent-prototype` 的 fork 收编进本仓库，并加上「本地工作区 + 主会话任务」两条不依赖 GitHub 的链路。

### 新增

- **本地工作区树 Source**（`src/sources/workspaces.ts`）：枚举本机工作区并监听其中文件活动，事件转 Trigger；根目录留空时自动接入 DSH 工作区树，显式配置时只盯配置目录。带嵌套去重与「排除 DSH 家目录 / 插件状态目录」的自激保护。
- **主会话任务 Source**（`src/sources/session.ts`）：操作者在主 Session 里直接下达的任务；由 `Engine.operatorTask` 直通授权（不需要发送者名单或准入表），每个任务开一张工单。
- **主会话工具 `orchestrator_task`**（`src/app/tools/main.ts`）：主 Session 按操作者的任务开单，提示词同步说明「不要自己动手」。
- **工单执行落点**（`src/executor/dsh.ts`）：触发携带 `workspaceRoot` 时，工单目录为 `<工作区>/.dsh-superagent/work/<工单>`；否则沿用配置的执行根。
- 面板：来源页展示新 Source 健康状态；「本地工作区树」设置里可用「刷新工作区列表」拉取本机工作区（kind 写入 Source KV labels）。

### 变更

- 面板设置页的工作区下拉需要 kind 自己持久化 labels；`refreshLabels` 现在会写入。
- 新增健康码与中英文案：`sessionReady`、`workspaceNoRoots`、`workspaceRootMissing`、`workspaceWatching`。

### 兼容

- DSH `^0.2.1-alpha.2`；已在 Harness Dev 0.2.2-alpha.3 与 DSH 0.2.2-rc.1 上验证「主会话下任务 → 工单 → 子工作树执行」全链路。
