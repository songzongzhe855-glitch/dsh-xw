# 曦薇 · Xiwei

DeepSeek Harness（DSH）的多代理团队插件族群。所有包都以 `dsh-xw-` 开头，`xw` 是「曦薇」。

一句话：**一个组长（leader）带若干一级代理，各自有文件夹、模型和模式；用户随时能点开任何一个成员插话；组长负责派活和收汇报。**

## 包含的插件

| 包 | 作用 |
| --- | --- |
| [`dsh-xw-agents`](packages/dsh-xw-agents) | 族群主包（bundle）：房间与派活工具（`create_room` / `send_task` / `read_reply` / `report` / `collect_reports`），并把下面五块能力作为可单独开关的行插入。装这一个就有整套团队。 |
| [`dsh-xw-fleet`](packages/dsh-xw-fleet) | 团队浮框 / 面板：组长 → 一级代理 → 二级代理三层树，点一行直接进它的会话；每行显示该 agent 的模式。 |
| [`dsh-xw-team`](packages/dsh-xw-team) | 会话头衔：标题栏「主管 · N 人」、侧栏会话行组长标记、子代理区团队入口。 |
| [`dsh-xw-plugins`](packages/dsh-xw-plugins) | 会话「插件」页（官方插件页样式，只列会改 agent 能力的插件，开关只影响本会话）+ 桌面仲裁器 v2（多车道并行不同窗口、desktop 独占道、窗口布局与叠放回滚、恢复核对）。 |
| [`dsh-xw-doctor`](packages/dsh-xw-doctor) | 启动自检：插件声明的 `engines.dsh` / peer 依赖与实际安装比对，左侧「插件」入口红点显示问题数。 |
| [`dsh-xw-usage`](packages/dsh-xw-usage) | 按 agent 分账 token 与上下文缓存命中率（`usage_report`）。 |
| [`dsh-xw-screen`](packages/dsh-xw-screen) | 屏幕批处理 `screen_batch`：模型一次写好点击/输入/等待/截图 plan，程序连续执行并把关键截图一次性还给模型；可落盘、连续帧去重、按宽度压缩。 |

## 安装

```bash
# 整套团队（推荐）：一次安装，7 个能力作为行向下分
dsh plugin add dsh-xw-agents

# 只要屏幕批处理
dsh plugin add dsh-xw-screen
```

也可以在 DSH 的 **插件 → 添加插件** 里填包名。装完在「插件」页里会看到 **曦薇 · 智能体团队** 一张卡，点开每项能力都有独立开关。

> 图形界面里的输入框**只填包名**：`dsh-xw-agents`。`dsh plugin add …` 是终端用法；把整条命令贴进输入框会提示「无法识别这个包名或地址」——它只接受包名、Git 地址、压缩包或本地绝对路径。

7 个包都已发布到 npm（`@0.2.0`），`dsh-xw-agents` 依赖其余六个，装群包时 npm 会一次把 7 个都装下来。只想要某一块能力时，也可以单独装对应的行包。

开发版（从仓库直接装，改代码后不用等 npm）：

```bash
git clone https://github.com/songzongzhe855-glitch/dsh-xw.git
dsh plugin add ./dsh-xw/packages/dsh-xw-agents
```

## 本轮更新（0.2.0）

- **CUA 仲裁多车道**：`cua_driver_native__*` 调用按目标窗口分道，不同窗口可以并行；桌面级操作（`launch_app`、整屏截图、`browser_*`、只有屏幕坐标的点击等）走 desktop 独占道，窗口道不会把它饿死；同窗口的跨会话写操作仍严格串行。
- **窗口回滚 v2**：回滚点同时记录位置/大小、`z_index` 叠放顺序与最小化状态；恢复后重读窗口列表核对位置、焦点与叠放，把成功/差异写进下一次 CUA 结果的 `[界面恢复]` 提示。
- **截图管理**：`screen_batch` 新增 `saveSnapshots`（落盘到 `snapshots/<会话>/<批次>/`，返回路径与尺寸）、连续相同帧去重、`maxDimension` 压缩；不传这些参数时行为与 0.1.0 完全一致。
- 全新 npm 首发包会先出现一个 `0.0.0-stage` 占位版本（npm 的首次发布处理中状态，不是真实版本），几分钟后真实版本上线；占位版本已标记 deprecate。

## 运行时要求

- DSH `>=0.2.2-rc.5`，Node `>=22`。
- 电脑操作能力由 DSH 的 Computer-Use provider 提供（官方 `@deepseek-ai/dsh-computer-use` + CUA driver）。没有它时房间/浮框照常工作，只是模型不能用 `cua_driver_native__*` 和 `screen_batch`。

## 目录

```
packages/
  dsh-xw-agents/    bundle patch + 房间/派活工具（本包也是唯一插入全部行的群包）
  dsh-xw-fleet/     浮框客户端 + 家族图 Host 路由
  dsh-xw-team/      会话头衔客户端
  dsh-xw-plugins/   会话插件页 + 桌面仲裁器
  dsh-xw-doctor/    插件体检
  dsh-xw-usage/     用量记账
  dsh-xw-screen/    屏幕批处理（也可单独安装）
```

每个包只以它自己的 `package.json` 为准；`dsh-xw-agents` 依赖其余六个包，由它的 patch 插入全部七行。

## 许可

MIT，见 [LICENSE](LICENSE)。
