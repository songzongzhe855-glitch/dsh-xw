# dsh-xw-fleet

Adds a **non-modal floating 「曦薇团队」 panel** pinned to the left edge, plus a
pinnable sidebar page and a tiny 「团队·N」 badge on the room leader's own sidebar
row. All three render the same three-level tree: the room leader on top, the
room's first-level agents under it, and each agent's own subagents on the third
level. Clicking a member in the floating panel opens that Session and **leaves
the panel open**, so moving between subagents is one click each — no
close-then-reopen round trip. The 编队 tab stays dsh-context's.

## What it draws

```
xiwei · D:\DSH插件
● 曦薇主管会话                          deepseek-flash (max)   646.6M · 100%   [编队]
  ● 插件一·自主更新  dsh-xw-doctor   deepseek-flash (max)   33k · 3%       [编队]
    ● 二级代理 …                        deepseek-flash (max)   —              [编队]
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
  `dsh-xw-agents` member's title is the preamble's first line, which says nothing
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
* Read-only: a failing request paints this panel's error line, never the native
  UI. Empty state and warnings are localized; a broken locale service falls back
  to the built-in Chinese dictionary.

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
  (`agent-org-reports.json`, written by dsh-xw-agents and drained by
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
                    event folding, edge building
client.js           Client half: 「团队」tab + sidebar page + leader-row badge;
                    the legacy fleet drawing is kept but registered nowhere
                    fleet drawing component is kept but registered nowhere
lib/graph.js        pure model: rooms → tree, root resolution, edges, truncation
lib/cockpit.js      pure model: report inbox aggregation, preset normalization
locale/zh.json      Chinese dictionary (also embedded in client.js)
locale/en.json      English dictionary
cordis.patch.yml    one Host row
package.json        dsh.bundle + dsh.client manifests
icon.svg            the plugin glyph
test/graph.test.mjs the family-graph self-check
test/cockpit.test.mjs   the report/preset self-check
test/client.smoke.test.mjs the headless Client render check
test/roster.test.mjs    the Host roster pipeline (rooms → leader → members → subs)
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
bundled runtime under `%USERPROFILE%\.dsh\dsh-runtimes\`. It runs
`node --check` on every source and then `test/graph.test.mjs`, which covers room
normalization, root resolution, family collection, tree order, room folding,
edge aggregation and truncation, wall-clock formatting, and the Host pipeline
(`summarizeEvents` → `buildEdges`).
