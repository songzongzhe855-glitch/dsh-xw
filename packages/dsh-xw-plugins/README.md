# dsh-xw-plugins · 会话插件页

DSH 插件包。它现在**不再单独出现在插件列表里**：整包被并进「曦薇 · 智能体团队」（`dsh-xw-agents`）这一张官方插件卡，作为其中的一个 Loader 行（row id `plugin-drawers`）。客户端半边只剩一个职责：

> **会话页签「插件」**（`conversation.view` id `plugins` order 40）——只列会改变 agent 能力的插件（targeted），每行一个开关；开关只影响**当前会话**的 agent 工具可见性，其他会话不受影响。

一次性插件和全域插件永远不会出现在这一页。原来那条「全部插件 / 全局开关」的 `plugins.detail.section` 巢位、侧栏按钮、抽屉都已删除。

## 页面长什么样

这一页逐项照抄官方「插件」页（`dsh-client-ui-plugin-manager`）的样式指标，用内联 style 实现，只 `require('react')`，不引入任何其它客户端依赖：

| 部位 | 指标 |
| --- | --- |
| 页面列 | 最宽 960px、居中、`padding: 0 clamp(24px, 4vw, 48px) 48px`、页内间距 32px、容器内滚动 |
| 页头 | 标题「插件」20px/28px/500；副标题 13px/20px「只影响当前会话：关掉后，本会话的 agent 看不到这个插件的工具」，末尾跟一个低对比模式小字（12px tertiary）` · 模式：创造`——standard→标准 / ptc→工具编程 / minimal→极简 / cordis→创造，未知 id 原样显示，`agentPreset` 为空则整段不显示；右侧一行 12px 会话状态 + 32px「刷新」次级按钮（hover 用 `interactive-bg-hover`） |
| 分组 | 组头「本会话可开关的插件」14px/22px + 14px 计数（tabular-nums）；`ul` 2px 行距 |
| 卡片 | 圆角 `radius-xl`、两侧 -8px 出血、8px 内边距、14px 间距；48px 圆角图标块（有 `row.icon` 时画 36px 图片，否则画 36px 四块拼图 SVG，不写字）；标题 14px/20px + 状态小标签；描述 13px/18px 单行截断 |
| 开关 | 36×20、`role="switch"` + `aria-checked`、开启 `brand-primary`、关闭 `bg-layer-3`、禁用时 50% 透明 |
| 页尾 | 一行 12px 说明：开关按会话保存，隐藏的工具不可见也不可调用，其他会话不受影响 |

全部 UI 文案中文；颜色与圆角只用主题变量（`--dsw-alias-*` / `--dsw-radius-*`），没有硬编码颜色；按钮一律 `font: inherit`，跟随宿主字体。

## 行为

- 只渲染 `row.kind === 'targeted'` 的行。
- 排序：可开关的（`row.tools.mapped === true`）在前，其余在后；同组按标题 `localeCompare('zh-Hans-CN')`。
- 标题为空时用包名；描述为空时用「给本会话的 agent 增加 N 个工具。」（N = `row.tools.names.length`，为 0 时「这个插件不给 agent 增加工具。」）。
- 状态小标签只在需要时出现：
  - `已全局停用` —— 插件被全局关掉，会话开关没有意义；
  - `暂不支持按会话关闭` —— 该插件注册的工具还没能和运行期工具对上号，开关不能假装能关；
  - `本会话已关` —— 本会话已关且映射成功（brand 色，不是红色）。
- 开关 `checked = row.sessionEnabled !== false`；无会话 id、插件全局停用、工具未能映射、或该行正在保存时 disabled。`aria-label` 是「在本会话中关闭/启用 <标题>」。
- 页头右侧显示 Host 的会话摘要：本会话已隐藏工具数（是否已核对）、已保存但本会话没有活跃 agent、以及「有 N 个关闭的插件暂时没能应用」。
- 「刷新」重新读取插件清单并重新应用当前会话的选择；`state.refreshing` 时按钮显示「刷新中」并禁用。
- 加载中显示「正在读取插件清单…」；空列表显示「这个会话里没有可开关的插件。」加一行解释；错误与操作提示都是 12px 单行，错误用 `state-error-primary`。

## 数据契约

页签组件从 Slot 注入拿到 `hooks.plugins`（store）和 `actions`：

- store 快照：`{ status: 'idle'|'loading'|'ready'|'error', data, error, refreshing, busy, notice, sessionId }`。
- `data`：Host 返回的清单，客户端只用这些字段：
  - `session: { id, agentPreset, status, live, hiddenTools, verified, disabled, unmapped, error? }`（当前会话的开关应用结果；`agentPreset` 是当前运行的 agent 模式，页头副标题据此显示「模式：…」）；
  - `rows[]: { name, title, description, icon?, kind, enabled, tools: { names, mapped, candidates, prefixes }, sessionEnabled }`。
- actions：`actions.toggleSession(name, enabled)`（POST `session-toggle`）与 `actions.refresh()`（强制重读）。

Host 侧路由 `POST /api/plugin-drawers`（owner-only `/api` 通道）支持 `list` / `refresh` / `session-toggle` / `set-enabled` / `session-tools` / `override`；本页只用到 `list` 与 `session-toggle`（「刷新」就是一次强制 `list`），不发明新 action。`set-enabled` 只存在于 Host 与 `plugin_drawers` 工具，页面上没有第二个全局开关入口。

## Host 半边（配套，本页 UI 之外）

- 枚举已装插件：优先 `pluginManager.listPlugins()`，缺失时退到 `configEditor.entries()`；只保留 profile 依赖与解析在 `<profile>/node_modules` 里的包，避免把安装目录里 200 多个内部行列进来。
- 证据与分类：读取包 manifest、Host 入口源码里的 `ctx.tools.register` / `ctx.skills.register` 等标记（剥离注释与字符串后计数）、`dsh.client`、客户端启动图、Typert 反射；判定顺序见 `lib/classify.js`。分类可在 Host 侧用 `override` 覆盖并写进状态文件。
- bundle 子行模块：`dsh.bundle.patch` 指向的 patch 里，本包 `insert:` 的每一行（`pkg`、`pkg/tool`、`pkg/skill`…）按 `exports` 解析到真实源文件并**逐个模块独立扫描**，与主入口证据合并（`evidence.bundleModules` / `evidence.bundleRows`；`disabled: true` 的行只报不扫）。很多工作台型插件的主入口只放工具定义，`ctx.tools.register` 在子行里，只扫主入口会把它们误判成「没有注册工具」。
- 工具映射：源码里能读到名字的注册调用，与运行期 `tools.definitions()` 求交集；模板字符串拼出的名字用字面前缀反查。交集为空时 `tools.mapped === false`，页面把该行标成「暂不支持按会话关闭」并禁用开关。
- 按会话隐藏：走 `agent.ctx.tools.restrict({ deny })` 并挂在 `agent.ctx.effect` 上，对**该会话的 agent** 同时收走 schema、查找与调用；每次打开页签/刷新都会按存下的选择重新应用一次。没有活跃 agent 时只保存选择（`status: 'stored'`），会话打开后生效。
- 状态文件：插件目录旁的 `.state.json`（`DSH_PLUGIN_DRAWERS_STATE` 可重定向）。结构是 `overrides.<package> = { kind }` 与 `sessionSwitches.<sessionId>.<package> = false`；只有「关闭」会存，重新打开即删除该项。
- agent 侧工具 `plugin_drawers`：`list` / `session_switch` / `session_tools` / `override`，和页签共享同一份 Host 数据与状态。

## 槽位

| 槽位 | 用途 | 注册 id | order |
| --- | --- | --- | --- |
| `conversation.view`（list，session 作用域） | 会话页签「插件」 | `plugins` | 40（对话 0 / 轨迹 10 / 上下文 20 / 编队 30 之后） |

页签注册字段来自 `conversation.view` 官方契约 `{ name, id, order, label }`；组件通过 slot 的 standard props 拿到当前 `sessionId`。`apply()` 只注册这一个巢位，并保留 `guard()` 包裹：注册失败只记日志，不会静默消失。

## 安装与重载

```powershell
# 由 leader 执行（需要 danger-full-access）
# 1) 本包以 link 依赖装进 profile，并作为 dsh-xw-agents 的一条 Loader 行插入
# 2) 刷新 Web GUI，客户端半边才会挂上「插件」页签
```

Host 半边的三个 `ctx.inject` 都是软依赖：没有 `connection` 只是页签读不到数据，没有 `tools` 只是少一个 agent 入口，插件本身不会因此挂掉。

## 自检

```powershell
powershell -ExecutionPolicy Bypass -File .\selftest.ps1
```

或直接跑：

```powershell
node --check client.js
node --test test/client.smoke.mjs                    # 22 个客户端契约用例
node --test test/classify.test.mjs test/host.smoke.mjs
```

`test/client.smoke.mjs` 用假 Loader 和假 React 渲染整页，覆盖：只注册 `conversation.view`（旧的 `plugins.detail.section` 不再出现）；页头标题/副标题与官方页尺寸；只渲染 targeted 且映射行在前、中文标题排序；`row.icon` 画 `<img>`、缺失时画 SVG 占位；映射不到的行开关 disabled 且标签是「暂不支持按会话关闭」；开关调用 `toggleSession(name, next)`；页头会话摘要、空列表、加载、错误、刷新中禁用；源码里没有旧措辞、只 require `react`、没有硬编码颜色。

`test/host.smoke.mjs` 用临时 profile 跑真实 `apply()` 与 Fetch 路由（覆盖分类、工具映射、会话开关往返、覆盖落盘、非法请求，以及「主入口只有工具定义、注册在 bundle 子行」的回归用例）；`verify/real-profile.mjs` 是只读的本机清单核对脚本：

```powershell
node .\verify\real-profile.mjs            # 默认 %USERPROFILE%\.dsh\profiles\desktop
node .\verify\real-profile.mjs D:\path\to\profile
```

> 假 React 不跑 effect、没有真实 DOM，所以像素、hover、滚动与真实会话里的工具可见性仍需刷新后的 GUI 验证；smoke 断言的是结构与契约。

## 界面操作排队（CUA 仲裁，多车道）

电脑操作（Computer-Use）作用在**同一块桌面**上。两个 agent 同时点，就会互相把画面改掉：A 刚打开左侧栏，B 的点击落在 B 打开的编队页上。自 0.2.0 起 `lib/cua-arbiter.js` 不再只有「整块桌面一把租约」，而是**车道（lane）模型**：

- **窗口道**：调用同时给了 `pid` 和 `windowId`（或 `window_id`），且工具作用在具体窗口上（`click` / `double_click` / `right_click` / `type_text` / `press_key` / `hotkey` / `scroll` / `drag` / `set_window_frame` / `get_window_state` / `zoom`）→ 进入 `win:<pid>:<windowId>` 车道。**不同窗口的车道可以同时执行**；同一车道的调用严格按到达顺序串行。
- **desktop 道**：无法钉到某一个窗口的操作走 `desktop` 独占道 —— `launch_app`、`bring_to_front`（focus）、`browser_*`、只有屏幕坐标的点击、整屏截图、`get_desktop_state`、以及其它无法判定目标的操作。desktop 道执行时任何窗口道都不能开工；反过来窗口道执行时 desktop 调用要等它们全部结束。
- **公平性**：desktop 道一旦有人排队，就**不再放行新的窗口道**（已执行的那批跑完后交给 desktop），避免窗口道用持续流量把 desktop 饿死；同一车道内部按到达顺序 FIFO（同一会话的并行调用合并成一行）；不同窗口之间按到达先后放行。
- **同会话可重入**：同一会话在同一条车道上并发调用直接放行（与自己不互斥，不会死锁）；「严格串行」约束的是**不同会话**对同一窗口的写操作。
- **旧行为兼容**：不带车道上下文的 `begin(session, tool, signal)` 仍走旧的整桌面租约（`handoffMode: 'turn' | 'burst'`、`releaseTurn`、`turnHardLimitMs` 全部保留，旧的回归用例原样通过）。生产接线（`tools/execute`）总是显式传车道；`finish(session)` 不传上下文时释放该会话最近一次车道占用。
- 只读工具（`get_window_state` / `list_windows` / `zoom` …）仍然**不排队**。
- 等太久（`waitTimeoutMs`，默认 10 分钟）如实返回 `CUA_BUSY` 失败，`detail.lane` 指出是哪条车道；调用方取消立即退出队列。
- 车道状态：`cuaArbiter.status()` 新增 `lanes`（每条车道的占用 `active`、排队 `queue`、最近的会话 `lastSession`、空闲时长 `idleMs`）、`laneCounters`（车道租约/排队/拒绝次数）、`lastLaneHandoff`；原有字段（`holder` / `queue` / `handoffMode` / `sessions` …）保留。`plugin_drawers { action: 'cua' }` 会多打印「车道：…占用/排队…」。

## 快照/回滚 v2

每个会话第一次动桌面时，插件读一次 `list_windows`，把当时的窗口位置/大小、**叠放顺序（`z_index`，越大越靠前）与最小化状态**记为该会话的回滚点；被别的 agent 插队后拿回车道时恢复：

1. 按回滚点设置仍然存在的窗口的 frame；
2. 按**保存的 z 序升序**逐个 `bring_to_front`（最低的先抬），最后再把保存的前台窗口提到最前；
3. 重新读一次 `list_windows`，用 `verifyLayoutRestore()` 与回滚点比对（位置/尺寸容差 2px、焦点、叠放顺序），把「位置成功几/几、抬高几/几、核对一致或有 N 处差异、焦点是否恢复、叠放顺序是否一致」写进该会话下一次 CUA 结果前的 `[界面恢复]` 提示。

- 窗口车道交棒时只恢复**该车道对应的那个窗口**，不打乱其它车道的窗口；desktop 道/旧整桌面租约交棒时恢复整个桌面布局。
- **已关闭的窗口不重开、也不杀任何窗口**：只在提示里列出「已不在」。
- **最小化状态只记录、不恢复**：CUA 工具面没有最小化/还原接口，强行设置 frame 反而会把它弹出来；这类窗口在提示里单独列出「只记录不恢复」。
- 叠放顺序只有在恢复前后的窗口列表都报告了 `z_index` 时才可能核对；缺一边就写「未核对」，不假装一致。

**边界（诚实说明）**：回滚是**窗口级**的（位置/大小/前后台/叠放），不是像素级录像，也不能重建任意应用内部的 UI 状态（例如把 DSH 的某个面板重新点开、把网页滚动到原来的位置）。这类状态属于应用自己；通用插件只能替你把窗口摆回去并提醒 agent 重新取快照。另：DSH 这类 GPU 合成窗口在被程序调整过尺寸后，窗口级截图可能暂时全黑，验收请用整屏截图。

## 文件

```
dsh-xw-plugins/
├─ index.js              Host 半边：证据采集、分类、路由、plugin_drawers 工具、按会话限制、CUA 车道仲裁与回滚接线
├─ client.js             客户端半边：会话页签「插件」（官方插件页样式的单页）
├─ lib/classify.js       纯函数分类核心（无 I/O，可独立测试）
├─ lib/cua-arbiter.js    纯函数 CUA 仲裁：多车道、旧整桌面租约、快照台账、v2 回滚计划与核对（无 I/O，可独立测试）
├─ package.json          dsh.client 声明；作为 dsh-xw-agents 的 Loader 行被加载
├─ locale/zh.json        插件元数据（标题 / 描述）
├─ locale/en.json
├─ selftest.ps1          node --check + 测试
├─ test/classify.test.mjs
├─ test/client.smoke.mjs
├─ test/host.smoke.mjs
├─ test/cua-arbiter.test.mjs
├─ verify/real-profile.mjs
├─ icon.svg
└─ .state.json           运行期生成：分类覆盖 + 会话开关（已 gitignore）
```

## 设计取舍与边界

- **一个入口，官方长相**：客户端只剩页签一处，样式逐项复刻官方插件页；不再有侧栏按钮、抽屉或第二个全局开关入口。
- **只用主题 token**：颜色与圆角全部来自 `--dsw-alias-*` / `--dsw-radius-*`，字体继承宿主；不硬编码颜色，避免浅色/深色主题下失真。
- **开关必须是真的**：Host 用 `agent.ctx.tools.restrict` 改该会话 agent 的工具可见性并回读核对；映射不到工具名的行不提供能按的开关，只说明原因。
- **跨会话隔离**：选择按 `sessionId` 落盘，只影响对应会话；其他会话的 agent 工具列表不变。
- **诚实降级**：`agent.ctx.tools.restrict` 不存在时保存选择并显示「已保存，打开会话后生效」；宿主返回的 `detail` / `verified` 缺失时摘要写「待核对」，不编造结果。
- **注册失败不静默**：`guard()` 包住巢位注册，错误写进 console；不会因为注册抛异常就让整页消失。
