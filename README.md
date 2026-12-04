# DeepSeek Harness Plugins

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的社区插件集合，附带少量 [Kimi Code](https://www.kimi.com/code/docs/) 插件，由 [lxiol-star](https://github.com/lxiol-star) 维护。

这是独立社区项目，与 DeepSeek、Moonshot 官方均无隶属关系。

## 插件目录

| 插件 | 功能 | 状态 |
| --- | --- | --- |
| [dsh-session-board](plugins/dsh-session-board/) | 会话卡片看板、工作区树、DSH 归档同步、搜索筛选（含「仅归档」一键切换）、自包含 Wiki 归档提炼（设置页可配引擎与规则）、管理中心（常驻管理 Agent，事件驱动自动唤醒）、项目树（按 git 仓库归并多分支工作区）、项目协调会话与工作区/会话间消息 | 实验性，已在 macOS Harness Dev 环境验证 |
| [dsh-whale-effort](plugins/dsh-whale-effort/) | 推理强度滑条：沿用 DSH 原生模型选择器，在「推理等级」里拖动调节；鲸鱼娘跑者滑块、科幻能量皮肤（holo / chrome / fluid）与流体粒子、Ultra 档（写入模型真实 MAX + 严格性策略）、闪电编排模式（默认关闭）、子代理 tok/s 读数、自定义模型档位指引 | 0.2.4，合并自两个 MIT 上游（原生选择器滑条 + 科幻能量皮肤），Host + Client（TS 源码 + esbuild 构建）；已在 macOS Harness Dev2（DSH 0.2.1-rc.2）实测滑条 / Ultra / 闪电 / 皮肤 / 设置页；实验性 |
| [dsh-think-bounce-pet](plugins/dsh-think-bounce-pet/) | 思考弹球桌宠：常驻球/思考球、拍飞与拖拽投掷、鼠标碰撞、重力与物理参数实时可调 | 上游 0.1.1，修复 macOS 窗口顶栏拖拽；收录社区插件（MIT），已在本地验证 |
| [dsh-pet](plugins/dsh-pet/) | 桌面透明动画宠物（蓝毛小女仆等）：多开、大小/位置/显示位置可配、点击拖拽甩抛物理、余额动画、碎碎念与对话、表情包、DSH 工作状态联动，支持脱离浏览器的 Electron 桌面小窗 | 上游 0.3.8（MIT，`PC2005-cloud/dsh-pet`），完整发布包 vendored 到本仓库；已在 macOS Harness 0.2.1-rc.2 验证安装与运行 |
| [dsh-hide-empty-workspaces](plugins/dsh-hide-empty-workspaces/) | 侧栏视图切换（进行中 / 已归档 / 工作空间）：已归档档按工作区分组（默认折叠），展开可查看并取消归档/打开会话，工作空间档可挑历史工作区开新会话；没有可见会话的工作区在进行中视图隐藏 | 0.3.9，视图选择持久化；空白会话宽限期、设置页可改默认视图与诊断；插件更新后可在设置页「重新加载客户端插件」，强制卸载/重挂载第三方客户端插件（旧标签页也会重建），不刷新页面/不重启/不丢会话 |
| [dsh-progress-rules](plugins/dsh-progress-rules/) | 过程纪律 + 沉默兜底：L1 往系统提示注入常驻段落，L2 连续 N 个「只有工具调用」的步骤后由 harness 注入提醒；`text` / `everySteps` / `reminder` / `enforce` 可配 | 上游 0.2.1（MIT，`Adamaik/dsh-progress-rules`）原样 vendored；已在 macOS Harness Dev3（DSH 0.2.2-alpha.3）实测；安装走 Release `dsh-progress-rules-v0.2.1` |
| [dsh-superagent](plugins/dsh-superagent/) | 主动式 Agent（Super-agent）：主会话里直接下任务开单，worker 在**该会话当前工作区**下的 `.dsh-superagent/work/` 子工作树执行；另有本地工作区树 Source、MSP 信号、GitHub、飞书四类事件来源；带经验库（ReActive fork）与策略评估 | 0.2.16，fork 自 `hxh230802/dsh-superagent-prototype`（MIT）并新增主会话任务直通、工作区树 Source 与子级工作区管理（`orchestrator_workspaces`：列 / 归档会话 / 无活跃会话才可删注册）与任务列表 / 任务画布（输入框上方的任务条、侧栏的三列画布，勾选工单即可向主会话提问）；已在 Harness Dev 0.2.2-alpha.3 与 DSH 0.2.2-rc.1 验证「主会话下任务 → 工单 → 子工作树执行」全链路；实验性 |
| [dsh-kimi-tower](plugins/dsh-kimi-tower/) | tower 塔台模式：把目标拆成 mission、worker 独立 worktree 执行、独立评审 gate 合并、文件收件箱 | 0.1.1，已迁入本仓库 |
| [dsh-workspace-autoregister](plugins/dsh-workspace-autoregister/) | 会话中新建的工作区目录自动加入工作区列表，并创建首个空会话，无需在侧栏手动添加 | 0.1.0，Host-only，Node 测试 + desktop profile Host 侧端到端收录验证通过；窗口渲染未做 DOM 核对 |

每个插件放在 `plugins/<包名>/`，独立声明版本、入口、依赖与使用说明。后续可以继续在本仓库添加插件。

## Kimi Code 插件

面向 [Kimi Code](https://www.kimi.com/code/docs/) 的插件，与上面的 DSH 插件**互不依赖**，安装方式也不同（走 Kimi 的 `mcp.json` 或 `/plugins install`）。

| 插件 | 功能 | 状态 |
| --- | --- | --- |
| [kimi-code-cross-session](plugins/kimi-code-cross-session/) | 跨会话沟通 + 一键新建项目工作区。零依赖 stdio MCP server，走 Kimi 本地 KAP REST API。`kimi_visit_*`：列会话 / 读对方对话 / 发消息（steer 插话或排队，可阻塞等回复）/ 等回合结束 / 取消；`kimi_workspace_create`：在同级目录建项目 → 注册工作区 → 开会话 → 可选 tower / swarm → 发初始任务 → 桌面版打开。主动触发：`/skill:kimi-new-project <名字> [tower\|swarm] [任务]` | 0.2.0，已在 Kimi Code Desktop 2.8.1 实测双向通信与 tower / swarm 工作区创建（`/skill` 触发真机验证）；MCP 进程为宿主级单例，发送方 id / cwd 需显式传 |

## 跨平台 Skill

面向多个 agent 工具的通用 skill（放在 `skills/<名字>/`），不绑定某一个宿主。

| Skill | 功能 | 状态 |
| --- | --- | --- |
| [session-sync](skills/session-sync/) | 把会话实时同步到 Notion `wiki-sessions`，作为跨设备、跨 agent 的共享上下文库。每个会话一个活文档：会话开始自动建页，每轮对话结束自动回传，带设备信息、agent 工具、会话 id；**tower / swarm / 子 agent 的谱系**一并记录（主会话页有「子 agent」表格：id / 名字 / 角色 / 触发时间 / 回合数 / 任务）。`list`（本机注册表，瞬时）/ `list --remote`（看别的设备）/ `show` / `search`（精确子串）/ 跨设备续接 | 0.2.0，**四平台全自动**：Kimi Code（6 条 hooks）、DSH（[dsh-session-sync](plugins/dsh-session-sync/) 插件）、pi（[pi-session-sync](extensions/pi-session-sync/) extension）、ZCode（3 条 hooks）。四平台各用真实任务验证过端到端；真实 tower 会话（108 回合 / 29 个子 agent）；凭据扫描命中即拒绝上传 |

`session-sync` 的核心是平台无关的 skill；每个平台的适配器只负责「何时触发 + 从哪读转录」：

| 适配器 | 形态 | 位置 |
| --- | --- | --- |
| Kimi Code | 6 条 `[[hooks]]` | `~/.kimi-code/config.toml` |
| DSH | host-only 插件 `dsh-session-sync` | [`plugins/dsh-session-sync/`](plugins/dsh-session-sync/) |
| pi | extension `session-sync.ts` | [`extensions/pi-session-sync/`](extensions/pi-session-sync/) |
| ZCode | 3 条 hooks + `zcode_hook.py` | `~/.zcode/cli/config.json` |


## 生成案例 / Showcase

| 案例 | 内容 | 说明 |
| --- | --- | --- |
| [agent-team-port-aurora](showcase/agent-team-port-aurora/) | 由 Lead + 6 个 DSH 智能体协作生成的「微港 · Port Aurora」：可自由旋转、可昼夜切换、可导出明信片的超高精度微型港口 | 完整提示词、可运行源码、单文件离线版、多角度截图、QA 矩阵与全分辨率明信片；本身不是插件包，作为 Agent Teams 产物归档/展示 |

## 安装

从 [Releases](https://github.com/lxiol-star/deepseek-harness-plugins/releases) 下载所需插件的 `.tgz` 文件，在 DSH 的 **设置 → 插件 → 添加插件** 中选择本地包或填入绝对路径。

已有同名链接版时，先移除旧插件，再安装发布包。安装或升级后请完全退出并重新打开 DSH，让服务端和客户端代码保持一致。

也可通过支持 GitHub 子目录的 DSH 插件管理器安装指定版本：

```text
# 主动式 Super-agent
github:lxiol-star/deepseek-harness-plugins#dsh-superagent-v0.2.19&path:/plugins/dsh-superagent
# 跟随最新发布：每次重新安装都拉到当时最新的 release（tag 随发布移动）
github:lxiol-star/deepseek-harness-plugins#dsh-superagent-latest&path:/plugins/dsh-superagent
# 塔台模式
github:lxiol-star/deepseek-harness-plugins#dsh-kimi-tower-v0.1.1&path:/plugins/dsh-kimi-tower
# 会话看板
github:lxiol-star/deepseek-harness-plugins#dsh-session-board-v0.8.10&path:/plugins/dsh-session-board
# 推理强度滑条
github:lxiol-star/deepseek-harness-plugins#dsh-whale-effort-v0.1.1&path:/plugins/dsh-whale-effort
# 思考弹球桌宠
github:lxiol-star/deepseek-harness-plugins#dsh-think-bounce-pet-v0.1.1&path:/plugins/dsh-think-bounce-pet
# 桌面宠物
github:lxiol-star/deepseek-harness-plugins#dsh-pet-v0.3.8&path:/plugins/dsh-pet
# 隐藏空工作区
github:lxiol-star/deepseek-harness-plugins#dsh-hide-empty-workspaces-v0.4.1&path:/plugins/dsh-hide-empty-workspaces
# 工作区自动收录
github:lxiol-star/deepseek-harness-plugins#dsh-workspace-autoregister-v0.1.2&path:/plugins/dsh-workspace-autoregister
```

请先阅读各插件的兼容性和外部依赖说明。会话看板的 Wiki 集成依赖用户自行提供的本地 Wiki 脚本与模型配置；基础看板功能不需要模型密钥。

### Kimi Code 插件

Kimi Code 插件不是 `.tgz` 包，直接用仓库目录即可。两种方式（二选一）：

```sh
# 方式一：注册为 MCP server + 安装 skill（推荐，幂等；会自动备份 mcp.json）
git clone https://github.com/lxiol-star/deepseek-harness-plugins.git
cd deepseek-harness-plugins/plugins/kimi-code-cross-session && ./scripts/install.sh
```

```text
# 方式二：作为 Kimi Code 插件安装（TUI 里执行，走 kimi.plugin.json 的 mcpServers / skills / commands 声明）
/plugins install /path/to/deepseek-harness-plugins/plugins/kimi-code-cross-session
```

装好后新开会话即可主动触发：

```text
/skill:kimi-new-project <项目名> [tower|swarm] [初始任务…]      # 方式一、二都可用
/kimi-code-cross-session:new-project <项目名> [tower|swarm] [任务…]  # 仅方式二
```

前置条件：Kimi Code CLI ≥ 2.7 或 Desktop ≥ 1.4，且 Desktop 或 `kimi web` 正在运行。`mcp.json` 改动只对**之后新建**的会话生效。

## 开发与验证

接手插件开发前，先读 [插件开发交接文档](docs/plugin-development-handoff.md)：插件双半架构、服务注入规则、目录地图、构建/发布流程、排障手册与已知风险都在里面。

当前插件构建使用单独的 DSH 源码仓库提供类型和构建工具。安装 Node.js 22.19+ 或 24+，在 DSH 仓库完成依赖安装和构建后：

```sh
cd plugins/dsh-session-board
export DSH_REPO=/absolute/path/to/deepseek-harness
npm run check
npm run build
npm pack --ignore-scripts
```

Python/Wiki 集成测试依赖 `python3`、`zstd` 和兼容的 `wiki-archive.py`，详见插件说明。未配置这些外部条件时，相关测试会明确跳过。

`dsh-think-bounce-pet` 收录的是上游构建产物（上游没有 `src/`），没有构建步骤；它的 macOS 窗口拖拽回归测试只需 `python3` 和一个 Chromium 系浏览器：

```sh
bash plugins/dsh-think-bounce-pet/tests/drag-guard/run.sh
```

## 推荐配置

第三方插件的落地配置示例：[dsh-progress-rules 配置说明](docs/progress-rules-setup.md)（上游地址、安装命令、`text` / `everySteps` / `reminder` 等配置项与验证记录）。

## 贡献

欢迎通过 Issue 提交问题，提供 DSH 版本、操作系统、插件版本和复现步骤。分享日志前请移除密钥、个人路径和会话正文中的敏感信息。

修改运行源码后请同步构建产物，并运行相关检查。请不要提交个人配置、会话记录、Wiki 原文、依赖目录或本机调试截图。

## License

[Apache-2.0](LICENSE)。第三方依赖保留各自许可证。

`dsh-think-bounce-pet` 收录自上游 [9livewolf/dsh-think-bounce-pet](https://github.com/9livewolf/dsh-think-bounce-pet)（MIT，版权归上游作者），来源与版本记录见其 [UPSTREAM.md](plugins/dsh-think-bounce-pet/UPSTREAM.md)。
