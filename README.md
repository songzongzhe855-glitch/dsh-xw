# 曦薇 · Xiwei

DeepSeek Harness（DSH）的多代理团队插件族群。所有包都以 `dsh-xw-` 开头，`xw` 是「曦薇」。

一句话：**一个组长（leader）带若干一级代理，各自有文件夹、模型和模式；用户随时能点开任何一个成员插话；组长负责派活和收汇报。**

## 包含的插件

| 包 | 作用 |
| --- | --- |
| [`dsh-xw-agents`](packages/dsh-xw-agents) | 族群主包（bundle）：房间与派活工具（`create_room` / `send_task` / `read_reply` / `report` / `collect_reports`），并把下面五块能力作为可单独开关的行插入。装这一个就有整套团队。 |
| [`dsh-xw-fleet`](packages/dsh-xw-fleet) | 团队浮框 / 面板：组长 → 一级代理 → 二级代理三层树，点一行直接进它的会话；每行显示该 agent 的模式。 |
| [`dsh-xw-team`](packages/dsh-xw-team) | 会话头衔：标题栏「主管 · N 人」、侧栏会话行组长标记、子代理区团队入口。 |
| [`dsh-xw-plugins`](packages/dsh-xw-plugins) | 会话「插件」页（官方插件页样式，只列会改 agent 能力的插件，开关只影响本会话）+ 桌面仲裁器（多 agent 串行使用电脑操作、窗口布局回滚、恢复提示）。 |
| [`dsh-xw-doctor`](packages/dsh-xw-doctor) | 启动自检：插件声明的 `engines.dsh` / peer 依赖与实际安装比对，左侧「插件」入口红点显示问题数。 |
| [`dsh-xw-usage`](packages/dsh-xw-usage) | 按 agent 分账 token 与上下文缓存命中率（`usage_report`）。 |
| [`dsh-xw-screen`](packages/dsh-xw-screen) | 屏幕批处理 `screen_batch`：模型一次写好点击/输入/等待/截图 plan，程序连续执行并把关键截图一次性还给模型。 |

## 安装

```bash
# 整套团队（推荐）：一次安装，7 个能力作为行向下分
dsh plugin add dsh-xw-agents

# 只要屏幕批处理
dsh plugin add dsh-xw-screen
```

也可以在 DSH 的 **插件 → 添加插件** 里填包名。装完在「插件」页里会看到 **曦薇 · 智能体团队** 一张卡，点开每项能力都有独立开关。

7 个包都已发布到 npm（`@0.1.0`），`dsh-xw-agents` 依赖其余六个，装群包时 npm 会一次把 7 个都装下来。只想要某一块能力时，也可以单独装对应的行包。

开发版（从仓库直接装，改代码后不用等 npm）：

```bash
git clone https://github.com/songzongzhe855-glitch/dsh-xw.git
dsh plugin add ./dsh-xw/packages/dsh-xw-agents
```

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
