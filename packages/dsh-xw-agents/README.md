# 曦薇 · 智能体团队

「曦薇」多代理团队机制的唯一插件卡。团队需要的几块能力都以「行」插在这里，所以插件列表里只有这一张卡。向下滚到「包含的组件」，每行右侧有自己的开关：关掉一行只关掉那一块能力。

## 三种开关

- **本卡的行开关（全局）**：关掉后所有会话都不再加载这块能力，重载后保持。
- **对话页签「插件」的开关（本会话）**：只让当前会话的 agent 看不到某个插件的工具，其它会话不变（按 sessionId 存在插件目录旁的 `.state.json`）。
- **左侧栏「插件」页每张卡的开关（全局）**：只对独立插件卡有效；本卡内部请用第一项。

## 一句话用法

当前对话的会话就是组长：它用 `send_task(一级代理, 文本)` 派活，一级代理是真正的会话（左侧栏可点开、可直接插话），用 `report` 主动汇报、组长 `collect_reports` 取回。点左侧栏「曦薇团队」或组长会话行的「团队·N」徽章看三层树，点一行即切换会话、浮框不关。

## 模型密钥租约（`model_lease`）

同一个 provider 的同一把密钥被一个 leader 的子代理占用时，其它 leader 再派子代理会用同一把密钥另起一段对话：双方都在改写上下文缓存，等于把彼此的缓存扔掉，还同时消耗配额。`model_lease` 把密钥做成可租用资源：

- leader 调 `subagent` / `subagent_fork` 前，插件先按 provider（默认）申请密钥租约；密钥正被另一个 leader 的子代理占用时，这次派发**按先来后到排队**，而不是并行开第二段对话；
- 子代理空闲（任务结束、缓存可以放弃）时自动释放，排队者获得租约；
- `model_lease { action: "status" }` 看当前持有者与队列；`{ action: "release" }` 是卡死时的手动解绑；
- 配置：`leaseEnabled`（默认开）、`leaseScope`（`provider` / `route`）、`leaseWaitTimeoutMs`（排队上限，默认 10 分钟，超时报错而不是无限等）。

**边界**：目前只拦截 `subagent` / `subagent_fork`；`create_room` 里的常驻成员还没有纳入租约。模型选择界面的“变灰”还没做——现在是通过派发时排队来体现占用，`model_lease status` 可以查。

## 子代理模型白名单（`subagent_policy`）

官方设置只在**新会话创建那一刻**把「允许 Agent 为子智能体选择模型」的决定写进会话；已经开着的会话没有这条记录，派子代理时一选具体模型就会报 `child LLM route "workbuddy/hy4flash-free" is not allowed for this Session`。`subagent_policy` 把同一条决定补写到**当前会话**，立即生效，不用重开会话：

- `subagent_policy { action: "status" }`：本会话有没有白名单、设置里开了没有。
- `subagent_policy { action: "apply" }`：把「设置 → 子代理 → 模型选择」里授权的模型补写到本会话；也可以直接给 `routes: [{provider, model}, …]` 指定。
- 插件还会在 `agent/created` 时给缺少记录的新顶层会话自动回填；子代理仍按官方逻辑继承父会话的决定。

## 边界

关掉本卡核心行（房间与派活）后，`create_room` / `send_task` / `read_reply` / `report` 等工具消失，组长无法再派活；团队浮框仍能显示已有房间。关掉「会话插件开关」只影响对话页签「插件」，其它行与官方插件页不受影响。

实现笔记见 `docs/INTERNALS.zh.md`；npm 安装：`dsh plugin add dsh-xw-agents`（装群包会一并装下其余六个行包）。
