# 曦薇 · 智能体团队

「曦薇」多代理团队机制的唯一插件卡。团队需要的几块能力都以「行」插在这里，所以插件列表里只有这一张卡。向下滚到「包含的组件」，每行右侧有自己的开关：关掉一行只关掉那一块能力。

## 三种开关

- **本卡的行开关（全局）**：关掉后所有会话都不再加载这块能力，重载后保持。
- **对话页签「插件」的开关（本会话）**：只让当前会话的 agent 看不到某个插件的工具，其它会话不变（按 sessionId 存在插件目录旁的 `.state.json`）。
- **左侧栏「插件」页每张卡的开关（全局）**：只对独立插件卡有效；本卡内部请用第一项。

## 一句话用法

当前对话的会话就是组长：它用 `send_task(一级代理, 文本)` 派活，一级代理是真正的会话（左侧栏可点开、可直接插话），用 `report` 主动汇报、组长 `collect_reports` 取回。点左侧栏「曦薇团队」或组长会话行的「团队·N」徽章看三层树，点一行即切换会话、浮框不关。

## 成员之间直接通信（native 模式）

当前 DSH 内核里 `send_message` 的权限按 **subagent 树**判定，不再限于直系父子：同一棵树里任何在线成员都能按 `list_agents` 显示的名字，直接发给树里的另一个成员。所以 native 房间里的两个一级代理**不需要经组长转达**——A 调 `send_message({agent:"B", message:"…"})` 直接找 B，B 在下一步（或空闲时醒来）收到，两个会话里都能看到这条消息。

- 一级代理的启动提示词会明确写「同组队友在同一棵树里，直接 `send_message`，不要经组长转发」；
- `report` 只用于交付、阻塞、需要组长决策的事，它不是同伴聊天通道；`send_task` 是组长派活，同伴协调用 `send_message`；
- **旧 `sessions` 模式的房间不行**：那种房间里成员是各自独立的根会话（各自一棵树），内核拒绝跨树投递，只能由组长转发；要用直接通信，用默认 `mode:"native"` 新建房间。

## 模型密钥租约（`model_lease`）

同一个 provider 的同一把密钥被一个 leader 的子代理占用时，其它 leader 再派子代理会用同一把密钥另起一段对话：双方都在改写上下文缓存，等于把彼此的缓存扔掉，还同时消耗配额。`model_lease` 把密钥做成可租用资源：

- leader 调 `subagent` / `subagent_fork` 前，插件先按 provider（默认）申请密钥租约；密钥正被另一个 leader 的子代理占用时，这次派发**按先来后到排队**，而不是并行开第二段对话；
- 子代理空闲（任务结束、缓存可以放弃）时自动释放，排队者获得租约；
- `model_lease { action: "status" }` 看当前持有者与队列；`{ action: "release" }` 是卡死时的手动解绑；
- 配置：`leaseEnabled`（默认开）、`leaseScope`（`provider` / `route`）、`leaseWaitTimeoutMs`（排队上限，默认 10 分钟，超时报错而不是无限等）。
- **默认策略是锁死（先到先得）**：同一把密钥同时只允许一个子代理任务在跑。几个 leader 抢同一个模型时，谁先拿到就归谁；其余的排队，等前一个任务**完整结束**、密钥释放后再拿；排队期间调用方也可以换一个模型再派，或者向用户申请仲裁。等待超过 `leaseWaitTimeoutMs` 会如实报错，并列出这三个选项。
- **多模型并发按 provider 白名单开**：只有配置在 `leaseConcurrentProviders` 里的 provider 才允许**不同模型**同时跑（例如同一家 provider 的 A 模型和 B 模型各跑一个子代理）；**同一个模型永远串行**，不会因为 provider 在名单里就并发。名单为空（默认）= 所有 provider 一把锁，锁死子代理调用。
- **父子继承按 provider 白名单开**：`leaseInheritProviders` 列出的 provider，后代会话才可复用祖先租约；但**同一模型仍然禁止并发**（上级跑 A 模型时，下级不能再用 A 模型，只能换模型）。没列出的 provider，嵌套派发现在会直接拒绝并给出选项，不再排队死锁。

**边界**：目前只拦截 `subagent` / `subagent_fork`；`create_room` 里的常驻成员还没有纳入租约。父子继承只对显式列出的 provider 生效（祖先链最多判断 32 层）。模型选择界面的“变灰”还没做——现在是通过派发时排队来体现占用，`model_lease status` 可以查。

## 子代理模型白名单（`subagent_policy`）

官方设置只在**新会话创建那一刻**把「允许 Agent 为子智能体选择模型」的决定写进会话；已经开着的会话没有这条记录，派子代理时一选具体模型就会报 `child LLM route "workbuddy/hy4flash-free" is not allowed for this Session`。`subagent_policy` 把同一条决定补写到**当前会话**，立即生效，不用重开会话：

- `subagent_policy { action: "status" }`：本会话有没有白名单、设置里开了没有。
- `subagent_policy { action: "apply" }`：把「设置 → 子代理 → 模型选择」里授权的模型补写到本会话；也可以直接给 `routes: [{provider, model}, …]` 指定。
- **默认跟随官方选择**（`followOfficialSubagentModels: true`）：每次派子代理前、以及每个顶层会话创建时，会先把官方「设置 → 子代理 → 模型选择」的当前清单同步进本会话；你在设置里加/删模型，不用重开会话，下一次派发就生效。想手工管理这份清单时把它关掉，`subagent_policy` 的显式 `routes` 就不会被覆盖。
- 插件还会在 `agent/created` 时给缺少记录的新顶层会话自动回填；子代理仍按官方逻辑继承父会话的决定。

## 边界

关掉本卡核心行（房间与派活）后，`create_room` / `send_task` / `read_reply` / `report` 等工具消失，组长无法再派活；团队浮框仍能显示已有房间。关掉「会话插件开关」只影响对话页签「插件」，其它行与官方插件页不受影响。

实现笔记见 `docs/INTERNALS.zh.md`；本地链接安装，版本见标题旁。

## 房间讨论：主持人 + 轮次（0.7.0）

`create_room` 新增两个参数，也可以直接写在房间表里：

- `host`：主持人。成员 id，或 `"leader"`（默认）。主持人每一轮**最后发言**并负责收尾；默认 `leader` 就是创建房间的模型（用户最后跟它对话）。
- `rounds`：最大讨论轮数（1 到 20，默认 1）。一轮 = 非主持人成员按房间顺序依次发言，主持人最后发言。

新工具 `room_round`（由主持人调用）：

- 按顺序把 `message` 和上一轮所有人的发言发给每个成员，**等每个成员这一轮真正跑完**再发下一个；
- 主持人若是成员，就排在最后；主持人若是 leader（默认），leader 自己不会被 prompt，它读完成员发言后直接回复用户；
- 到 `rounds` 轮后再调用会被拒绝，并提示「该收尾了」；
- 返回每个成员的 `status`（done / running / failed / offline）和文本。

成员启动提示词里已经写明：收到以 `[房间讨论` 开头的消息就是房间的一轮，直接用实质观点回答，最多 200 字，不要转述别人。

## 租约豁免：deepseek-account 与免费模型（0.7.0）

新增两个配置，默认值如下：

- `leaseExemptProviders` 默认 `["deepseek-account"]`：这个 provider 单独计费、上下文互不干扰，完全不做并发限制（同一个模型也可以同时跑多个任务）。
- `leaseExemptModels` 默认 `[]`：按 `provider/model` 豁免，例如 `["workbuddy/hy4flash-free"]`，用于不在乎上下文缓存、可以无限并发的免费模型。

`model_lease status` 会显示这两项当前值。

## 团队管理：换组长 / 加代理 / 直接派任务（0.8.x）

宿主服务 `agentOrg`（dsh-fleet-ui 的面板按钮调用它）和同名工具 `team_admin`：

- `promote`：把一个一级成员升为房间组长。registry 的 `leader` 指向它、`host` 改成它；旧组长保留为 `ex-leader` 成员仍然可见；新组长当时不在线时，角色说明记在 registry，下一条发给它的消息会带上。`report`、`room_round`、群聊页都跟着 registry 走。
- `spawn`：在活着的父会话下直接开一个新 native 子代理，可选 `provider/model`；父会话属于某个房间时，新代理自动加入房间成员表，之后的轮次会带上它。
- `dispatch`：把任务直接发给某个成员/组长会话，不经过组长模型；先找房间里任何活着的成员作为唤醒者，所以组长掉线也能把成员叫起来。
- `interrupt`：中断某个代理当前回合，不把它从树里摘除。

面板（dsh-fleet-ui）里每行右侧的「⋯」打开这些操作：升为组长 / 派任务 / ＋新代理 / 停止。

注意：内核没有单个删除子代理的 API；删除只能整棵树 drain 或删磁盘日志，而且 leader 的子代理目录是只追加日志，会留下 `diagnostic` 行。

## 团队卡只装核心（0.8.x）

`agent-org` 的 bundle patch 现在只插 `agent-org` / `fleet-ui` / `team-ui` 三行；`plugin-drawers`、`plugin-doctor`、`usage-ledger` 各自声明 `dsh.bundle.patch`，作为独立插件安装/发布，不再塞进团队卡。后续新插件同理：必须的才进团队卡，其余单独发。
