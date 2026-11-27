# dsh-xw-agents — 房间与三级代理

给 DSH 加一层**派活与汇报**的结构：leader（会话）分派给**一级代理**（独立文件夹会话，
用户可随时打开），一级代理干粗活用原生 `subagent` 拍**二级代理**。

这个插件不重复官方已有的东西：官方子代理能给成员单独选模型、能连通父子；
它缺的是**同级会话之间的派活与回收**。房间补的就是这一块。

```
leader（你正在对话的这个会话）
 ├─ create_room   → 一级代理：独立文件夹 + 独立模型 + 用户可打开的普通会话
 ├─ send_task     → 追加任务（可非阻塞并发投递）
 ├─ read_reply    → 拉结果、失败原因（冷会话走磁盘）
 └─ report        ← 一级代理主动汇报（含本轮产物清单）

一级代理
 └─ subagent      → 二级代理：原生子代理，继承 cwd，只连父子，天然不可越级
```

## 为什么是"会话"而不是"子代理"当一级

进程内子代理的 `childSessionMeta()` 会把父会话的 `cwd` **原样复制**，所以子代理永远不可能
拥有自己的文件夹；而且子代理不在侧边栏，用户没法打开它插话。一级代理的定义是"用户能
干预的文件夹级会话"，所以它必须是**顶层 session**。二级代理则相反：粗活、不需要用户在场，
原生子代理正好。

## 工具

| 工具 | 作用 |
|---|---|
| `create_room` | 建房间：成员各自的文件夹、模型、首条 brief。重复调用会**认领**已有会话而不是重建 |
| `list_rooms` | 列出房间。合并两条来源：插件 config（`[config]`）与进程注册表（`[live]`），带 `dispatched by`、成员 sessionId、live/status |
| `send_task(to, text, waitMs)` | 派后续任务。`waitMs: 0` 为投递即返回（事件驱动）；成员不在 live 会 `agents.resume` 并重绑 preset |
| `read_reply(from, messages)` | 读成员最后几条回复 + `lastTurnEnd` + `lastError` |
| `report(text)` | 一级代理向**派发它的那个会话**汇报。**没有目标参数**，收件人由注册表推导 |

## 两条结构性保证

**1. 汇报不可能发错人。** `report` 不接受收件人参数：它查注册表拿到"派我来的是谁"，
只投给那个 session。这不是靠 prompt 约束，是接口层没有给错路的可能。

**2. 跨级说话不存在。** 原生 `send_message` 只连父子；一级代理与 leader 是两个独立
root session，谁也够不到谁。二级代理要同步信息只能回它的父级，由一级转达。

派活时 brief 前会固定插入一段契约（`memberPreamble`）：你是谁、哪个房间、哪个成员、
你的 session、你的文件夹、**你的派发者是谁**、以及"需要协调就 report，不要直接找别人"。

## 六个必须记住的内核事实（全踩过）

### 1. 别把 `exec.signal` 传给 `ctx.agents.create()`

`callerSignal` 的 abort 监听器会挂在 agent 的**整个生命周期**上（`agent-loop`
`initializeAgent`：`callerSignal.addEventListener('abort', onCallerAbort)`，abort 后
`wakeDriver` 首行 `if (lifetimeSignal.aborted) return`）。传工具调用的 signal，等于
**工具一结束就把成员会话弄死**；brief 的 `followup()` 不抛错、不启动、不报错，
日志永远只有 session 头。

### 2. 工具集来自 preset **组合**，不是 header 里的名字

`meta.agentPreset` 只写 header。工具要的是在 `ctx.agents.create({ setup })` 里
`await agentPresets.mount(agentCtx, id)`，把 preset 的行挂到该 agent 自己的作用域。
没挂的成员只有 profile 级工具（实测 11 个），**没有 read/write/edit/任何 shell** ——
它会很诚实地回一句"我没有 write 工具"，而任务看起来"跑完了"。

### 3. `followup()` 返回不代表任何事

不给回执、失败也不抛。只能看两个证据：会话 `seq` 增长（`turn/start` 是 turn 的第一个动作）
和 `turn/end` 的 reason。`agent.status` 也不够 —— `wakeDriver` 会**同步**先把 phase 置
running 再 kick，所以 `running` 只证明"唤醒了"，不证明"跑起来了"。

### 4. 会话日志是多帧拼接的 zstd

`zstdDecompressSync` 只解**第一帧**，而 DSH 每次落盘追加一帧 —— 直接解会看到
"只有一个 session 头"，从而误判"turn 没跑"。要按 magic `28 b5 2f fd` 切帧逐段解。
`_tools/session-dump.mjs` 就是这么写的。

### 5. 成员必须显式给路由

不给 `provider`/`model` 的会话启动即失败：`has no provider/model`。
这是设计如此 —— 一级代理**自选模型**正是这个功能的意义，所以不要给它"继承 leader"的默认值
（那等于把功能做回官方）。路由写在房间的 `provider`/`model` 字段或 `models` 覆盖里。

### 6. 注册表必须在投递 brief **之前**发布

brief 里的成员可能几秒内就 `report`，而 `report` 从注册表解析派发者。房间在成员循环**之后**
才登记，会让第一条汇报直接失败：`this session is not a first-level member of any room`。
现在是：房间先登记（空成员表）→ 每个成员建好就登记 → 再投递 brief。

## 持久化

inline 房间（模型现场给的成员列表）**故意不写回插件 config**，所以另建一个 sidecar 索引：

```
~/.dsh/agent-org-rooms.json     # 或 $DSH_HOME / $DSH_PROFILE_DIR 下
{ "lab1": { "root": "...", "leader": "session-…", "members": [ { "id": "a", "sessionId": "…" } ] } }
```

用途：重启后 `send_task("a")` / `read_reply("a")` 仍能按 member id 解析。
文件丢了也不致命 —— 传 sessionId 照样工作。

## 安装与迭代

```
plugin_manager  action: install_bundle  target: D:/DSH插件/dsh-xw-agents
```

Host 插件改完：`set_plugin include:agent-org enabled:false` → `true` 即重新导入，不用重启 App。
客户端插件（`dsh-xw-team`）改完按 `Ctrl+R` 重载渲染进程。

## 实测过的链路

- 一级代理收 brief → 起 turn → 用 `write` 落盘 → 回"已建"（`turn/end completed`）
- 一级代理派二级代理 → 二级在自己（=一级）文件夹写 `l2.txt` → 一级写 `l1.txt` → 汇总回报
- `send_task waitMs:0` 同时投递两个成员 → 各自并发跑完 → `read_reply` 收齐
- 插件重载（成员全部销毁）后按 member id `read_reply` → 走磁盘；`send_task` → 冷恢复并重绑 preset
- `report` 推送到 leader 会话，附带本轮 `write`/`edit` 的产物清单

## 房间工作区：`groupRooms`，默认关

`create_room` 曾经给每个房间建一个工作区（`房间 <id> · <协调者>`），并把成员挂上去。
现在**默认不建**，配置项 `groupRooms: true` 可以打开。

关掉的理由是实测出来的，不是取舍：

- Host 侧记账**是对的**：`workspace.sessionIds.length === 2`，重启后仍然是 2；
  成员的 header `cwd` 也确实是房间根。
- 客户端快照**也是对的**：`useWorkspaces` 里 `lab21:2 lab20:2`；`useSessions.byId` 里这些 id
  都在（共 545 条）；既不在 `archivedSessionIds` 也不在 `pinnedSessionIds`。
- 但侧边栏的**工作区导航不列出插件创建的会话** —— 组行展开是空的，点选该工作区也不展开。

所以开着它只会得到一排永远空的文件夹。房间归属改由三处体现：会话标题 `[房间] ★ 名字`、
侧边栏行首的房间色条（同房同色）、以及 `list_rooms` 的权威列表。

## 已知限制

- **二级代理在 UI 里能看到**：它不在侧边栏，但会出现在一级会话的"编队"面板与子代理切换器里，
  点进去还能干预。当前判断是干预无妨（真正要防的是汇报错人，已结构性解决）。
- **`list_rooms` 的 live 房间没有 provider/model**：注册表只记 id/sessionId/leader，
  所以显示"deployment default route"。
- **路由健康取决于账号**：`deepseek-account/deepseek-flash` 可用；`bigmodel-glm/*` 曾报
  `429 余额不足`；`xxzl/kimi-k3.1-pro` 报 `403 contribution_required`。
  插件本身只负责把请求正确路由到该 provider，并把失败原样回报。
- 房间成员重名时需要 `room` 参数消歧。
