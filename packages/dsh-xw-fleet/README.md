# dsh-fleet-ui

Adds a **non-modal floating 「曦薇团队」 panel** pinned to the left edge, plus a
pinnable sidebar page and a tiny 「团队·N」 badge on the room leader's own sidebar
row. All three render the same three-level tree: the room leader on top, the
room's first-level agents under it, and each agent's own subagents on the third
level. Clicking a member in the floating panel opens that Session and **leaves
the panel open**, so moving between subagents is one click each — no
close-then-reopen round trip. The 编队 tab stays dsh-context's.

Since 0.7.0 the same **「管理」** dialog is reachable from the floating panel, the
**团队** page and the **群聊** page's room roster: one implementation
(`useTeamManage` + `renderTeamManageModal` in `client.js`), three entry points.

## What it draws

```
xiwei · D:\DSH插件
● 曦薇主管会话                          deepseek-flash (max)   646.6M · 100%   [管理][编队]
  ● 插件一·自主更新  dsh-plugin-doctor   deepseek-flash (max)   33k · 3%       [管理][编队]
    ● 二级代理 …                        deepseek-flash (max)   —              [管理][编队]
```

* **Floating panel (left edge, non-modal)** — 272px wide, anchored to the
  **main content area**: left = where the sidebar ends, top = the conversation
  scroller's top edge, which is already **below the session tab row** (对话 / 轨迹 /
  上下文 / 编队). Both are measured from the resident `[data-conversation-scroll]`
  scroller; with no conversation on screen they fall back to sidebar width + 8 and
  top 124px. Height is capped above the composer
  (`100vh - top - 128px`), so it never covers 插件 / 自动化任务 / 上下文洞察 nor the
  tab row. No backdrop: the main area still scrolls and clicks. Header shows
  「组长：<title 12 chars> · N 名成员」. Tree rows expand/collapse — **every branch is
  expanded on the first payload**, and the **Session currently open is highlighted**
  (3px brand left bar + layer-2 background) from the workspace `mainView`
  retention, falling back to the last row opened here. Clicking a member opens it
  and the panel stays; clicking the lead row opens the lead Session. `Esc` and `×`
  close the panel; open/expand state lives in client memory, so switching Sessions
  keeps both.
* **Always-on handle** — a 28px strip at the middle of the left edge with tooltip
  「曦薇团队（点一下开/关）」, so the panel is one click away in any Session.
* **Tree rows** — status dot (`运行中 / 空闲 / 未在线`), name, token occupancy. A row's
  name resolves in a fixed order: the `label` its dispatcher recorded
  (`subagentCatalog`, then the Session's own `subagent` projection), then — for a
  first-level member — its **member id**, never its Session title (a
  `dsh-agent-org` member's title is the preamble's first line, which says nothing
  about its role). A **second-level** row is always short: the dispatch
  `label`/`name` (`reviewer`, `agent-1`…), else the first 8 characters of its
  Session id + `…`; **never** a Session title / first prompt / description (those
  only go in the row's tooltip). The lead title is clipped to ~18 characters and
  its full title stays in the tooltip. Every row also shows its **agent preset**
  as a tiny mode tag beside the name (`standard→标准`, `ptc→工具编程`,
  `minimal→极简`, `cordis→创造`, unknown ids verbatim, hidden when absent) —
  display only, never clickable, so it cannot steal the row's click. The lead row
  is bold and carries a 「组长」 tag; 16px indent per level, `▸/▾` arrow only where
  children exist. All styles come from the theme-token map; no custom font, no
  hard-coded colour.
* **Click a row** → that Session's conversation opens. The Session id is tried
  first (`ctx.uiWorkspace.openSession(id)`); when it throws, the durable
  direct-parent address is used instead
  (`ctx.sessions.subagentAddress(id)`, or
  `{ parentSessionId, childSessionId, mode }` built from the node).
* **每行一个「编队」按钮** (sidebar page) → opens that Session and seeds
  `dsh.conversation.<id> = { view: 'fleet' }` (the same seed dsh-context writes),
  so dsh-context's own fleet tab becomes active. dsh-context is never modified.
* **Read-only** except the 「管理」 dialog: a failing roster request paints this
  panel's error line, never the native UI. Empty state and warnings are
  localized; a broken locale service falls back to the built-in Chinese
  dictionary.

## Registration: one floating panel, one sidebar page, one row badge

* `shell.overlay` (list slot): `{ id: 'xiwei-team.panel', order: 30 }` — the
  non-modal floating panel **and** its always-on handle, mounted once for the
  whole app. Escape/close/refresh are local; nothing blocks the page.
* `sidebar.panellist` (list slot): `{ id: 'xiwei-team', order: 25, label }` — the
  same seat dsh-context uses for 上下文洞察 (`order: 20`). **A newly registered
  panel starts unpinned**: the sidebar shows only pinned rows, and this one waits
  in the 「更多」 menu behind its pin icon — click that pin once if you want the
  row. The pin state is in-memory; a page reload returns it to unpinned. The
  floating panel does not depend on it.
* `main` (root keyed slot): `{ key: 'xiwei-team' }` — the larger page the sidebar
  row selects.
* `sidebar.session.row.trailing` (list slot): `{ id: 'xiwei-team-badge' }` — a tiny
  「团队·N」 (N = room member count) on the **room leader's own** sidebar row only
  (after the time label — it does not take the leading icon seat). Data comes from
  one page-wide `scope: 'rooms'` read cached for 60 s; a failed read or any
  non-leader row renders nothing. Clicking it toggles the floating panel and stops
  the row's own click.
* No public API in this build lets a plugin pin its own panel or persist the pin;
  none is invented here.
* The old `conversation.view` **team tab** (order 35) was removed at the user's
  request — in/out through a tab was too slow. Our plugin registers no
  `conversation.view` entry at all; `fleet` remains dsh-context's. The legacy
  whole-family drawing stays in `client.js` for the archived tree rendering and is
  covered by the smoke test, but it is not mounted.

Every registration sits behind `guard()`, because a throw inside `apply` rolls
back *every* cell this plugin registered; a failed seat is painted into the panel
instead of disappearing into the console.

## Data: one Host route, computed here

`POST api/fleet-ui/graph` — an owner-only Fetch route on Connection's `/api`
channel, mounted by `index.js`. Body `{ sessionId, full?: boolean }`.

The browser cannot compute the family, so the Host half reads three things:

| Source | What it answers |
| --- | --- |
| `agent-org-rooms.json` in the DSH home (read-only) | which room a leader owns, and which sessions are its first-level members — they are independent root sessions with no `parentSession`, so no log can connect them |
| `sessionPersistence.list()` | every stored session header, live or not: `parentSession` is the only link from a subagent to its dispatcher |
| each session's own event log | `tool/call` + `tool/result` pairs, matched by `callId`, are the only record of who dispatched, reported, messaged or built a room |

Response:

```ts
{
  ok: true, rootId, focusId, generatedAt, solo, reason,
  nodes: Node[],      // role: leader | member | sub | solo
  edges: Edge[],      // kind: team | dispatch | task | report | message | return
  rooms: { roomId, label, leaderId, memberIds, messageCount, running, agentCount }[],
  totals: { agents, rooms, running, messages },
  warnings: string[]  // e.g. the room registry could not be read
}
```

`Node` and `Edge` follow the product spec; `items` keep the newest `50` records
(`500` when `full: true`), each text cut to `160` characters (`2000`), and an
edge that lost records is marked `truncated`.

### Roster mode for the sidebar panel

The same route answers `POST { scope: 'rooms' }` with the page the sidebar row
opens (no separate backend):

```ts
{
  ok: true, scope: 'rooms', generatedAt,
  rooms: [{
    roomId, root?,
    leader:  Node,                  // role: 'leader'
    members: Node[],                // role: 'member', memberId = registry member id
  }],
  warnings: string[]
}
// Node: { id, role, name, parentId?, memberId?, route?, mode?, status,
//         model?, effort?, used, window, children: Node[] }
```

The third level comes from `subagents.listDescendants(memberSessionId)`, parented
by each Session's persisted `parentSession`; a member label comes from the
Session's own `subagent` projection (`sessionProjections.stateOf(session,
'subagent')` → `identity.label`), with the Session title as the fallback. The
pipeline never writes anything.

**Cost control.** Only the newest `2000` events per session are folded
(`Session.snapshotEvents(from, to)` is an array slice; a persisted handle reads a
window with `read(offset, length)`), summaries are cached against the live
`seq` or the persistence `revision`, and a response over ~512 KB drops detail
records (never nodes or edges) and sets `truncated`.

## Cockpit additions (second round)

Beyond the read-only family tree the panel is also a small cockpit:

* **Pending-report badges.** The Host half reads the leader's report inbox
  (`agent-org-reports.json`, written by dsh-agent-org and drained by
  `collect_reports`) and never writes it. Each agent card carries a `N` badge,
  coloured by the newest record's kind (done = green, ask = yellow,
  blocked = red); zero shows nothing.
* **Report inbox drawer.** The header button `回报箱 N` opens a portalled drawer
  listing every pending report — time, kind, room/member, the text (expandable),
  the file list — with a manual refresh. It is read-only on purpose: clearing
  reports belongs to the leader's `collect_reports`, not to a viewer.
* **Permission preset switch.** The detail panel shows `权限档 · <current>` and
  offers the presets `permissionPresets.catalog()` reports. Switching goes
  through `POST /api/fleet-ui/action` → `permissionPresets.set(agent.session,
  preset)` for a **live** agent; an offline agent shows the row as unavailable
  and is never resumed just to flip a switch.

Two more routes join the graph route, all on the same authenticated channel:

```
GET/POST /api/fleet-ui/reports   { total, reports[], summary{ bySession, byMember }, warnings[] }
POST     /api/fleet-ui/action    { action: 'set-permission', sessionId, preset } -> { ok, preset, current }
GET      /api/fleet-ui/subagents ?root=<id>  -> { ok, rootId, counts{}, rows[], warnings[] }
POST     /api/fleet-ui/subagents { action: 'stop'|'delete', sessionId, confirm? }
```

A missing or corrupt inbox, or a layer without `permissionPresets`, degrades to
an empty result plus a visible warning — never a thrown error.


## UI rules followed

* **Theme tokens are a closed set.** Only the fourteen `--dsw-alias-*` names
  `Theme.listTokens` reports are used; an unknown custom property invalidates the
  whole declaration that mentions it. Every colour comes from one map.
* **Overlays portal to `document.body`** — the conversation panel clips
  overflow, so a fixed-position dialog inside it would be cut off.
* **Text goes through the Client locale service** (`locale/zh.json`,
  `locale/en.json`, plus built-in fallbacks so a missing locale service still
  renders Chinese instead of failing to register).
* **Polling** runs every 5 s only while the page is visible, stops while hidden,
  and clears its timer, listener and in-flight `AbortController` on unmount.

## Files

```
index.js            Host half: /api/fleet-ui/graph (family + roster mode),
                    event folding, edge building, /api/fleet-ui/subagents
client.js           Client half: 「团队」tab + sidebar page + 群聊 page +
                    子代理 page + leader-row badge; one shared manage dialog
                    (`useTeamManage` / `renderTeamManageModal`) used by the
                    floating panel, the 团队 page and the 群聊 page;
                    the legacy fleet drawing is kept but registered nowhere
lib/graph.js        pure model: rooms → tree, root resolution, edges, truncation
lib/cockpit.js      pure model: report inbox aggregation, preset normalization
lib/subagents.js    pure model: subagent activity fold, newest-first ordering,
                    stop/delete enable rules
locale/zh.json      Chinese dictionary (also embedded in client.js)
locale/en.json      English dictionary
cordis.patch.yml    one Host row
package.json        dsh.bundle + dsh.client manifests
icon.svg            the plugin glyph
test/graph.test.mjs the family-graph self-check
test/cockpit.test.mjs   the report/preset self-check
test/client.smoke.test.mjs the headless Client render check
test/roster.test.mjs    the Host roster pipeline (rooms → leader → members → subs)
test/subagents.test.mjs the subagent page: ordering + enable rules
selftest.ps1        node --check for every source, then the tests
```

## Known limits

* A `subagent` call is matched to the child session by **creation order** (the
  first child created at or after the call), because neither the arguments nor
  the result text carries the child's session id. A parent that dispatches
  several children with identical timing can therefore pair them
  one-off.
* For a session that is not live, `contextUsed` is derived from the last
  `assistant/message` usage (input + cache-read + cache-write) rather than from
  `tokenMeter.contextPressure`; it agrees with the token panel but is an
  estimate, not the service's own pressure figure.
* A tail-only scan cannot see a `session/title` event written long ago; live
  sessions take their title from `sessionTitle.get()`, and a quiet session falls
  back to its registry member id.
* `role: 'solo'` returns the single node with no edges, so the panel can render
  the `还没有编队` state with a name rather than a blank page.
* The leader-row badge depends on the sidebar declaring
  `sidebar.session.row.trailing`. On a build that does not declare it, the
  `ctx.slots.inject` simply never fires — the other entrances are unaffected, and
  nothing is thrown. It also needs the row to hand over `sessionId`; a row without
  it renders nothing.

## Self-test

```powershell
powershell -ExecutionPolicy Bypass -File .\selftest.ps1
```

`node` is not on `PATH` in the desktop deployment; the script falls back to the
bundled runtime under `%USERPROFILE%\.dsh\dsh-runtimes\`. It runs `node --check`
on every source and then every `test/*.test.mjs` **directly** (`node test/x.test.mjs`
— not `node --test`, whose child-process pipes the Windows sandbox denies).
`test/client.smoke.test.mjs` is the headless render check: it drives the real
`client.js` with a fake React and canned Host payloads, including the 0.7.0
page-level 「管理」 entries on the 团队 page and the 群聊 page's room roster.
`test/graph.test.mjs` covers room normalization, root resolution, family
collection, tree order, room folding, edge aggregation and truncation;
`test/cockpit.test.mjs` covers the report inbox and preset normalization;
`test/roster.test.mjs` covers the Host roster pipeline (rooms → leader →
members → subs); `test/subagents.test.mjs` covers the 子代理 page ordering and
stop/delete enable rules.

## 房间群聊页（0.5.0）

左侧栏新增「群聊」页（`sidebar.panellist` id `xiwei-room-chat`，对应 `main` 的 `key: xiwei-room-chat`）：

- 一个房间像微信群一样读：**你发的消息在右边**（组长会话里的 user 消息），**每个代理的发言在左边**（带头像、名字、时间；主持人的气泡标「主持人」）。
- 消息不是另存的副本：宿主半每次轮询把房间注册表里各个会话（组长 + 成员）的日志合并、按时间排序，所以显示的是真实会话记录。
- 成员会话里「收到的任务」那条 user 消息不会被当成某人说的话展示，只显示代理自己的 assistant 文本。
- 底部输入框把你说的话直接投给组长会话（等价于你在组长对话里打字）；组长不在线时报错，不会偷偷 resume 别人的会话。
- 数据来自新路由 `/api/fleet-ui/room-chat`（GET 读、POST 发），2 秒轮询，页面隐藏时暂停。
- 房间元数据（主持人 / 最多几轮）来自 dsh-agent-org 写的房间注册表。

## 团队管理操作（0.6.x）

浮框每行右侧的「管理」按钮打开**页面级居中小弹层**（半透明遮罩 + 居中卡片；Esc 或点遮罩关闭，不影响浮框本身）：

- 标题写明「管理 · <成员名>」，操作按钮 36px 高、13px 字号；「升为组长 ×」是主操作（品牌色描边），「停止」单独放在「危险操作」区（错误色描边）。
- 升为组长 / 停止都要在弹层里做一次明确确认；派任务 / 加代理是带字段标签的表单（任务内容必填），提交中按钮禁用并显示「执行中…」。
- 成功 / 失败都留在弹层里显示（失败可重试）；成功后自动刷新名单，弹层停留在成功状态，点「完成」关闭。
- 「管理」按钮的 pointerdown / click 都 `stopPropagation`，不会触发父行的「打开会话」。
- 目标解析双保险：每个名单节点现在都带 `roomId`（组长 / 成员 / 二级代理）；万一旧数据缺失，客户端会按节点 id 在房间树里反查归属，再不行才报「没有房间归属」。
- 这些操作走 `/api/fleet-ui/action` 的 `promote-agent` / `spawn-agent` / `dispatch-task` / `interrupt-agent`，最终落到 dsh-agent-org 的 `agentOrg` 服务，所以房间注册表和内核树始终一致。

群聊页发送也改走 `agentOrg.dispatch`：组长掉线时可以通过房间里其他活着的成员唤醒它，并且会把「你已被升为组长」的角色说明放在下一条消息前面。

## 子代理管理页（0.6.4）

左侧栏新增「子代理」页（`sidebar.panellist` id `xiwei-subagents`，order 27，紧挨「群聊」；
对应 `main` 的 `key: xiwei-subagents`）。它列**当前会话树里的全部子代理**，不另建目录。

- **排序**：按「最后活动时间」从新到旧。这个时间是该子代理日志里最后一个事件的
  `time`（`SessionEvent.time`），没有事件时退回 `header.createdAt`。**不能用**
  `sessionPersistence.list()` 的 header：那只有 `createdAt` 和一个不透明 `revision`；
  也不能用 UI 的 `updatedAt`，它折叠的是 `lastPromptAt`，只在 **user  authored**
  消息时前进，被 `send_message` 唤醒的子代理永远不刷新。
- **每行**：名字（`subagentCatalog` 的 label → `name` → 会话标题 → 短 id）、截短的 session id、
  父会话 id、mode（`continuable` / `one-shot` / `external` / `unknown`）、状态
  （`running` / `idle` / `detached` / `offline`）、最后活动时钟、最后一条可见消息
  （`user/message` / `assistant/message` 的文本；没有则显示标题）。
- **数据来源**：`GET /api/fleet-ui/subagents?root=<id>`。宿主半用
  `subagents.listDescendants(root)` + `sessions` + `agents`（`status === 'running'`）+
  `sessionPersistence`（`list`/`stat` 拿 header 与 `eventCount`）+ `sessionProjections`
  的 `subagentCatalog`（label 权威来源）+ `sessionTitle`。当前会话 id 由页面传入
  （取不到时退回最新的顶层会话）。20 秒轮询，页面隐藏时暂停。

### 两个操作，以及内核限制（不是猜的）

| 按钮 | 实际调用 | 结果 |
| --- | --- | --- |
| 停止 | `subagents.interrupt(id, { kind: 'user' })` | **只停当前回合**；子代理仍驻留、仍在目录里、仍可 `send_message` 续聊 |
| 删除 | `dsh-session-delete` 的 `deleteSession(deps, id)` | 删**磁盘**日志 / 投影缓存 / 工作区归属；**活着的行一律禁用** |

如实标注的三条内核事实：

1. **没有单个 detach/delete API**。`agents` / `sessions` / `sessionPersistence` / `subagents`
   四个服务都没有 delete/remove：能整棵树停的只有 `drainDescendants([root])`，它会**连整棵树拆掉**
   并把该树的新准入阻塞（`DRAINING`）到 root 退出注册表，所以**没有**把它做成删除按钮。
2. **目录是只追加日志**。父会话的 `subagentCatalog` 只会 append，释放子代理只是
   `resident.delete`，从不会删掉那一行。所以删掉磁盘后，父会话目录里会留下一条
   `diagnostic: unavailable` 的**残行，无法消除**（页面把它显示成 `detached` 并禁用删除）。
3. 因此「删除」只在**不在活树里、且日志仍在**的行上可用；活行点击会得到
   `409 fleet-ui/session-live` 和「先停止；内核没有单个 detach/delete API」的提示。

删除依赖 `dsh-session-delete` 已安装：它是**运行时按需 import**（不写死成依赖，
两个插件可以各自独立安装），缺失时返回 `503 fleet-ui/session-delete-missing` 并提示去装。

### 实测（2026-12-12，GUI 真机）

reload 后在活的主会话里打开「子代理」页：读到 `共 45 个 · 运行中 0 · 可删除 31`，
行按最后活动从新到旧（01:13 → 01:04 → 00:58 → 前一日 23:31…），每行显示
`continuable · detached · 时间 · 父 session` 与最后消息预览；已结束行的「停止/删除」
可点、活行禁用。截图 `_shots/fleet-ui-subagents-2026-12-12.png`。未真实删除任何用户子代理。
两个插件的职责不重叠：本插件只做列表与开关，删除逻辑完全复用对方注入式的
`deleteSession(deps, id)`，不复制它的实现。

## 页面级「管理」入口（0.7.0）

浮框里的「管理」弹层不再只属于浮框：**团队全页每行**、**群聊页的房间成员条**都直接有这个按钮。

- **一份实现，三个入口**：`client.js` 抽出 `useTeamManage`（弹层状态机：菜单 → 升为组长 /
  派任务 / ＋新代理 / 停止 → 确认 → 成功 / 失败）与 `renderTeamManageModal`（页面级居中弹层）。
  浮框、`main` 的「曦薇团队」页、「群聊」页都调用同一份；没有第二份复制的弹层逻辑。
  操作仍走 `POST /api/fleet-ui/action` 的 `promote-agent` / `spawn-agent` / `dispatch-task` /
  `interrupt-agent`，成功后各自刷新数据：浮框和团队页重读 `scope: 'rooms'`，群聊页重读
  `/api/fleet-ui/room-chat`。
- **团队全页**：组长 / 一级成员 / 二级代理每一行都在「编队」旁多一个「管理」按钮；
  按钮的 `pointerdown` / `click` 都 `stopPropagation`，不会落成行点击把它当「打开会话」。
- **群聊页**：副标题下新增「房间成员」条，只列**当前选中房间**的组长 + 注册表成员。数据就是
  `/api/fleet-ui/room-chat` 已有的 `room.leader` / `room.leaderTitle` /
  `room.members[].{id,sessionId}`，不额外请求、也不伪造：成员没有 `sessionId` 时不渲染该行、
  不给按钮；页面没有房间数据时整条不出现。成员行**不显示在线状态点**——room-chat 载荷没有状态
  字段，不拿别处的数据冒充。
- **文案与确认流程与浮框完全一致**（升为组长 / 停止各要一次确认，派任务 / 加代理是带标签表单，
  提交中禁用并显示「执行中…」，成功 / 失败留在弹层里）。Esc 由弹层独占
  （capture + `stopImmediatePropagation`），不会连带关掉浮框。
- **测试**：`test/client.smoke.test.mjs` 新增 6 条断言——团队页每行 1 个「管理」（共 3 个）、
  团队页打开同一弹层、群聊条行数与无 `sessionId` 成员的过滤、群聊页打开同一弹层、
  组长的菜单不含「升为组长」、无房间时不出现成员条与按钮。
- **未真机验证**：本次只做到代码 + 单测（`node --check` 与全部 5 个测试文件通过）。控制台里
  真实点击「管理」、真实执行升为组长 / 派任务 / 加代理 / 停止，需要用户在重载插件后点一次确认
  （上一轮 0.6.3 的真机记录：弹层与升为组长已实测通过；这次新增的两个入口尚未点过）。

## 换组长语义与「移出团队」（0.7.1，真机实测）

- **升为组长 = 真正的撤职换人**：新组长成为房间组长的会话，用户之后直接跟它对话；旧组长降为
  `ex-leader` 普通成员（`retired: true`），它的旧子代理树不再画进团队页——否则被 fork 出来的
  新成员和旧树里的原成员会重复显示。
- **确认弹层给两个选择**：「确认升为组长」（旧组长留任普通成员）和「升为组长并开除旧组长」
  （旧组长中断 + 归档，之后一点消息都收不到）；提示文案写明「旧组长被撤职、不会再收到新组长的
  任何回复」，native 房间还会先说明成员会脱离旧组长的子代理树。
- **「移出团队」**：成员行（不是组长行）的「危险操作」区新增此操作，确认后调
  `dismiss-agent`，把成员从房间注册表移除并归档会话；当前组长必须先换人再移出。
- **成员与组长名字**：转换后的成员用注册表的 id/name（`forked: true`），组长用会话标题
  （`[wolf] ★ glm0`），不再显示 fork 里复制过来的旧 subagent 身份标签。
- **群聊历史**：组长 fork 复制进来的 `[agent-org]` 启动提示不再被当成用户气泡渲染。
- **真机验证（2026-12-12）**：临时房间 `promtest` 升职后团队页/侧栏显示 `[promtest] ★ zalpha` +
  「团队·2」徽章；新组长作为根会话调用 `room_round` 成功收集成员回答，旧组长没有收到它的
  最终回答。真实房间 `wolf` 用同样流程转换：`[wolf] ★ glm0` 成为组长、`hy4x` 成为成员、
  旧组长 `ex-leader` 降为成员且旧子代理树隐藏（团队页二级代理从 31 条降到 3 条）。
  测试：client 47 条断言、graph 30 组断言、cockpit/roster/subagents 全过。
