/**
 * dsh-fleet-ui — Client half: a non-modal floating 「曦薇团队」 panel on the left,
 * a sidebar page, and a tiny badge on the room leader's sidebar row.
 *
 * The native subagents that make up a room never appear in the normal sidebar,
 * so the leader's first-level agents (and their own subagents) become invisible
 * once the conversation scrolls away. This half adds three entrances to the same
 * three-level tree:
 *
 *   1. `shell.overlay` id `xiwei-team.panel` — a NON-MODAL floating panel pinned
 *      to the left edge, plus the always-on 28px handle at the middle of the left
 *      edge. No backdrop, so the main area still scrolls and clicks. Clicking a
 *      member opens that Session and the panel stays open; the lead row opens the
 *      lead Session. Escape and × close it; its open/expand state is module
 *      memory, so switching Sessions keeps it. (The `conversation.view` team tab
 *      this replaced was removed at the user's request: too much in/out.)
 *   2. `sidebar.panellist` id `xiwei-team` → `main` keyed cell `key: xiwei-team`
 *      (a new panel starts unpinned; the row waits under 「更多」 until pinned).
 *   3. `sidebar.session.row.trailing` badge 「团队·N」 on the room leader's own
 *      sidebar row only; clicking it toggles the floating panel.
 *
 * A per-row button can seed dsh-context's fleet tab. The 编队 tab stays
 * dsh-context's (we never register `fleet`, and the legacy whole-family drawing
 * below is not mounted).
 *
 * Three rules this file follows, each learned the hard way elsewhere:
 *
 *   1. THEME TOKENS ARE A CLOSED SET. `Theme.listTokens` on this build reports
 *      fourteen `--dsw-alias-*` names. An unknown custom property invalidates the
 *      WHOLE declaration that mentions it, which is how a pill becomes a white
 *      blob. Every colour here comes from `C`.
 *   2. A THROWING REGISTRATION ROLLS BACK EVERY CELL this plugin registered, so
 *      each one is wrapped in `guard()` and a failure is painted into the panel
 *      instead of vanishing into the console.
 *   3. THE DATA IS COMPUTED BY OUR OWN HOST HALF. `api/fleet-ui/graph` in
 *      `scope: 'rooms'` mode answers the roster; this half never reads
 *      dsh-context's projections, so the panel cannot be broken by its internals.
 *
 * @module dsh-fleet-ui/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-fleet-ui',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const Fragment = React.Fragment
    const { useEffect, useMemo, useRef, useState, useCallback } = React

    /**
     * The Host's own UI kit. Everything the team surfaces draw — modal, buttons,
     * switch, tags, status dot, tooltip, empty-state chrome — comes from here, so a
     * panel looks like the app it lives in instead of a hand-rolled lookalike, and
     * so focus, keyboard and z-order behave exactly like the shipped surfaces.
     * Each one is optional: a missing export falls back to a plain element, which
     * keeps an older Host from blanking a whole page.
     */
    let UI = {}
    try {
      UI = require('@deepseek-ai/dsh-client-ui-primitives') ?? {}
    } catch {
      UI = {}
    }
    /** Host component or a `div`/`button` stand-in with the same props forwarded. */
    function ui(name, fallback) {
      const found = UI[name]
      if (typeof found === 'function') return found
      return fallback ?? 'div'
    }

    /** Overlays must portal to `document.body`: the conversation panel clips overflow. */
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      if (ReactDOM !== null && typeof ReactDOM.createPortal === 'function') createPortal = ReactDOM.createPortal
    } catch {
      createPortal = null
    }

    /**
     * A compact button for the dense chrome inside a panel header or a row. It is the
     * Host's own Button at its smallest size, so it keeps the app's hover and focus
     * treatment; without the Host kit it degrades to a plain bordered button.
     *
     * `ghost` is deliberate: the Host's `outline` and `primary` variants paint from
     * tokens this build's theme does not define (measured in the running app — a
     * `primary` button renders as a grey block), so the visible border and text colour
     * are set here from the tokens that do resolve.
     */
    function OverlayButton(props) {
      const Button = ui('Button', 'button')
      const { children, style, ...rest } = props
      return h(Button, {
        type: 'button',
        variant: 'ghost',
        size: 'sm',
        ...rest,
        style: {
          background: 'transparent',
          border: '1px solid var(--dsw-alias-border-l1)',
          color: 'var(--dsw-alias-label-secondary)',
          fontSize: '11px',
          lineHeight: '16px',
          minHeight: '22px',
          padding: '0 6px',
          ...style,
        },
      }, children)
    }

    // --------------------------------------------------------------- theme

    /** The fourteen live tokens. Nothing outside this map may appear in a style. */
    const C = {
      base: 'var(--dsw-alias-bg-base)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      overlay: 'var(--dsw-alias-bg-overlay)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      brand: 'var(--dsw-alias-brand-primary)',
      label1: 'var(--dsw-alias-label-primary)',
      label2: 'var(--dsw-alias-label-secondary)',
      error: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    }

    /** Edge kind → colour, shared by the arcs, the legend and the dialog. */
    const KIND_COLOR = {
      team: C.brand,
      dispatch: C.warn,
      task: C.error,
      report: C.success,
      message: C.label1,
      return: C.idle,
    }

    /** Shape of the arcs by kind: dispatches go down, reports come back up. */
    const KIND_ORDER = ['team', 'dispatch', 'task', 'report', 'message', 'return']

    const ROLE_COLOR = { leader: C.brand, member: C.success, sub: C.warn, solo: C.idle }
    const STATUS_COLOR = { running: C.success, idle: C.warn, offline: C.idle }

    // -------------------------------------------------------------- locale

    const NS = 'fleetUi'

    const ZH = {
      'tab.fleet': '编队',
      'team.panel': '曦薇团队',
      'team.handleTip': '曦薇团队（点一下开/关）',
      'team.more': '管理',
      'team.manage': '管理',
      'team.promote': '升为组长',
      'team.dispatch': '派任务',
      'team.spawn': '＋新代理',
      'team.stop': '停止',
      'team.cancel': '取消',
      'team.confirm': '确认',
      'team.acting': '执行中…',
      'team.labelField': '代理名字',
      'team.taskField': '任务内容（可留空，让它先报到）',
      'team.spawnTitle': '在这个会话下新建子代理',
      'team.fieldModel': '模型',
      'team.modelLoading': '正在读取模型…',
      'team.modelDefault': '使用默认模型',
      'team.modelError': '模型列表读不到：{message}（会用默认模型创建）',
      'team.fieldTaskSpawn': '任务（可留空——创建后它先待命，你随时可以补派）',
      'team.fieldNamePlaceholder': '例如：查资料、写代码',
      'team.reportLabel': '完成任务后额外用 report 回报一次',
      'team.reportHint': '不用勾：它每轮的最终回答会自动回到这个会话；勾选只会在此基础上多一条 report。',
      'team.spawnHint': '它会挂在当前会话之下，成为这个会话的子代理；创建后不会跳走，列表里刷新即可看到。',
      'team.spawned': '已创建独立会话 {id}，请从左侧会话列表打开它。',
      'team.spawnedChild': '已创建「{name}」：它现在是这个会话的子代理，回答会自动回到这里。',
      'team.spawnedFallback': '已创建「{name}」：这一层没有子代理服务，它是一个独立会话，需要单独打开。',
      'team.openCreated': '打开它',
      'team.promoteHint': '把 {name} 设成组长？它会接管这个房间，用户之后直接跟它对话；旧组长被撤职为普通组员，'
        + '不会再收到新组长的任何回复。原生房间的成员会先脱离旧组长的子代理树，变成各自独立的会话。',
      'team.stopHint': '停止 {name} 当前正在跑的回合？不会把它从团队里移除。',
      'team.dismiss': '移出团队',
      'team.confirmPromoteFire': '升为组长并开除旧组长',
      'team.confirmDismiss': '确认移出',
      'team.dismissHint': '把 {name} 移出房间并归档它的会话？它之后不会再收到房间的任何消息；'
        + '日志不会删除，可在归档里找回。当前组长不能直接移出，请先换组长。',
      'team.actionDone': '已执行：{message}',
      'team.actionError': '操作失败：{message}',
      'team.manageTitle': '管理 · {name}',
      'team.managePick': '选择要对这个成员执行的操作',
      'team.dangerZone': '危险操作',
      'team.fieldName': '代理名字（可选）',
      'team.fieldTask': '任务内容',
      'team.fieldTaskRequired': '任务内容（必填）',
      'team.submit': '确认执行',
      'team.done': '完成',
      'team.okTitle': '操作成功',
      'team.errTitle': '操作失败',
      'team.confirmPromote': '确认升为组长',
      'team.confirmStop': '确认停止',
      'team.noRoom': '这条名单没有房间归属，无法执行；刷新后再试',
      'team.overlayTitle': '曦薇团队',
      'team.overlayMeta': '组长：{leader} · {n} 名成员',
      'team.leaderTag': '组长',
      'team.close': '关闭',
      'team.overlayEmpty': '当前没有可显示的团队',
      'team.overlayError': '读取失败：{message}',
      'team.badge': '团队·{n}',
      'team.badgeTip': '开/关曦薇团队浮框',
      'preset.standard': '标准',
      'preset.ptc': '工具编程',
      'preset.minimal': '极简',
      'preset.cordis': '创造',
      'team.presetTip': '模式：{preset}',
      'team.title': '曦薇团队',
      'team.subtitle': '组长 → 一级代理 → 二级代理；点一行打开它自己的会话',
      'team.loading': '正在读取团队…',
      'team.error': '读不到团队名单：{message}',
      'team.retry': '重试',
      'team.refresh': '刷新',
      'team.empty': '还没有房间：房间注册表里没有可显示的成员。',
      'team.leader': '组长',
      'team.member': '一级代理',
      'team.sub': '二级代理',
      'team.fleet': '编队',
      'team.fleetTip': '打开这一行的编队页',
      'team.openTip': '打开这个会话',
      'team.running': '运行中',
      'team.idle': '空闲',
      'team.offline': '未在线',
      'team.updated': '更新于 {time}',
      'team.counts': '房间 {rooms} · 成员 {members} · 二级 {subs}',
      'team.openedBy.session': '已用会话 ID 打开',
      'team.openedBy.address': '已用子代理地址打开',
      'team.openedBy.none': '打不开：这一层没有 uiWorkspace',
      'team.openedBy.leader': '当前会话，无需跳转',
      'team.warnings': '注意：{message}',
      'team.tokens': '{used} · {pct}%',
      'team.noModel': '未选模型',
      'header.title': '编队族谱',
      'header.backToRoot': '回到组长',
      'header.refresh': '刷新',
      'header.updated': '更新于 {time}',
      'header.root': '组长',
      'stats.line': '房间 {rooms} · 代理 {agents} · 运行中 {running} · 消息 {messages}',
      'state.loading': '正在读取编队…',
      'state.error': '读不到编队数据：{message}',
      'state.retry': '重试',
      'state.empty.title': '还没有编队',
      'state.empty.body': '这个会话不是任何房间的组长或成员，也不属于任何一条派发链。',
      'state.warnings': '注意：{message}',
      'state.truncated': '记录已按体积截断，明细可能不完整。',
      'legend.title': '连线',
      'legend.hint': '点卡片看详情 · 点连线看记录',
      'reports.button': '回报箱',
      'reports.title': '待取回报',
      'reports.count': '{count} 条',
      'reports.empty': '暂无待取回报',
      'reports.refresh': '刷新',
      'reports.close': '关闭',
      'reports.loading': '读取中…',
      'reports.loadingFull': '正在加载完整文本…',
      'reports.error': '读不到回报箱：{message}',
      'reports.meta': '{time} · {kind} · {room} / {from}',
      'reports.files': '文件 {count}',
      'reports.expand': '展开全文',
      'reports.collapse': '收起',
      'reports.chars': '{count} 字',
      'detail.permission': '权限档',
      'detail.pick': '选中代理…',
      'detail.permissionOffline': '不在线',
      'detail.permissionCustom': '自定义',
      'detail.permissionNone': '—',
      'detail.permissionBusy': '切换中…',
      'kindReport.done': '完成',
      'kindReport.blocked': '受阻',
      'kindReport.ask': '追问',
      'kind.team': '建队',
      'kind.dispatch': '派发',
      'kind.task': '任务',
      'kind.report': '汇报',
      'kind.message': '消息',
      'kind.return': '回传',
      'role.leader': '组长',
      'role.member': '一级成员',
      'role.sub': '二级代理',
      'role.solo': '未编队',
      'status.running': '运行中',
      'status.idle': '空闲',
      'status.offline': '离线',
      'bar.title': '上下文占用',
      'bar.hint': '{name} · {used} / {window} tokens · {model}',
      'bar.noData': '无上下文数据',
      'bar.view': '点击定位到该代理',
      'room.members': '{count} 成员',
      'room.messages': '{count} 消息',
      'room.running': '运行 {count}',
      'room.others': '其他房间（{count}）',
      'room.direct': '组长直属',
      'room.subs': '{count} 个二级代理',
      'room.othersHint': '没有消息、也没有活代理的房间折叠在这里',
      'room.collapse': '收起该房间',
      'room.expand': '展开该房间',
      'detail.title': '代理详情',
      'detail.close': '关闭',
      'detail.model': '模型',
      'detail.effort': '推理强度',
      'detail.preset': '预设',
      'detail.dir': '目录',
      'detail.context': '上下文',
      'detail.contextValue': '{used} / {window}',
      'detail.sent': '已发出',
      'detail.received': '已收到',
      'detail.lastActive': '最近活动',
      'detail.session': '会话',
      'detail.messages': '最近消息',
      'detail.noMessages': '这个代理还没有和族内任何代理通信。',
      'detail.thread': '{peer} · {kind} · {count} 条',
      'detail.empty': '点一张卡片看它的详情。',
      'edge.title': '{from} → {to}',
      'edge.meta': '{kind} · {count} 条 · 最近 {time}',
      'edge.loadFull': '加载完整记录',
      'edge.loadingFull': '正在加载完整记录…',
      'edge.empty': '这一对代理之间还没有传递记录。',
      'edge.item': '{time} · {direction} · {kind} · seq#{seq}',
      'edge.last': '最近 {time}',
      'edge.expand': '展开全文',
      'edge.collapse': '收起',
      'edge.close': '关闭',
      'edge.out': '发出',
      'edge.in': '收到',
      'common.loading': '加载中…',
      'common.unknown': '未知',
      'chat.panel': '群聊',
      'chat.glyphTip': '房间群聊',
      'chat.roster': '房间成员',
      'chat.memberTag': '成员',
      'chat.title': '房间群聊',
      'chat.subtitle': '像微信群一样看整个房间：你发的在右边，代理说的在左边，主持人最后收尾。',
      'chat.meta': '{room} · 主持人 {host} · 最多 {rounds} 轮',
      'chat.hostLeader': '组长（你）',
      'chat.hostMember': '成员 {host}',
      'chat.loading': '正在读消息…',
      'chat.empty': '这个房间还没有消息。发一句，让组长开一轮讨论。',
      'chat.noRooms': '还没有房间：先让组长用 create_room 建一个。',
      'chat.error': '读取失败：{message}',
      'chat.retry': '重试',
      'chat.refresh': '刷新',
      'chat.placeholder': '在房间里说一句…（Enter 发送，Shift+Enter 换行）',
      'chat.send': '发送',
      'chat.sending': '发送中…',
      'chat.sent': '已发给组长，等它开一轮。',
      'chat.offline': '组长会话不在线：先在左侧打开它再回来发送。',
      'chat.members': '{count} 名成员',
      'chat.round': '第 {round} 轮',
      'chat.you': '我',
      'chat.leader': '组长',
      'chat.hostTag': '主持人',
      'chat.hint': '主持人最后发言；到第 {rounds} 轮为止，之后由主持人收尾。',
      'chat.select': '选择房间',
      'subagent.panel': '子代理',
      'subagent.glyphTip': '子代理管理',
      'subagent.title': '子代理',
      'subagent.subtitle': '当前会话树里的全部子代理，按最近活动从新到旧排；一行一个，带状态与最后一条消息。',
      'subagent.meta': '共 {total} 个 · 运行中 {running} · 可删除 {deletable}',
      'subagent.parent': '父',
      'subagent.loading': '正在读子代理…',
      'subagent.empty': '这棵树里还没有子代理。',
      'subagent.error': '读取失败：{message}',
      'subagent.retry': '重试',
      'subagent.refresh': '刷新',
      'subagent.stop': '停止',
      'subagent.delete': '删除',
      'subagent.acting': '执行中…',
      'subagent.cancel': '取消',
      'subagent.confirm': '确认',
      'subagent.done': '已执行。',
      'subagent.actionError': '操作失败：{message}',
      'subagent.stopTitle': '停止这个子代理？',
      'subagent.stopBody': '停止 {name} 当前正在跑的回合。它不会被移出目录，之后仍可以用 send_message 续聊；内核没有单个 detach/delete API。',
      'subagent.deleteTitle': '永久删除这个子代理？',
      'subagent.deleteBody': '删除 {name} 的磁盘日志、投影缓存与工作区分属。没有撤销。\n\n注意：父会话的子代理目录是「只追加日志」，删掉磁盘后那里会留下一条 diagnostic: unavailable 的残行，无法消除。',
      'subagent.stopHint': '只停当前回合，不移出目录',
      'subagent.deleteHint': '删除磁盘日志（不可撤销）',
      'subagent.deleteBlocked': '这个子代理还活着：先停止；内核没有单个 detach/delete API',
      'subagent.diagnostic': '目录里有这一行，但日志已经不在了：{reason}',
      'subagent.limit': '内核限制：子代理目录是只追加日志，删磁盘会留下 diagnostic: unavailable 残行；drainDescendants 会连整棵树拆掉并阻塞新准入，所以没有把它做成删除按钮。',
      'subagent.warnings': '{message}',
      'subagent.searchPlaceholder': '搜索名字、ID 或最后一条消息…',
      'subagent.onlyRunning': '只看运行中',
      'subagent.showing': '显示 {shown} / {total}',
      'subagent.noMatch': '没有匹配的子代理：改一下搜索词，或关掉「只看运行中」。',
    }

    const EN = {
      'tab.fleet': 'Fleet',
      'team.panel': 'Xiwei team',
      'team.handleTip': 'Xiwei team (click to toggle)',
      'team.more': 'Manage',
      'team.manage': 'Manage',
      'team.promote': 'Make leader',
      'team.dispatch': 'Send task',
      'team.spawn': '+ New agent',
      'team.stop': 'Stop',
      'team.cancel': 'Cancel',
      'team.confirm': 'Confirm',
      'team.acting': 'Working…',
      'team.labelField': 'Agent label',
      'team.taskField': 'Task (leave empty to just check in)',
      'team.spawnTitle': 'New subagent under this conversation',
      'team.fieldModel': 'Model',
      'team.modelLoading': 'Loading models…',
      'team.modelDefault': 'Use the default model',
      'team.modelError': 'Cannot read the model catalog: {message} (the default model will be used)',
      'team.fieldTaskSpawn': 'Task (optional — it stands by, and you can send one later)',
      'team.fieldNamePlaceholder': 'e.g. research, write code',
      'team.reportLabel': 'Also send one report per finished task',
      'team.reportHint': 'Leave it off: the final answer of each turn already returns to this conversation. Turning it on only adds one extra report on top.',
      'team.spawnHint': 'It is created under the current conversation as its subagent. Creating it never navigates away — the list refreshes in place.',
      'team.spawned': 'Created independent Session {id}; open it from the session list.',
      'team.spawnedChild': 'Created “{name}”: it is now a subagent of this conversation, and its answers return here.',
      'team.spawnedFallback': 'Created “{name}”: this layer has no subagent service, so it is an independent conversation you open separately.',
      'team.openCreated': 'Open it',
      'team.promoteHint': 'Make {name} the leader? It takes over this room and the user talks to it; the old leader is '
        + 'demoted to an ordinary member and stops receiving the new leader\'s answers. In a native room every member '
        + 'is first detached from the old leader\'s subagent tree into its own session.',
      'team.stopHint': 'Stop the current turn of {name}? It stays in the team.',
      'team.dismiss': 'Remove from room',
      'team.confirmPromoteFire': 'Make leader and dismiss old leader',
      'team.confirmDismiss': 'Remove now',
      'team.dismissHint': 'Remove {name} from the room and archive its session? It will receive nothing from the room '
        + 'afterwards; the log is kept and can be restored from the archive. The current leader cannot be removed '
        + 'directly — promote someone else first.',
      'team.actionDone': 'Done: {message}',
      'team.actionError': 'Failed: {message}',
      'team.manageTitle': 'Manage · {name}',
      'team.managePick': 'Choose what to do with this agent',
      'team.dangerZone': 'Dangerous',
      'team.fieldName': 'Agent label (optional)',
      'team.fieldTask': 'Task',
      'team.fieldTaskRequired': 'Task (required)',
      'team.submit': 'Run',
      'team.done': 'Done',
      'team.okTitle': 'Success',
      'team.errTitle': 'Failed',
      'team.confirmPromote': 'Make leader',
      'team.confirmStop': 'Stop now',
      'team.noRoom': 'This row has no room recorded; refresh and try again',
      'team.overlayTitle': 'Xiwei team',
      'team.overlayMeta': 'Lead: {leader} · {n} member(s)',
      'team.leaderTag': 'Lead',
      'team.close': 'Close',
      'team.overlayEmpty': 'No team to show right now',
      'team.overlayError': 'Cannot read: {message}',
      'team.badge': 'Team·{n}',
      'team.badgeTip': 'Toggle the Xiwei team panel',
      'preset.standard': 'Standard',
      'preset.ptc': 'Tool coding',
      'preset.minimal': 'Minimal',
      'preset.cordis': 'Creative',
      'team.presetTip': 'mode: {preset}',
      'team.title': 'Xiwei team',
      'team.subtitle': 'Lead → first-level agents → their own subagents; click a row to open its Session',
      'team.loading': 'Reading the team…',
      'team.error': 'Cannot read the team: {message}',
      'team.retry': 'Retry',
      'team.refresh': 'Refresh',
      'team.empty': 'No rooms yet: the room registry lists no displayable member.',
      'team.leader': 'Lead',
      'team.member': 'First-level agent',
      'team.sub': 'Subagent',
      'team.fleet': 'Fleet',
      'team.fleetTip': 'Open the fleet page for this row',
      'team.openTip': 'Open this Session',
      'team.running': 'running',
      'team.idle': 'idle',
      'team.offline': 'offline',
      'team.updated': 'updated {time}',
      'team.counts': '{rooms} room(s) · {members} member(s) · {subs} subagent(s)',
      'team.openedBy.session': 'opened by Session id',
      'team.openedBy.address': 'opened by subagent address',
      'team.openedBy.none': 'cannot open: no uiWorkspace on this layer',
      'team.openedBy.leader': 'current Session, no jump',
      'team.warnings': 'Note: {message}',
      'team.tokens': '{used} · {pct}%',
      'team.noModel': 'no model',
      'header.title': 'Fleet tree',
      'header.backToRoot': 'Back to lead',
      'header.refresh': 'Refresh',
      'header.updated': 'Updated {time}',
      'header.root': 'Lead',
      'stats.line': 'Rooms {rooms} · Agents {agents} · Running {running} · Messages {messages}',
      'state.loading': 'Reading the fleet…',
      'state.error': 'Cannot read the fleet graph: {message}',
      'state.retry': 'Retry',
      'state.empty.title': 'No fleet yet',
      'state.empty.body': 'This session is not the lead or a member of any room, and it is not part of any dispatch chain.',
      'state.warnings': 'Note: {message}',
      'state.truncated': 'Records were truncated to fit the payload; details may be incomplete.',
      'legend.title': 'Edges',
      'legend.hint': 'Click a card for details · click an arc for its records',
      'reports.button': 'Inbox',
      'reports.title': 'Pending reports',
      'reports.count': '{count}',
      'reports.empty': 'No pending reports',
      'reports.refresh': 'Refresh',
      'reports.close': 'Close',
      'reports.loading': 'Reading…',
      'reports.loadingFull': 'Loading the full text…',
      'reports.error': 'Cannot read the report inbox: {message}',
      'reports.meta': '{time} · {kind} · {room} / {from}',
      'reports.files': '{count} files',
      'reports.expand': 'Show full text',
      'reports.collapse': 'Collapse',
      'reports.chars': '{count} chars',
      'detail.permission': 'Permission',
      'detail.pick': 'Pick an agent…',
      'detail.permissionOffline': 'offline',
      'detail.permissionCustom': 'custom',
      'detail.permissionNone': '—',
      'detail.permissionBusy': 'Switching…',
      'kindReport.done': 'done',
      'kindReport.blocked': 'blocked',
      'kindReport.ask': 'ask',
      'kind.team': 'Room',
      'kind.dispatch': 'Dispatch',
      'kind.task': 'Task',
      'kind.report': 'Report',
      'kind.message': 'Message',
      'kind.return': 'Return',
      'role.leader': 'Lead',
      'role.member': 'Member',
      'role.sub': 'Subagent',
      'role.solo': 'Unfiled',
      'status.running': 'Running',
      'status.idle': 'Idle',
      'status.offline': 'Offline',
      'bar.title': 'Context usage',
      'bar.hint': '{name} · {used} / {window} tokens · {model}',
      'bar.noData': 'No context data',
      'bar.view': 'Click to jump to this agent',
      'room.members': '{count} members',
      'room.messages': '{count} messages',
      'room.running': '{count} running',
      'room.others': 'Other rooms ({count})',
      'room.direct': "Lead's own",
      'room.subs': '{count} subagents',
      'room.othersHint': 'Rooms with no messages and no live agent are folded here',
      'room.collapse': 'Collapse this room',
      'room.expand': 'Expand this room',
      'detail.title': 'Agent detail',
      'detail.close': 'Close',
      'detail.model': 'Model',
      'detail.effort': 'Reasoning',
      'detail.preset': 'Preset',
      'detail.dir': 'Directory',
      'detail.context': 'Context',
      'detail.contextValue': '{used} / {window}',
      'detail.sent': 'Sent',
      'detail.received': 'Received',
      'detail.lastActive': 'Last active',
      'detail.session': 'Session',
      'detail.messages': 'Recent messages',
      'detail.noMessages': 'This agent has not exchanged anything inside the family yet.',
      'detail.thread': '{peer} · {kind} · {count} records',
      'detail.empty': 'Select a card to see its detail.',
      'edge.title': '{from} → {to}',
      'edge.meta': '{kind} · {count} records · last {time}',
      'edge.loadFull': 'Load full records',
      'edge.loadingFull': 'Loading full records…',
      'edge.empty': 'These two agents have not exchanged anything yet.',
      'edge.item': '{time} · {direction} · {kind} · seq#{seq}',
      'edge.last': 'last {time}',
      'edge.expand': 'Show full text',
      'edge.collapse': 'Collapse',
      'edge.close': 'Close',
      'edge.out': 'out',
      'edge.in': 'in',
      'common.loading': 'Loading…',
      'common.unknown': 'unknown',
      'chat.panel': 'Room chat',
      'chat.glyphTip': 'Room chat',
      'chat.roster': 'Room members',
      'chat.memberTag': 'Member',
      'chat.title': 'Room chat',
      'chat.subtitle': 'The whole room like a group chat: your messages on the right, agents on the left, the host wraps up.',
      'chat.meta': '{room} · host {host} · up to {rounds} round(s)',
      'chat.hostLeader': 'Leader (you)',
      'chat.hostMember': 'Member {host}',
      'chat.loading': 'Reading messages…',
      'chat.empty': 'No messages yet. Say something and the leader will open a round.',
      'chat.noRooms': 'No rooms yet: ask the leader to create one with create_room.',
      'chat.error': 'Could not read: {message}',
      'chat.retry': 'Retry',
      'chat.refresh': 'Refresh',
      'chat.placeholder': 'Say something in the room… (Enter sends, Shift+Enter adds a line)',
      'chat.send': 'Send',
      'chat.sending': 'Sending…',
      'chat.sent': 'Sent to the leader; waiting for the round.',
      'chat.offline': 'The leader session is offline: open it on the left, then send again.',
      'chat.members': '{count} member(s)',
      'chat.round': 'round {round}',
      'chat.you': 'Me',
      'chat.leader': 'Leader',
      'chat.hostTag': 'Host',
      'chat.hint': 'The host speaks last; up to {rounds} round(s), then the host wraps up.',
      'chat.select': 'Choose a room',
      'subagent.panel': 'Subagents',
      'subagent.glyphTip': 'Subagent management',
      'subagent.title': 'Subagents',
      'subagent.subtitle': 'Every subagent in the current conversation tree, newest activity first, with its state and last visible message.',
      'subagent.meta': '{total} total · {running} running · {deletable} deletable',
      'subagent.parent': 'parent',
      'subagent.loading': 'Reading subagents…',
      'subagent.empty': 'No subagents in this tree yet.',
      'subagent.error': 'Could not read: {message}',
      'subagent.retry': 'Retry',
      'subagent.refresh': 'Refresh',
      'subagent.stop': 'Stop',
      'subagent.delete': 'Delete',
      'subagent.acting': 'Working…',
      'subagent.cancel': 'Cancel',
      'subagent.confirm': 'Confirm',
      'subagent.done': 'Done.',
      'subagent.actionError': 'Action failed: {message}',
      'subagent.stopTitle': 'Stop this subagent?',
      'subagent.stopBody': 'Stops {name}\'s current turn. It is NOT removed from the catalog and stays continuable with send_message; the kernel has no single-child detach/delete API.',
      'subagent.deleteTitle': 'Delete this subagent permanently?',
      'subagent.deleteBody': 'Removes {name}\'s log on disk, its projection cache and its workspace membership. There is no undo.\n\nNote: the parent\'s subagent catalog is an append-only log, so a `diagnostic: unavailable` row will remain there and cannot be removed.',
      'subagent.stopHint': 'Stops the current turn only; not removed from the catalog',
      'subagent.deleteHint': 'Deletes the log on disk (no undo)',
      'subagent.deleteBlocked': 'This subagent is still live: stop it first; the kernel has no single-child detach/delete API',
      'subagent.diagnostic': 'The catalog names this row but its log is gone: {reason}',
      'subagent.limit': 'Kernel limits: the subagent catalog is an append-only log, so deleting the log leaves a `diagnostic: unavailable` row; and drainDescendants tears down the whole tree and blocks new admission, so it is not wired to the delete button.',
      'subagent.warnings': '{message}',
      'subagent.searchPlaceholder': 'Search name, ID or last message…',
      'subagent.onlyRunning': 'Running only',
      'subagent.showing': 'Showing {shown} / {total}',
      'subagent.noMatch': 'No subagent matches: change the search text or turn off “Running only”.',
    }

    /** Translator over this plugin's own dictionaries; registration is best-effort. */
    function createTranslator(ctx) {
      let bound
      try {
        ctx.locale.register(NS, 'zh', ZH)
        ctx.locale.register(NS, 'en', EN)
        bound = ctx.locale.bind(NS)
      } catch {
        bound = undefined
      }
      return (key, params) => {
        let template
        if (bound !== undefined) {
          try {
            const value = bound(key)
            if (typeof value === 'string' && value !== '' && value !== key) template = value
          } catch {
            // Fall through to the built-in dictionary.
          }
        }
        if (template === undefined) template = ZH[key] ?? key
        if (params === undefined) return template
        return template.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
      }
    }

    // -------------------------------------------------------------- helpers

    const API = 'api/fleet-ui/graph'
    /** Read-only view of the leader's report inbox. */
    const REPORTS_API = 'api/fleet-ui/reports'
    /** The one write this panel offers: switching a live agent's preset. */
    const ACTION_API = 'api/fleet-ui/action'

    /** One room's group chat: GET reads the merged transcript, POST speaks into it. */
    const ROOM_CHAT_API = 'api/fleet-ui/room-chat'

    const POLL_MS = 5000

    /** Report kind → badge/dot colour. Unknown kinds stay neutral. */
    const REPORT_COLOR = { done: C.success, blocked: C.error, ask: C.warn }

    function messageOf(error) {
      return error instanceof Error ? error.message : String(error)
    }

    /** Mirrors `lib/graph.js` — the Client bundle cannot import it. */
    function formatTokens(value) {
      const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
      if (n < 1000) return String(Math.round(n))
      if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
      return `${(n / 1_000_000).toFixed(1)}M`
    }

    function formatClock(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
      const date = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    function formatAgo(ms, now) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
      const delta = Math.max(0, (typeof now === 'number' ? now : Date.now()) - ms)
      if (delta < 45_000) return '刚刚'
      if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
      if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
      return `${Math.floor(delta / 86_400_000)} 天前`
    }

    function formatRatio(used, window) {
      if (typeof used !== 'number' || !Number.isFinite(used) || used <= 0) return 0
      if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return 0
      return Math.max(0, Math.min(1, used / window))
    }

    function modelLabel(node) {
      const provider = node.provider ?? ''
      const model = node.model ?? ''
      if (provider === '' && model === '') return ''
      if (provider === '') return model
      if (model === '') return provider
      return `${provider}/${model}`
    }

    /** Stable non-negative hash, used to fan arcs out deterministically. */
    function hashOf(text) {
      let hash = 0
      for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) % 1_000_003
      return hash
    }

    // -------------------------------------------------------------- portal

    /** A detached host appended to `document.body`, removed on unmount. */
    function Overlay(props) {
      const [host] = useState(() => (typeof document === 'undefined' ? null : document.createElement('div')))
      useEffect(() => {
        if (host === null) return undefined
        host.setAttribute('data-fleet-ui-overlay', '')
        document.body.appendChild(host)
        return () => {
          try {
            document.body.removeChild(host)
          } catch {
            // Already detached.
          }
        }
      }, [host])
      if (host === null) return null
      if (createPortal === null) return props.children
      return createPortal(props.children, host)
    }

    // --------------------------------------------------------------- layout

    const CARD_W = 158
    const CARD_H = 56
    const GAP_X = 22
    const SUB_INDENT = 24
    const SUB_GAP = 8
    const CLUSTER_HEAD = 26
    const CLUSTER_PAD = 12
    const ROOM_GAP = 22
    const TOP_PAD = 10
    const SIDE_PAD = 24
    const ROOT_GAP = 46

    /** The pseudo-room holding the leader's own subagents. */
    const LEAD_CLUSTER_ID = '__lead__'

    /**
     * Room clusters wrap into rows at this canvas width. Kept below the narrowest
     * panel the desktop app gives a conversation (≈800px) so a row of clusters
     * never hangs off the edge where it can be neither clicked nor scrolled to.
     */
    const MAX_CANVAS = 800

    /**
     * The composer and the "进行中的目标" bar float over the panel's bottom edge,
     * so the canvas ends this far below the last card; without it the last row
     * can never be scrolled clear of them.
     */
    const BOTTOM_SAFE = 152

    /** Height of one member column including its whole subagent chain. */
    function columnHeight(node, childrenOf) {
      const kids = childrenOf.get(node.id) ?? []
      if (kids.length === 0) return CARD_H
      let total = CARD_H + SUB_GAP
      for (const kid of kids) total += columnHeight(kid, childrenOf) + SUB_GAP
      return total - SUB_GAP
    }

    /** Extra width the deepest subagent chain needs. */
    function columnIndent(node, childrenOf) {
      const kids = childrenOf.get(node.id) ?? []
      if (kids.length === 0) return 0
      let deepest = 0
      for (const kid of kids) deepest = Math.max(deepest, columnIndent(kid, childrenOf) + SUB_INDENT)
      return deepest
    }

    /** Absolute placement of one member subtree. */
    function placeColumn(node, x, y, childrenOf, out) {
      out.set(node.id, { x, y, w: CARD_W, h: CARD_H })
      let cursor = y + CARD_H + SUB_GAP
      for (const kid of childrenOf.get(node.id) ?? []) {
        placeColumn(kid, x + SUB_INDENT, cursor, childrenOf, out)
        cursor += columnHeight(kid, childrenOf) + SUB_GAP
      }
    }

    /**
     * Lay the whole family out with plain arithmetic.
     *
     * No DOM measurement: the leader is centred at the top, every room is its own
     * full-width cluster, members stand side by side and their subagents hang
     * under them, indented one step per level. Knowing every card's rectangle up
     * front is what lets the SVG layer draw tree lines and message arcs without a
     * second pass.
     * @param {object} data - the Host payload.
     * @param {{ showOthers: boolean, collapsed: Record<string, boolean> }} view - folding state.
     * @returns {object} positions, cluster list, canvas size, and hidden ids.
     */
    function computeLayout(data, view) {
      const nodes = Array.isArray(data?.nodes) ? data.nodes : []
      const byId = new Map(nodes.map((node) => [node.id, node]))
      const childrenOf = new Map()
      for (const node of nodes) {
        if (typeof node.parentId !== 'string') continue
        const list = childrenOf.get(node.parentId)
        if (list === undefined) childrenOf.set(node.parentId, [node])
        else list.push(node)
      }
      const rooms = Array.isArray(data?.rooms) ? data.rooms : []
      const busy = rooms.filter((room) => (room.messageCount ?? 0) > 0 || (room.running ?? 0) > 0)
      const quiet = rooms.filter((room) => !((room.messageCount ?? 0) > 0 || (room.running ?? 0) > 0))
      const visibleRooms = view.showOthers ? [...busy, ...quiet] : busy
      const positions = new Map()
      const clusters = []
      const root = nodes.find((node) => node.role === 'leader') ?? nodes[0]
      const rootHidden = root === undefined
      // Members of a folded room must disappear with it. Without this they are
      // neither placed by a cluster nor hidden, and the orphan row at the bottom
      // of the canvas resurrects them as loose cards outside their room.
      const hidden = new Set()
      const visibleRoomIds = new Set(visibleRooms.map((room) => room.roomId))
      for (const room of rooms) {
        if (visibleRoomIds.has(room.roomId)) continue
        for (const member of nodes) {
          if (member.roomId !== room.roomId) continue
          hidden.add(member.id)
          for (const descendant of collectDescendants(member, childrenOf)) hidden.add(descendant)
        }
      }
      const drafts = []
      const draftOf = (label, roomId, members, pseudo, summary) => {
        const isCollapsed = pseudo ? false : view.collapsed[roomId] === true
        let width = Math.max(CLUSTER_PAD * 2, 180)
        let tallest = 0
        if (isCollapsed) {
          width = Math.max(width, 200)
        } else {
          let content = CLUSTER_PAD * 2
          for (const member of members) content += columnIndent(member, childrenOf) + CARD_W + GAP_X
          width = Math.max(content - GAP_X, 180)
          for (const member of members) tallest = Math.max(tallest, columnHeight(member, childrenOf))
        }
        return {
          label,
          roomId,
          members,
          pseudo,
          isCollapsed,
          summary,
          width,
          height: CLUSTER_HEAD + CLUSTER_PAD * 2 + tallest,
        }
      }
      // The leader's OWN subagents belong to no room: they get a cluster of
      // their own instead of an orphan row at the bottom of the canvas.
      const leaderSubs = root === undefined ? [] : (childrenOf.get(root.id) ?? []).filter((node) => node.role === 'sub')
      if (leaderSubs.length > 0) {
        const ids = new Set(leaderSubs.map((sub) => sub.id))
        let messageCount = 0
        for (const edge of Array.isArray(data?.edges) ? data.edges : []) {
          if (ids.has(edge.from) || ids.has(edge.to)) messageCount += edge.count
        }
        drafts.push(draftOf('组长直属', LEAD_CLUSTER_ID, leaderSubs, true, {
          agentCount: leaderSubs.length,
          messageCount,
          running: leaderSubs.filter((sub) => sub.status === 'running').length,
        }))
      }
      for (const room of visibleRooms) {
        const members = nodes.filter((node) => node.role === 'member' && node.roomId === room.roomId)
        if (members.length === 0) continue
        drafts.push(draftOf(room.label ?? room.roomId, room.roomId, members, false, room))
      }
      // Pack the clusters into rows: a dozen rooms read as a dozen full-width
      // rows of mostly empty space, while rows of clusters stay dense.
      const rows = []
      let rowClusters = []
      let rowWidth = 0
      for (const draft of drafts) {
        const extra = rowClusters.length === 0 ? draft.width : GAP_X + draft.width
        if (rowClusters.length > 0 && rowWidth + extra > MAX_CANVAS) {
          rows.push({ clusters: rowClusters, width: rowWidth })
          rowClusters = []
          rowWidth = 0
        }
        rowClusters.push(draft)
        rowWidth = rowClusters.length === 1 ? draft.width : rowWidth + extra
      }
      if (rowClusters.length > 0) rows.push({ clusters: rowClusters, width: rowWidth })
      let canvasWidth = CARD_W + SIDE_PAD * 2
      for (const row of rows) canvasWidth = Math.max(canvasWidth, row.width + SIDE_PAD * 2)
      let cursorY = TOP_PAD
      if (!rootHidden) {
        positions.set(root.id, { x: canvasWidth / 2 - CARD_W / 2, y: cursorY, w: CARD_W, h: CARD_H })
        cursorY += CARD_H + ROOT_GAP
      }
      for (const row of rows) {
        const rowHeight = row.clusters.reduce((tallest, draft) => Math.max(tallest, draft.height), 0)
        let x = Math.max(SIDE_PAD, (canvasWidth - row.width) / 2)
        for (const draft of row.clusters) {
          clusters.push({
            roomId: draft.roomId,
            label: draft.label,
            pseudo: draft.pseudo,
            x,
            y: cursorY,
            w: draft.width,
            h: draft.height,
            collapsed: draft.isCollapsed,
            summary: draft.summary,
          })
          if (draft.isCollapsed) {
            for (const member of draft.members) {
              hidden.add(member.id)
              for (const descendant of collectDescendants(member, childrenOf)) hidden.add(descendant)
            }
          } else {
            let memberX = x + CLUSTER_PAD
            for (const member of draft.members) {
              placeColumn(member, memberX, cursorY + CLUSTER_HEAD + CLUSTER_PAD, childrenOf, positions)
              memberX += columnIndent(member, childrenOf) + CARD_W + GAP_X
            }
          }
          x += draft.width + GAP_X
        }
        cursorY += rowHeight + ROOM_GAP
      }
      const canvasHeight = Math.max(cursorY + SIDE_PAD, 240)
      // Anything the grid could not place still gets a card, so no family member
      // can vanish from the view.
      for (const node of nodes) {
        if (positions.has(node.id) || hidden.has(node.id) || root === node) continue
        if (node.role === 'member' || node.role === 'sub') {
          positions.set(node.id, { x: SIDE_PAD, y: cursorY, w: CARD_W, h: CARD_H })
          cursorY += CARD_H + 10
        }
      }
      return {
        positions,
        clusters,
        byId,
        hidden,
        quietRooms: quiet,
        busyRooms: busy,
        rootVisible: !rootHidden,
        width: Math.max(canvasWidth, 480),
        height: Math.max(canvasHeight, cursorY) + BOTTOM_SAFE,
        contentBottom: cursorY,
        rootId: root?.id,
      }
    }

    function collectDescendants(node, childrenOf) {
      const out = []
      const stack = [...(childrenOf.get(node.id) ?? [])]
      while (stack.length > 0) {
        const current = stack.pop()
        out.push(current.id)
        for (const child of childrenOf.get(current.id) ?? []) stack.push(child)
      }
      return out
    }

    /** A solid elbow between a parent card and a child card. */
    function treePath(parent, child) {
      const px = parent.x + parent.w / 2
      const py = parent.y + parent.h
      const cx = child.x + child.w / 2
      const cy = child.y
      const mid = py + Math.max(8, (cy - py) / 2)
      if (Math.abs(px - cx) < 1) return `M ${px} ${py} L ${cx} ${cy}`
      return `M ${px} ${py} L ${px} ${mid} L ${cx} ${mid} L ${cx} ${cy}`
    }

    /** A directed arc that leaves the upper card and lands on the lower one. */
    function arcPath(from, to, bulge) {
      const ax = from.x + from.w / 2
      const bx = to.x + to.w / 2
      const downward = to.y >= from.y
      const ay = downward ? from.y + from.h : from.y
      const by = downward ? to.y : to.y + to.h
      const midY = (ay + by) / 2
      const control = (ax + bx) / 2 + (downward ? bulge : -bulge)
      return `M ${ax} ${ay} C ${control} ${midY - 6}, ${control} ${midY + 6}, ${bx} ${by}`
    }

    // ------------------------------------------------------------ components

    const BADGE = {
      alignItems: 'center',
      borderRadius: '999px',
      display: 'inline-flex',
      fontSize: '10px',
      fontWeight: 600,
      gap: '3px',
      lineHeight: '15px',
      padding: '0 7px',
      whiteSpace: 'nowrap',
    }

    const BUTTON = {
      alignItems: 'center',
      background: C.layer2,
      border: `1px solid ${C.border}`,
      borderRadius: '6px',
      color: C.label1,
      cursor: 'pointer',
      display: 'inline-flex',
      font: 'inherit',
      fontSize: '11px',
      gap: '4px',
      lineHeight: '18px',
      padding: '2px 8px',
    }

    function Badge(props) {
      return h('span', { style: Object.assign({}, BADGE, props.style) }, props.children)
    }

    function Tooltip(props) {
      const style = {
        background: C.overlay,
        border: `1px solid ${C.border2}`,
        borderRadius: '8px',
        boxShadow: '0 8px 24px rgba(0,0,0,.28)',
        color: C.label1,
        fontSize: '11px',
        lineHeight: '16px',
        maxWidth: '360px',
        padding: '6px 9px',
        pointerEvents: 'none',
        position: 'fixed',
        whiteSpace: 'normal',
        zIndex: 2147483000,
      }
      const left = Math.min(props.x + 14, (window.innerWidth || 1200) - 380)
      const top = Math.min(props.y + 16, (window.innerHeight || 800) - 140)
      return h(Overlay, null, h('div', { style: Object.assign(style, { left: `${Math.max(8, left)}px`, top: `${Math.max(8, top)}px` }) }, props.children))
    }

    /** Two characters under a bar: enough to tie a bar back to its card. */
    function shortName(node) {
      const raw = String(node.name ?? '').replace(/^\[[^\]]*\]\s*/, '').replace(/^二级\s*·\s*/, '')
      return raw === '' ? '·' : raw.slice(0, 2)
    }

    function BarChart(props) {
      const { nodes, t, onPick, active } = props
      const [hover, setHover] = useState(null)
      const BAR_AREA = 46
      return h(
        'div',
        {
          style: {
            alignItems: 'flex-end',
            display: 'flex',
            flex: '0 0 auto',
            gap: '3px',
            overflowX: 'auto',
            overflowY: 'hidden',
            padding: '2px 0 0',
          },
        },
        ...nodes.map((node) => {
          const ratio = formatRatio(node.contextUsed, node.contextWindow)
          const height = Math.max(2, Math.round(ratio * BAR_AREA))
          const color = ROLE_COLOR[node.role] ?? C.idle
          const isActive = active === node.id
          const unknown = node.contextUsed === null || node.contextUsed === undefined
          return h(
            'div',
            {
              key: node.id,
              style: {
                alignItems: 'center',
                cursor: 'pointer',
                display: 'flex',
                flex: '0 0 auto',
                flexDirection: 'column',
                gap: '1px',
                justifyContent: 'flex-end',
                width: '15px',
              },
              onMouseEnter: (event) => setHover({ node, x: event.clientX, y: event.clientY, ratio }),
              onMouseMove: (event) => setHover({ node, x: event.clientX, y: event.clientY, ratio }),
              onMouseLeave: () => setHover(null),
              onClick: () => onPick(node.id),
            },
            h('div', {
              style: {
                background: color,
                borderRadius: '2px 2px 0 0',
                height: `${height}px`,
                opacity: unknown ? 0.28 : (isActive ? 1 : 0.82),
                width: '10px',
              },
            }),
            h('div', { style: { background: C.border2, height: '1px', width: '10px' } }),
            h('span', {
              style: {
                color: isActive ? C.label1 : C.label2,
                fontSize: '8px',
                lineHeight: '9px',
                maxWidth: '15px',
                overflow: 'hidden',
                whiteSpace: 'nowrap',
              },
              title: String(node.name ?? ''),
            }, shortName(node)),
          )
        }),
        hover === null
          ? null
          : h(
            Tooltip,
            { x: hover.x, y: hover.y },
            h('div', { style: { fontWeight: 600 } }, String(hover.node.name ?? '')),
            h('div', { style: { color: C.label2 } }, `${formatTokens(hover.node.contextUsed)} / ${formatTokens(hover.node.contextWindow)} tokens · ${Math.round(hover.ratio * 100)}%`),
            h('div', { style: { color: C.label2 } }, modelLabel(hover.node) === '' ? t('bar.noData') : modelLabel(hover.node)),
            h('div', { style: { color: C.label2 } }, t('bar.view')),
          ),
      )
    }

    function RoleBadge(props) {
      const role = props.role
      const filled = role === 'leader'
      return h(Badge, {
        style: {
          background: filled ? ROLE_COLOR[role] : 'transparent',
          border: filled ? 'none' : `1px solid ${ROLE_COLOR[role]}`,
          color: filled ? C.base : ROLE_COLOR[role],
        },
      }, props.t(`role.${role}`))
    }

    function StatusDot(props) {
      return h('span', {
        style: {
          background: STATUS_COLOR[props.status] ?? C.idle,
          borderRadius: '999px',
          display: 'inline-block',
          flex: '0 0 auto',
          height: '7px',
          width: '7px',
        },
        title: props.t(`status.${props.status}`),
      })
    }

    function NodeCard(props) {
      const { node, t, selected, focused, pos, onSelect, cardRef, badge } = props
      const ratio = formatRatio(node.contextUsed, node.contextWindow)
      return h(
        'div',
        {
          ref: cardRef,
          onClick: (event) => {
            event.stopPropagation()
            onSelect(node.id)
          },
          style: {
            background: node.role === 'leader' ? C.layer2 : C.layer1,
            border: `1px solid ${selected || focused ? C.brand : C.border}`,
            borderRadius: '8px',
            boxShadow: selected || focused ? `0 0 0 2px ${C.brand}` : 'none',
            boxSizing: 'border-box',
            cursor: 'pointer',
            display: 'flex',
            flexDirection: 'column',
            gap: '3px',
            height: `${pos.h}px`,
            justifyContent: 'center',
            left: `${pos.x}px`,
            padding: '5px 8px',
            position: 'absolute',
            top: `${pos.y}px`,
            width: `${pos.w}px`,
            zIndex: 4,
          },
        },
        // Pending-report badge: one per member, top-right, hidden at zero.
        (badge?.count ?? 0) > 0
          ? h('span', {
            title: `${t('reports.title')} · ${badge.count}`,
            style: {
              alignItems: 'center',
              background: REPORT_COLOR[badge.kind] ?? C.label2,
              borderRadius: '999px',
              color: C.base,
              display: 'inline-flex',
              fontSize: '9px',
              fontWeight: 700,
              height: '14px',
              justifyContent: 'center',
              lineHeight: '14px',
              minWidth: '14px',
              padding: '0 3px',
              position: 'absolute',
              right: '-5px',
              top: '-6px',
              boxShadow: `0 0 0 2px ${C.base}`,
            },
          }, String(badge.count))
          : null,
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '5px', minWidth: 0 } },
          h(StatusDot, { status: node.status, t }),
          h('span', {
            style: {
              color: C.label1,
              flex: 1,
              fontSize: '12px',
              fontWeight: 600,
              lineHeight: '15px',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
            title: String(node.name ?? ''),
          }, String(node.name ?? '')),
          node.role === 'leader' ? h(RoleBadge, { role: 'leader', t }) : null,
        ),
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '5px', minWidth: 0 } },
          node.role === 'leader' ? null : h(RoleBadge, { role: node.role, t }),
          h('span', {
            style: {
              color: C.label2,
              flex: 1,
              fontSize: '10px',
              lineHeight: '13px',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
            title: modelLabel(node),
          }, modelLabel(node) === '' ? t(`status.${node.status}`) : modelLabel(node)),
        ),
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '5px' } },
          h(
            'div',
            { style: { background: C.layer2, borderRadius: '999px', flex: 1, height: '3px', overflow: 'hidden' } },
            h('div', { style: { background: ROLE_COLOR[node.role] ?? C.idle, height: '100%', width: `${Math.round(ratio * 100)}%` } }),
          ),
          h('span', {
            style: { color: C.label2, fontSize: '9px', lineHeight: '11px', whiteSpace: 'nowrap' },
          }, formatAgo(node.lastActiveAt, Date.now())),
        ),
      )
    }

    function RoomCluster(props) {
      const { cluster, t, onToggle } = props
      const room = cluster.summary ?? {}
      return h(
        'div',
        {
          style: {
            background: 'transparent',
            border: `1px dashed ${C.border}`,
            borderRadius: '10px',
            boxSizing: 'border-box',
            height: `${cluster.h}px`,
            left: `${cluster.x}px`,
            position: 'absolute',
            top: `${cluster.y}px`,
            width: `${cluster.w}px`,
            zIndex: 1,
          },
        },
        h(
          'div',
          {
            onClick: () => onToggle(cluster.roomId),
            style: {
              alignItems: 'center',
              cursor: 'pointer',
              display: 'flex',
              gap: '6px',
              height: `${CLUSTER_HEAD}px`,
              padding: `0 ${CLUSTER_PAD}px`,
            },
            title: cluster.collapsed ? t('room.expand') : t('room.collapse'),
          },
          h('span', { style: { color: C.label2, fontSize: '10px' } }, cluster.pseudo ? '·' : (cluster.collapsed ? '▸' : '▾')),
          h('span', { style: { color: C.label1, fontSize: '11px', fontWeight: 600 } },
            cluster.pseudo ? t('room.direct') : `房间 ${cluster.label}`),
          h('span', { style: { color: C.label2, fontSize: '10px' } },
            cluster.pseudo
              ? t('room.subs', { count: room.agentCount ?? cluster.summary?.memberIds?.length ?? 0 })
              : t('room.members', { count: room.agentCount ?? cluster.summary?.memberIds?.length ?? 0 })),
          h('span', { style: { color: C.label2, fontSize: '10px' } }, t('room.messages', { count: room.messageCount ?? 0 })),
          (room.running ?? 0) > 0
            ? h('span', { style: { color: C.success, fontSize: '10px' } }, t('room.running', { count: room.running }))
            : null,
        ),
      )
    }

    function Legend(props) {
      return h(
        'div',
        { style: { alignItems: 'center', display: 'flex', flexWrap: 'wrap', gap: '8px' } },
        h('span', { style: { color: C.label2, fontSize: '10px' } }, `${props.t('legend.title')}：`),
        ...KIND_ORDER.map((kind) => h(
          'span',
          { key: kind, style: { alignItems: 'center', display: 'inline-flex', gap: '3px' } },
          h('span', { style: { background: KIND_COLOR[kind], borderRadius: '999px', display: 'inline-block', height: '2px', width: '14px' } }),
          h('span', { style: { color: C.label2, fontSize: '10px' } }, props.t(`kind.${kind}`)),
        )),
      )
    }

    /**
     * Error boundary for the detail panel.
     *
     * A throw while rendering the panel blanks the whole slot entry, after which
     * the host's own content shows through and clicks land somewhere else. Catching
     * it keeps the tree alive and turns the failure into readable text.
     */
    const PanelBoundary = typeof React.Component === 'function'
      ? class PanelBoundary extends React.Component {
        constructor(props) {
          super(props)
          this.state = { error: null }
        }

        static getDerivedStateFromError(error) {
          return { error }
        }

        render() {
          if (this.state.error !== null) {
            return h('div', {
              style: { color: C.error, flex: '0 0 auto', fontSize: '11px', lineHeight: '17px', padding: '10px', width: '250px' },
            }, `面板渲染失败：${messageOf(this.state.error)}`)
          }
          return this.props.children
        }
      }
      : function PanelBoundary(props) {
        return props.children
      }

    function DetailPanel(props) {
      const { node, edges, byId, t, onClose, onOpenEdge, onSetPermission, permissionOptions, presetBusy, presetError, now } = props
      const [openMessages, setOpenMessages] = useState(true)
      if (node === null || node === undefined) return null
      const related = edges.filter((edge) => edge.from === node.id || edge.to === node.id)
      const ratio = formatRatio(node.contextUsed, node.contextWindow)
      const row = (label, value) => (value === undefined || value === ''
        ? null
        : h(
          'div',
          { style: { display: 'flex', gap: '8px', fontSize: '11px', lineHeight: '18px' } },
          h('span', { style: { color: C.label2, flex: '0 0 auto', width: '58px' } }, label),
          h('span', { style: { color: C.label1, flex: 1, minWidth: 0, overflowWrap: 'anywhere' } }, String(value)),
        ))
      return h(
        'aside',
        {
          style: {
            borderLeft: `1px solid ${C.border}`,
            boxSizing: 'border-box',
            display: 'flex',
            flex: '0 0 auto',
            flexDirection: 'column',
            gap: '6px',
            overflowY: 'auto',
            padding: '10px 12px',
            width: '250px',
          },
        },
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '6px' } },
          h(StatusDot, { status: node.status, t }),
          h('span', { style: { color: C.label1, flex: 1, fontSize: '12px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(node.name ?? '')),
          h(RoleBadge, { role: node.role, t }),
          h('button', { type: 'button', onClick: onClose, style: Object.assign({}, BUTTON, { padding: '0 5px' }), title: t('detail.close') }, '×'),
        ),
        row(t('detail.model'), modelLabel(node) === '' ? t('common.unknown') : modelLabel(node)),
        row(t('detail.effort'), node.reasoningEffort),
        row(t('detail.preset'), node.agentPreset),
        // Permission preset: the plugin's only write. `null` means the agent is
        // not live in this process, which is exactly what the selector explains.
        h(
          'div',
          { style: { display: 'flex', gap: '8px', fontSize: '11px', lineHeight: '18px' } },
          h('span', { style: { color: C.label2, flex: '0 0 auto', width: '58px' } }, t('detail.permission')),
          node.permission === null || node.permission === undefined
            ? h('span', { style: { color: C.label2, flex: 1 } }, t('detail.permissionOffline'))
            : h(
              'select',
              {
                value: node.permission,
                disabled: presetBusy === true || permissionOptions.length === 0,
                onChange: (event) => onSetPermission(node.id, event.target.value),
                style: {
                  background: C.layer2,
                  border: `1px solid ${C.border}`,
                  borderRadius: '4px',
                  color: C.label1,
                  flex: 1,
                  font: 'inherit',
                  fontSize: '11px',
                  minWidth: 0,
                  padding: '1px 4px',
                },
              },
              node.permission === 'custom' ? h('option', { value: 'custom', disabled: true }, t('detail.permissionCustom')) : null,
              ...permissionOptions.map((option) => h('option', { key: option.value, value: option.value }, option.name)),
            ),
        ),
        presetBusy === true
          ? h('div', { style: { color: C.label2, fontSize: '10px', lineHeight: '15px' } }, t('detail.permissionBusy'))
          : null,
        presetError === null || presetError === undefined
          ? null
          : h('div', { style: { color: C.error, fontSize: '10px', lineHeight: '15px', overflowWrap: 'anywhere' } }, String(presetError)),
        row(t('detail.dir'), node.dir),
        row(t('detail.session'), node.id),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', fontSize: '11px', lineHeight: '18px' } },
          h('span', { style: { color: C.label2, flex: '0 0 auto', width: '58px' } }, t('detail.context')),
          h(
            'span',
            { style: { color: C.label1, flex: 1, minWidth: 0 } },
            node.contextUsed === null || node.contextUsed === undefined
              ? t('bar.noData')
              : t('detail.contextValue', { used: formatTokens(node.contextUsed), window: formatTokens(node.contextWindow) }),
            h('div', { style: { background: C.layer2, borderRadius: '999px', height: '4px', marginTop: '3px', overflow: 'hidden' } },
              h('div', { style: { background: ROLE_COLOR[node.role] ?? C.idle, height: '100%', width: `${Math.round(ratio * 100)}%` } })),
          ),
        ),
        row(t('detail.sent'), node.messagesSent),
        row(t('detail.received'), node.messagesReceived),
        row(t('detail.lastActive'), formatAgo(node.lastActiveAt, now) || undefined),
        h(
          'div',
          { style: { borderTop: `1px solid ${C.border}`, marginTop: '4px', paddingTop: '6px' } },
          h(
            'button',
            {
              type: 'button',
              onClick: () => setOpenMessages((value) => !value),
              style: Object.assign({}, BUTTON, { background: 'transparent', border: 'none', color: C.label1, padding: 0, width: '100%' }),
            },
            h('span', { style: { color: C.label2, fontSize: '10px' } }, openMessages ? '▾' : '▸'),
            h('span', { style: { flex: 1, fontSize: '11px', fontWeight: 600, textAlign: 'left' } }, t('detail.messages')),
            h('span', { style: { color: C.label2, fontSize: '10px' } }, related.length),
          ),
          openMessages
            ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '4px' } },
              related.length === 0
                ? h('div', { style: { color: C.label2, fontSize: '11px' } }, t('detail.noMessages'))
                : related.map((edge) => {
                  const outgoing = edge.from === node.id
                  const peer = byId.get(outgoing ? edge.to : edge.from)
                  return h(
                    'button',
                    {
                      key: edge.id,
                      type: 'button',
                      onClick: () => onOpenEdge(edge),
                      style: Object.assign({}, BUTTON, {
                        background: 'transparent',
                        border: 'none',
                        display: 'flex',
                        gap: '5px',
                        padding: '1px 0',
                        width: '100%',
                      }),
                    },
                    h('span', { style: { background: KIND_COLOR[edge.kind] ?? C.idle, borderRadius: '999px', flex: '0 0 auto', height: '2px', marginTop: '8px', width: '12px' } }),
                    h('span', { style: { color: C.label1, flex: 1, fontSize: '11px', overflow: 'hidden', textAlign: 'left', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      t('detail.thread', {
                        peer: String(peer?.name ?? '').replace(/^\[[^\]]*\]\s*/, '') || '?',
                        kind: t(`kind.${edge.kind}`),
                        count: edge.count,
                      })),
                    h('span', { style: { color: C.label2, fontSize: '10px' } }, formatClock(edge.lastAt)),
                  )
                }),
            )
            : null,
        ),
      )
    }

    function EdgeDialog(props) {
      const { edge, byId, t, onClose, onExpandFull, expanding } = props
      const [openItems, setOpenItems] = useState({})
      const from = byId.get(edge.from)
      const to = byId.get(edge.to)
      const items = Array.isArray(edge.items) ? edge.items : []
      const Modal = ui('Modal')
      const title = t('edge.title', {
        from: String(from?.name ?? edge.from).replace(/^\[[^\]]*\]\s*/, ''),
        to: String(to?.name ?? edge.to).replace(/^\[[^\]]*\]\s*/, ''),
      })
      return h(
        Modal,
        {
          open: true,
          onClose,
          title,
          closeLabel: t('edge.close'),
          contentClassName: 'xiwei-edge-body',
        },
        h(
          'div',
          { style: { color: C.label2, display: 'flex', gap: '10px', fontSize: '11px', padding: '0 0 8px' } },
          h('span', null, t('edge.meta', { kind: t(`kind.${edge.kind}`), count: edge.count, time: formatClock(edge.lastAt) })),
          edge.truncated === true ? h('span', { style: { color: C.warn } }, t('state.truncated')) : null,
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '52vh', overflowY: 'auto' } },
              items.length === 0
                ? h('div', { style: { color: C.label2, fontSize: '11px', padding: '10px 0' } }, t('edge.empty'))
                : items.map((item, index) => {
                  const key = `${String(item.seq)}-${index}`
                  const open = openItems[key] === true
                  const fromName = String(from?.name ?? edge.from).replace(/^\[[^\]]*\]\s*/, '')
                  const toName = String(to?.name ?? edge.to).replace(/^\[[^\]]*\]\s*/, '')
                  return h(
                    'div',
                    {
                      key,
                      style: {
                        background: C.layer1,
                        border: `1px solid ${C.border}`,
                        borderRadius: '6px',
                        padding: '5px 8px',
                      },
                    },
                    h(
                      'div',
                      { style: { alignItems: 'center', color: C.label2, display: 'flex', gap: '6px', fontSize: '10px' } },
                      h('span', null, t('edge.item', {
                        time: formatClock(item.time),
                        direction: `${fromName} → ${toName}`,
                        kind: t(`kind.${item.kind ?? edge.kind}`),
                        seq: item.seq,
                      })),
                      h('span', { style: { flex: 1 } }),
                      h('span', null, `${item.chars ?? 0} 字`),
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: () => setOpenItems((current) => Object.assign({}, current, { [key]: !open })),
                          style: Object.assign({}, BUTTON, { background: 'transparent', border: 'none', color: C.brand, fontSize: '10px', padding: 0 }),
                        },
                        open ? t('edge.collapse') : t('edge.expand'),
                      ),
                    ),
                    h('div', {
                      style: {
                        color: C.label1,
                        fontSize: '11px',
                        lineHeight: '17px',
                        marginTop: '2px',
                        overflowWrap: 'anywhere',
                        whiteSpace: open ? 'pre-wrap' : 'normal',
                      },
                    }, String(item.text ?? '')),
                  )
                }),
        ),
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '8px', paddingTop: '10px' } },
          h('span', { style: { color: C.label2, flex: 1, fontSize: '10px' } }, `${edge.id}`),
          h(
            OverlayButton,
            { disabled: expanding, onClick: onExpandFull, style: { opacity: expanding ? 0.6 : 1 } },
            expanding ? t('edge.loadingFull') : t('edge.loadFull'),
          ),
          h(OverlayButton, { onClick: onClose }, t('edge.close')),
        ),
      )
    }

    /** One report row: time · kind · room/member, the text (expandable), and files. */
    function ReportRow(props) {
      const { entry, t, expanded, onToggle } = props
      const color = REPORT_COLOR[entry.kind] ?? C.label2
      const kindKey = t(`kindReport.${entry.kind}`)
      const kindLabel = kindKey.startsWith('kindReport.') ? entry.kind : kindKey
      const files = Array.isArray(entry.files) ? entry.files : []
      return h(
        'div',
        { style: { background: C.layer1, border: `1px solid ${C.border}`, borderRadius: '7px', padding: '6px 8px' } },
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '6px', fontSize: '10px', lineHeight: '14px' } },
          h('span', { style: { background: color, borderRadius: '999px', flex: '0 0 auto', height: '7px', width: '7px' } }),
          h('span', { style: { color, fontWeight: 600 } }, kindLabel),
          h('span', { style: { color: C.label1 } }, entry.room === '' ? '—' : entry.room),
          h('span', { style: { color: C.label2 } }, `/ ${entry.from === '' ? '—' : entry.from}`),
          h('span', { style: { flex: 1 } }),
          h('span', { style: { color: C.label2 } }, `${formatClock(entry.at)}${formatAgo(entry.at, Date.now()) === '' ? '' : ` · ${formatAgo(entry.at, Date.now())}`}`),
        ),
        h('div', {
          style: {
            color: C.label1,
            fontSize: '11px',
            lineHeight: '17px',
            marginTop: '3px',
            overflowWrap: 'anywhere',
            whiteSpace: expanded ? 'pre-wrap' : 'normal',
          },
        }, String(entry.text ?? '')),
        h(
          'div',
          { style: { alignItems: 'center', display: 'flex', gap: '8px', marginTop: '3px' } },
          h('button', {
            type: 'button',
            onClick: onToggle,
            style: Object.assign({}, BUTTON, { background: 'transparent', border: 'none', color: C.brand, fontSize: '10px', padding: 0 }),
          }, expanded ? t('reports.collapse') : t('reports.expand')),
          entry.textTruncated === true ? h('span', { style: { color: C.warn, fontSize: '10px' } }, t('reports.loadingFull')) : null,
          files.length > 0 ? h('span', { style: { color: C.label2, fontSize: '10px' } }, t('reports.files', { count: files.length })) : null,
          h('span', { style: { flex: 1 } }),
          h('span', { style: { color: C.label2, fontSize: '10px' } }, t('reports.chars', { count: entry.chars ?? 0 })),
        ),
        files.length === 0
          ? null
          : h(
            'div',
            { style: { marginTop: '2px' } },
            ...files.map((file, index) => h('div', {
              key: `${index}-${file}`,
              style: { color: C.label2, fontSize: '10px', lineHeight: '15px', overflowWrap: 'anywhere' },
            }, file)),
          ),
      )
    }

    /** The report inbox as a Host modal: read-only, refreshable, closable. */
    function ReportsDrawer(props) {
      const { t, state, onClose, onRefresh } = props
      const [expanded, setExpanded] = useState({})
      const data = state?.data ?? null
      const reports = Array.isArray(data?.reports) ? data.reports : []
      const warnings = Array.isArray(data?.warnings) ? data.warnings.filter((item) => typeof item === 'string' && item !== '') : []
      const error = state?.error ?? null
      const loading = state?.status === 'loading'
      const Modal = ui('Modal')
      return h(
        Modal,
        {
          open: true,
          onClose,
          title: t('reports.title'),
          description: t('reports.count', { count: data?.total ?? reports.length }),
          closeLabel: t('reports.close'),
          contentClassName: 'xiwei-reports-body',
          footer: h(
            'div',
            { style: { alignItems: 'center', display: 'flex', gap: '8px' } },
            h('span', { style: { color: C.label2, flex: 1, fontSize: '11px' } }, data?.generatedAt === undefined ? '' : t('header.updated', { time: formatClock(data.generatedAt) })),
            h(OverlayButton, { onClick: onRefresh }, loading ? t('reports.loading') : t('reports.refresh')),
            h(OverlayButton, { onClick: onClose }, t('reports.close')),
          ),
        },
        error === null
          ? null
          : h('div', { style: { color: C.error, fontSize: '11px', lineHeight: '17px', padding: '0 0 6px' } }, t('reports.error', { message: error })),
        warnings.length === 0
          ? null
          : h('div', { style: { color: C.warn, fontSize: '10px', lineHeight: '15px', padding: '0 0 6px' } },
            t('state.warnings', { message: warnings.slice(0, 2).join('；') })),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '52vh', overflowY: 'auto' } },
          reports.length === 0
            ? h('div', { style: { color: C.label2, fontSize: '11px', padding: '14px 0', textAlign: 'center' } }, t('reports.empty'))
            : reports.map((entry) => h(ReportRow, {
              entry,
              expanded: expanded[entry.key] === true,
              key: entry.key,
              onToggle: () => setExpanded((current) => Object.assign({}, current, { [entry.key]: current[entry.key] !== true })),
              t,
            })),
        ),
      )
    }

    function EmptyState(props) {
      return h(
        'div',
        { style: { alignItems: 'center', color: C.label2, display: 'flex', flex: 1, flexDirection: 'column', gap: '6px', justifyContent: 'center', padding: '40px 20px', textAlign: 'center' } },
        h('div', { style: { color: C.label1, fontSize: '13px', fontWeight: 600 } }, props.title),
        h('div', { style: { fontSize: '11px', lineHeight: '18px', maxWidth: '360px' } }, props.body),
      )
    }

    function Skeleton(props) {
      const bar = (width, height, key) => h('div', {
        key,
        style: { background: C.layer2, borderRadius: '6px', height: `${height}px`, width },
      })
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '16px' } },
        h('div', { style: { color: C.label2, fontSize: '11px' } }, props.t('state.loading')),
        bar('100%', 14),
        bar('72%', 12),
        bar('86%', 12),
        bar('54%', 12),
      )
    }

    // ------------------------------------------------------------ the view

    /**
     * The 编队 panel.
     *
     * Owner props are `inspectCall` / `viewRequest` / `openView` /
     * `completeViewRequest`; the standard props supply `sessionId`. The focus is
     * the Session this panel is open in, so the same family renders identically
     * from any member's own conversation.
     */
    function FleetView(props) {
      const t = props.t
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const requestFocus = useMemo(() => {
        const request = props.viewRequest
        if (request === null || typeof request !== 'object') return undefined
        for (const key of ['focus', 'sessionId', 'id', 'target']) {
          const value = request[key]
          if (typeof value === 'string' && value !== '') return value
        }
        return undefined
      }, [props.viewRequest])

      const [state, setState] = useState({ status: 'loading', data: null, error: null })
      const [wanted, setWanted] = useState(false)
      const [selectedId, setSelectedId] = useState(null)
      const [openEdgeId, setOpenEdgeId] = useState(null)
      const [expanding, setExpanding] = useState(false)
      const [showOthers, setShowOthers] = useState(false)
      const [collapsed, setCollapsed] = useState({})
      const [hoverEdge, setHoverEdge] = useState(null)
      const [retryToken, setRetryToken] = useState(0)
      const [viewportWidth, setViewportWidth] = useState(0)
      const [reportState, setReportState] = useState({ status: 'idle', data: null, error: null })
      const [drawerOpen, setDrawerOpen] = useState(false)
      const [presetBusy, setPresetBusy] = useState(null)
      const [presetError, setPresetError] = useState(null)

      /**
       * Read the report inbox. Kept separate from the graph request so a failing
       * inbox degrades a badge, not the whole panel.
       */
      const fetchReports = useCallback(async (full) => {
        setReportState((current) => ({ status: 'loading', data: current.data, error: null }))
        try {
          const response = await fetch(`${REPORTS_API}${full === true ? '?full=1' : ''}`, { method: 'GET' })
          let payload = null
          try {
            payload = await response.json()
          } catch {
            // The status line below stays the diagnostic.
          }
          if (!response.ok || payload?.ok !== true) {
            throw new Error(payload?.error?.message ?? `HTTP ${response.status}`)
          }
          setReportState({ status: 'ready', data: payload, error: null })
        } catch (error) {
          setReportState({ status: 'error', data: null, error: messageOf(error) })
        }
      }, [])

      const scrollRef = useRef(null)
      const nodeRefs = useRef({})
      const focusedFor = useRef(null)
      const tokenRef = useRef(0)
      const abortRef = useRef(null)

      const fetchGraph = useCallback(async (full) => {
        const token = ++tokenRef.current
        try {
          abortRef.current?.abort?.()
        } catch {
          // Ignore an already-settled controller.
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, full: full === true }),
            signal: controller?.signal,
          })
          let payload = null
          try {
            payload = await response.json()
          } catch {
            // The status line below stays the diagnostic.
          }
          if (token !== tokenRef.current) return
          if (!response.ok || payload?.ok !== true) {
            setState({
              status: 'error',
              data: state.data,
              error: payload?.error?.message ?? payload?.message ?? `HTTP ${response.status}`,
            })
            return
          }
          setState({ status: 'ready', data: payload, error: null })
        } catch (error) {
          if (token !== tokenRef.current) return
          if (error instanceof Error && error.name === 'AbortError') return
          setState({ status: 'error', data: null, error: messageOf(error) })
        }
      }, [sessionId])

      /** Switch one live agent's permission preset; a refusal is shown verbatim. */
      const setPermission = useCallback(async (sessionId, preset) => {
        if (typeof sessionId !== 'string' || sessionId === '' || typeof preset !== 'string' || preset === '') return
        setPresetBusy(sessionId)
        setPresetError(null)
        try {
          const response = await fetch(ACTION_API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'set-permission', sessionId, preset }),
          })
          let payload = null
          try {
            payload = await response.json()
          } catch {
            // The status line below stays the diagnostic.
          }
          if (!response.ok || payload?.ok !== true) {
            throw new Error(payload?.error?.message ?? `HTTP ${response.status}`)
          }
          // The graph carries the effective preset, so one refresh paints it.
          await fetchGraph(false)
        } catch (error) {
          setPresetError(messageOf(error))
        } finally {
          setPresetBusy(null)
        }
      }, [fetchGraph])

      // Poll while visible; stop while hidden. The timer and the controller are
      // both cleared on unmount so a closed panel leaves nothing running.
      useEffect(() => {
        if (sessionId === '') {
          setState({ status: 'error', data: null, error: '没有 sessionId' })
          return undefined
        }
        let alive = true
        let timer = null
        const tick = async () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            timer = setTimeout(tick, POLL_MS)
            return
          }
          await Promise.all([fetchGraph(wanted), fetchReports(false)])
          if (!alive) return
          timer = setTimeout(tick, POLL_MS)
        }
        void tick()
        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            if (timer !== null) clearTimeout(timer)
            void tick()
          }
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        return () => {
          alive = false
          if (timer !== null) clearTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          try {
            abortRef.current?.abort?.()
          } catch {
            // Nothing to abort.
          }
        }
      }, [sessionId, wanted, retryToken, fetchGraph, fetchReports])

      const data = state.data
      const layout = useMemo(() => computeLayout(data, { showOthers, collapsed }), [data, showOthers, collapsed])
      // Zoom-to-fit: the tree is drawn in fixed pixel geometry, so a panel
      // narrower than the canvas would crop the outer rooms with no way to reach
      // them. Shrinking the whole canvas keeps every card visible and clickable.
      // The detail column is only mounted while something is selected, so the
      // canvas always gets the full width in the default state; a hair of margin
      // also covers the vertical scrollbar appearing after the first paint.
      const scale = viewportWidth > 0 ? Math.min(1, (viewportWidth - 10) / Math.max(layout.width, 1)) : 1

      /**
       * Centre one card in the scroll viewport.
       *
       * Measured with `getBoundingClientRect` rather than `offsetLeft`: the canvas
       * is zoomed to fit, and rect geometry is the only value that is unambiguous
       * about which side of the zoom it is expressed in.
       * @param container - the scrolling element.
       * @param element - the card to centre.
       */
      const centerOn = (container, element) => {
        if (container === null || element === undefined || element === null) return
        const rect = element.getBoundingClientRect()
        const frame = container.getBoundingClientRect()
        const left = rect.left - frame.left + container.scrollLeft - container.clientWidth / 2 + rect.width / 2
        const top = rect.top - frame.top + container.scrollTop - container.clientHeight / 2 + rect.height / 2
        container.scrollTo({ left: Math.max(0, left), top: Math.max(0, top), behavior: 'smooth' })
      }
      const nodes = Array.isArray(data?.nodes) ? data.nodes : []
      const edges = Array.isArray(data?.edges) ? data.edges : []
      const byId = layout.byId
      const focusId = data?.focusId ?? sessionId
      const rootId = data?.rootId ?? focusId
      const selected = selectedId === null ? null : byId.get(selectedId) ?? null
      const openEdge = openEdgeId === null ? null : edges.find((edge) => edge.id === openEdgeId) ?? null
      const now = Date.now()

      // Measure the viewport so the canvas can be scaled to fit it. The canvas
      // is a fixed-pixel drawing; without this a narrow panel simply cuts the
      // outer rooms off.
      useEffect(() => {
        const container = scrollRef.current
        if (container === null) return undefined
        const measure = () => setViewportWidth(container.clientWidth)
        measure()
        if (typeof ResizeObserver !== 'function') {
          const onResize = () => measure()
          window.addEventListener('resize', onResize)
          return () => window.removeEventListener('resize', onResize)
        }
        const observer = new ResizeObserver(measure)
        observer.observe(container)
        return () => observer.disconnect()
      }, [])

      // Scroll to the focused agent: opening the panel from a member's own
      // conversation must land on that member, not on the leader at the top.
      // Card refs attach only after the first paint, so this retries on a short
      // timer instead of silently staying at the top.
      useEffect(() => {
        if (layout.rootId === undefined) return undefined
        // Wait for the first measurement: centring on a node before the zoom
        // factor is known would scroll to the wrong pixel and then latch.
        if (viewportWidth <= 0) return undefined
        const target = requestFocus ?? focusId
        let cancelled = false
        let tries = 0
        let timer = null
        const run = () => {
          if (cancelled) return
          const container = scrollRef.current
          const element = nodeRefs.current[target]
          if (container === null || element === undefined || element === null) {
            if (tries < 40) {
              tries += 1
              timer = setTimeout(run, 60)
            }
            return
          }
          if (focusedFor.current === target) return
          focusedFor.current = target
          centerOn(container, element)
          try {
            props.completeViewRequest?.()
          } catch {
            // The owner may have no pending request.
          }
        }
        run()
        return () => {
          cancelled = true
          if (timer !== null) clearTimeout(timer)
        }
      }, [layout, focusId, requestFocus, props, viewportWidth, scale])

      const scrollTo = useCallback((id) => {
        const container = scrollRef.current
        const element = nodeRefs.current[id]
        centerOn(container, element)
      }, [layout, scale, viewportWidth])

      const onPick = useCallback((id) => {
        setSelectedId(id)
        scrollTo(id)
      }, [scrollTo])

      const toggleRoom = useCallback((roomId) => {
        setCollapsed((current) => Object.assign({}, current, { [roomId]: current[roomId] !== true }))
      }, [])

      const expandFull = useCallback(() => {
        setExpanding(true)
        setWanted(true)
        // The next poll carries `full: true`; keep the spinner for one round trip.
        setTimeout(() => setExpanding(false), 1400)
      }, [])

      const warnings = Array.isArray(data?.warnings) ? data.warnings.filter((item) => typeof item === 'string' && item !== '') : []
      const solo = data?.solo === true
      const stats = data?.totals ?? null
      // Report inbox: the total feeds the header button, the summary feeds the
      // per-card badge. Both come from the read-only reports route.
      const reportSummary = reportState.data?.summary ?? null
      const reportTotal = reportSummary?.total ?? 0
      const emptyBadge = { count: 0, kind: undefined, at: 0 }
      const badgeOf = (node) => {
        if (reportSummary === null || node === null) return emptyBadge
        const direct = reportSummary.bySession?.[node.id]
        if (direct !== undefined) return direct
        if (typeof node.roomId !== 'string' || node.roomId === '') return emptyBadge
        return reportSummary.byMember?.[`${node.roomId}\u0000${node.memberId ?? ''}`] ?? emptyBadge
      }
      const permissionOptions = Array.isArray(data?.permissionOptions) ? data.permissionOptions : []

      const header = h(
        'div',
        {
          style: {
            alignItems: 'center',
            background: C.base,
            borderBottom: `1px solid ${C.border}`,
            display: 'flex',
            flex: '0 0 auto',
            gap: '8px',
            padding: '6px 10px',
            position: 'sticky',
            top: 0,
            zIndex: 6,
          },
        },
        h('span', { style: { color: C.label1, fontSize: '12px', fontWeight: 600 } }, t('header.title')),
        data?.rootId !== undefined && !solo
          ? h('span', { style: { color: C.label2, fontSize: '10px' } },
            `${t('header.root')} · ${String(byId.get(data.rootId)?.name ?? data.rootId).replace(/^\[[^\]]*\]\s*/, '')}`)
          : null,
        stats === null
          ? null
          : h('span', { style: { color: C.label2, fontSize: '10px' } }, t('stats.line', {
            rooms: stats.rooms ?? 0,
            agents: stats.agents ?? 0,
            running: stats.running ?? 0,
            messages: stats.messages ?? 0,
          })),
        h('span', { style: { flex: 1 } }),
        data?.generatedAt
          ? h('span', { style: { color: C.label2, fontSize: '10px' } }, t('header.updated', { time: formatClock(data.generatedAt) }))
          : null,
        // Fallback selection that does not depend on hitting a card: the tree is
        // zoomed and scrolled, and a pointer target must never be the only way in.
        h('select', {
          value: selectedId ?? '',
          onChange: (event) => {
            const id = event.target.value
            if (id !== '') onPick(id)
          },
          title: t('detail.pick'),
          style: {
            background: C.layer2,
            border: `1px solid ${C.border}`,
            borderRadius: '6px',
            color: C.label1,
            font: 'inherit',
            fontSize: '11px',
            maxWidth: '170px',
            padding: '1px 4px',
          },
        },
          h('option', { value: '' }, t('detail.pick')),
          ...nodes.map((node) => h('option', { key: node.id, value: node.id },
            String(node.name ?? node.id).replace(/^\[[^\]]*\]\s*/, ''))),
        ),
        h('button', {
          type: 'button',
          onClick: () => {
            setDrawerOpen(true)
            void fetchReports(false)
          },
          style: Object.assign({}, BUTTON, reportTotal > 0 ? { borderColor: C.brand } : {}),
          title: t('reports.title'),
        }, `${t('reports.button')} ${reportTotal}`),
        h('button', {
          type: 'button',
          onClick: () => {
            if (data?.rootId !== undefined) scrollTo(data.rootId)
            setSelectedId(data?.rootId ?? null)
          },
          style: BUTTON,
        }, t('header.backToRoot')),
        h('button', {
          type: 'button',
          onClick: () => {
            setRetryToken((value) => value + 1)
          },
          style: BUTTON,
        }, t('header.refresh')),
      )

      if (state.status === 'loading' && data === null) {
        return h('div', { style: { background: C.base, color: C.label1, display: 'flex', flexDirection: 'column', height: '100%', minHeight: '260px' } }, header, h(Skeleton, { t }))
      }

      if (state.status === 'error' && data === null) {
        return h(
          'div',
          { style: { background: C.base, color: C.label1, display: 'flex', flexDirection: 'column', height: '100%', minHeight: '260px' } },
          header,
          h(
            'div',
            { style: { alignItems: 'center', display: 'flex', flex: 1, flexDirection: 'column', gap: '8px', justifyContent: 'center', padding: '24px' } },
            h('div', { style: { color: C.error, fontSize: '12px', lineHeight: '18px', textAlign: 'center' } }, t('state.error', { message: state.error ?? '' })),
            h('button', { type: 'button', onClick: () => setRetryToken((value) => value + 1), style: BUTTON }, t('state.retry')),
          ),
        )
      }

      const body = solo
        ? h(EmptyState, { t, title: t('state.empty.title'), body: t('state.empty.body') })
        : h(
          'div',
          { style: { display: 'flex', flex: 1, minHeight: 0, minWidth: 0 } },
          h(
            'div',
            {
              ref: scrollRef,
              style: { flex: 1, minHeight: 0, minWidth: 0, overflow: 'auto', position: 'relative' },
            },
            h(
              'div',
              {
                style: {
                  height: `${layout.height}px`,
                  position: 'relative',
                  width: `${layout.width}px`,
                  // `zoom` (unlike a transform) also shrinks the LAYOUT box, so the
                  // scroll geometry, hit-testing and the resolver all agree.
                  zoom: scale,
                },
              },
              h(
                'svg',
                {
                  'aria-hidden': true,
                  height: layout.height,
                  style: { left: 0, overflow: 'visible', pointerEvents: 'none', position: 'absolute', top: 0 },
                  viewBox: `0 0 ${layout.width} ${layout.height}`,
                  width: layout.width,
                },
                h(
                  'defs',
                  null,
                  ...KIND_ORDER.map((kind) => h(
                    'marker',
                    {
                      key: kind,
                      id: `fleet-ui-arrow-${kind}`,
                      markerHeight: 7,
                      markerWidth: 7,
                      orient: 'auto',
                      refX: 6,
                      refY: 3,
                      viewBox: '0 0 7 7',
                    },
                    h('path', { d: 'M 0 0 L 7 3 L 0 6 z', fill: KIND_COLOR[kind] }),
                  )),
                ),
                // Tree lines first, then message arcs on top of them but still
                // UNDER the cards: a card is opaque, so an arc that crosses one is
                // hidden by it instead of scribbling over the text.
                ...nodes.map((node) => {
                  const from = layout.positions.get(node.parentId ?? '')
                  const to = layout.positions.get(node.id)
                  if (from === undefined || to === undefined) return null
                  return h('path', {
                    key: `tree-${node.id}`,
                    d: treePath(from, to),
                    fill: 'none',
                    stroke: C.border2,
                    strokeWidth: 1,
                  })
                }),
                ...edges.map((edge, index) => {
                  const from = layout.positions.get(edge.from)
                  const to = layout.positions.get(edge.to)
                  if (from === undefined || to === undefined) return null
                  const bulge = 26 + (hashOf(edge.id) % 30) + Math.min(40, index * 1.5)
                  return h('path', {
                    key: `edge-${edge.id}`,
                    d: arcPath(from, to, bulge),
                    fill: 'none',
                    markerEnd: `url(#fleet-ui-arrow-${edge.kind})`,
                    stroke: KIND_COLOR[edge.kind] ?? C.idle,
                    strokeDasharray: edge.kind === 'team' ? '4 3' : undefined,
                    strokeLinecap: 'round',
                    strokeOpacity: 0.85,
                    strokeWidth: Math.min(5, 1 + Math.log2(edge.count + 1)),
                  })
                }),
              ),
              // Interactive arcs live in a second, transparent layer above the
              // cards so hover and click actually reach them.
              h(
                'svg',
                {
                  height: layout.height,
                  // UNDER the cards (zIndex 2): an arc that crosses a card is
                  // hidden by that card, so it must not be hoverable there either.
                  // UNDER the cards (zIndex 4): a card click can never be
                  // intercepted, and an arc is only clickable where it is visible.
                  style: { left: 0, overflow: 'visible', pointerEvents: 'none', position: 'absolute', top: 0, zIndex: 1 },
                  viewBox: `0 0 ${layout.width} ${layout.height}`,
                  width: layout.width,
                },
                ...edges.map((edge, index) => {
                  const from = layout.positions.get(edge.from)
                  const to = layout.positions.get(edge.to)
                  if (from === undefined || to === undefined) return null
                  const bulge = 26 + (hashOf(edge.id) % 30) + Math.min(40, index * 1.5)
                  const d = arcPath(from, to, bulge)
                  return h(
                    'g',
                    { key: `hit-${edge.id}` },
                    h('path', {
                      d,
                      fill: 'none',
                      stroke: 'transparent',
                      strokeWidth: 14,
                      style: { cursor: 'pointer', pointerEvents: 'stroke' },
                      onClick: () => setOpenEdgeId(edge.id),
                      onMouseMove: (event) => {
                        setHoverEdge({ edge, x: event.clientX, y: event.clientY })
                      },
                      onMouseLeave: () => setHoverEdge(null),
                    }),
                    h('path', {
                      d,
                      fill: 'none',
                      stroke: KIND_COLOR[edge.kind] ?? C.idle,
                      strokeLinecap: 'round',
                      strokeOpacity: 0.9,
                      strokeWidth: Math.min(5, 1 + Math.log2(edge.count + 1)),
                      style: { pointerEvents: 'none' },
                    }),
                  )
                }),
              ),
              ...layout.clusters.map((cluster) => h(RoomCluster, {
                key: `cluster-${cluster.roomId}`,
                cluster,
                t,
                onToggle: toggleRoom,
              })),
              ...nodes.map((node) => {
                const pos = layout.positions.get(node.id)
                if (pos === undefined) return null
                return h(NodeCard, {
                  key: `card-${node.id}`,
                  cardRef: (element) => {
                    nodeRefs.current[node.id] = element
                  },
                  focused: node.id === focusId && focusId !== rootId,
                  badge: badgeOf(node),
                  node,
                  pos,
                  selected: selectedId === node.id,
                  onSelect: onPick,
                  t,
                })
              }),
              layout.quietRooms.length > 0
                ? h(
                  'div',
                  {
                    style: {
                      alignItems: 'center',
                      display: 'flex',
                      gap: '8px',
                      left: `${SIDE_PAD}px`,
                      position: 'absolute',
                      // Sit after the last row, inside the reserved bottom pad, so
                      // the toggle is never covered by the floating composer.
                      top: `${(layout.contentBottom ?? 0) + 10}px`,
                    },
                  },
                  h('button', { type: 'button', onClick: () => setShowOthers((value) => !value), style: BUTTON },
                    `${showOthers ? '▾' : '▸'} ${t('room.others', { count: layout.quietRooms.length })}`),
                  h('span', { style: { color: C.label2, fontSize: '10px' } }, t('room.othersHint')),
                )
                : null,
            ),
          ),
          // Mounted only while a card is selected: an always-present 250px column
          // would take width the zoom-to-fit canvas needs for the outer rooms.
          selected === null
            ? null
            : h(PanelBoundary, null, h(DetailPanel, {
              byId,
              edges,
              node: selected,
              now,
              onClose: () => setSelectedId(null),
              onOpenEdge: (edge) => setOpenEdgeId(edge.id),
              onSetPermission: setPermission,
              permissionOptions,
              presetBusy: presetBusy === selected.id,
              presetError,
              t,
            })),
        )

      return h(
        'div',
        {
          style: {
            background: C.base,
            color: C.label1,
            display: 'flex',
            flexDirection: 'column',
            fontFamily: 'inherit',
            height: '100%',
            // The owner decides the height; a floor keeps the tree readable in a
            // short panel instead of collapsing to nothing.
            minHeight: '260px',
            minWidth: 0,
            overflow: 'hidden',
            position: 'relative',
          },
        },
        header,
        warnings.length > 0
          ? h('div', { style: { color: C.warn, flex: '0 0 auto', fontSize: '10px', lineHeight: '16px', padding: '2px 10px' } },
            t('state.warnings', { message: warnings.slice(0, 2).join('；') }))
          : null,
        data !== null && solo === false
          ? h('div', { style: { flex: '0 0 auto', padding: '0 10px' } }, h(BarChart, { active: selectedId, nodes, onPick, t }))
          : null,
        data !== null && solo === false
          ? h(
            'div',
            { style: { alignItems: 'center', display: 'flex', flex: '0 0 auto', gap: '10px', padding: '2px 10px 4px' } },
            h(Legend, { t }),
            h('span', { style: { color: C.label2, fontSize: '10px' } }, t('legend.hint')),
          )
          : null,
        body,
        hoverEdge === null
          ? null
          : h(
            Tooltip,
            { x: hoverEdge.x, y: hoverEdge.y },
            h('div', { style: { fontWeight: 600 } },
              t('edge.title', {
                from: String(byId.get(hoverEdge.edge.from)?.name ?? hoverEdge.edge.from).replace(/^\[[^\]]*\]\s*/, ''),
                to: String(byId.get(hoverEdge.edge.to)?.name ?? hoverEdge.edge.to).replace(/^\[[^\]]*\]\s*/, ''),
              })),
            h('div', { style: { color: C.label2 } },
              `${t(`kind.${hoverEdge.edge.kind}`)} · ${hoverEdge.edge.count} 条 · ${t('edge.last', { time: formatClock(hoverEdge.edge.lastAt) })}`),
            h('div', { style: { color: C.label2, maxWidth: '320px', overflowWrap: 'anywhere' } },
              String(hoverEdge.edge.items?.[hoverEdge.edge.items.length - 1]?.text ?? '').slice(0, 120)),
          ),
        openEdge === null
          ? null
          : h(EdgeDialog, {
            byId,
            edge: openEdge,
            expanding,
            onClose: () => setOpenEdgeId(null),
            onExpandFull: expandFull,
            t,
          }),
        drawerOpen
          ? h(ReportsDrawer, {
            state: reportState,
            onClose: () => setDrawerOpen(false),
            onRefresh: () => {
              void fetchReports(false)
            },
            t,
          })
          : null,
      )
    }

    // ------------------------------------------------------ the sidebar panel

    const failures = []

    function guard(label, run) {
      try {
        return run()
      } catch (error) {
        failures.push(`${label}: ${messageOf(error)}`)
        console.warn('[dsh-fleet-ui] slot registration failed:', error)
        return undefined
      }
    }

    /**
     * One seat per page, however many times this module is loaded.
     *
     * `ctx.slots.inject` re-fires whenever the slot declaration collapses and
     * comes back, and re-enabling the plugin (or reloading its client bundle)
     * runs `apply` again in the SAME page. Left alone, every run appends another
     * cell, and the sidebar grows one more row each time. Keeping the previous
     * disposer on a page global makes the LAST registration the only one, no
     * matter how often the module is re-instantiated.
     */
    const SEAT_GLOBAL = '__DSH_FLEET_UI_SEATS__'

    /** Claim a named page-wide seat, disposing whatever held it before. */
    function claimSeat(name, install) {
      let registry = null
      try {
        registry = globalThis[SEAT_GLOBAL] ?? null
        if (registry === null) {
          registry = {}
          globalThis[SEAT_GLOBAL] = registry
        }
      } catch {
        registry = null
      }
      const previous = registry?.[name]
      if (typeof previous === 'function') {
        try {
          previous()
        } catch {
          // A stale seat that refuses to unregister must not block the new one.
        }
      }
      const dispose = install()
      if (registry !== null) registry[name] = typeof dispose === 'function' ? dispose : null
      return dispose
    }

    /** Panel id shared by the sidebar row and the layout's root `main` keyed slot. */
    const TEAM_PANEL_ID = 'xiwei-team'

    /** 上下文洞察 registers at 20; the team row sits right beside it. */
    const TEAM_PANEL_ORDER = 25

    /** The roster refreshes while the panel is visible; the read is read-only. */
    const TEAM_POLL_MS = 8000

    /** `ctx.get` that never throws: a missing service degrades one action only. */
    function serviceOf(ctx, name) {
      try {
        return ctx.get(name)
      } catch {
        return undefined
      }
    }

    /**
     * The Host model catalog used by the 新建代理 dialog: one fetch per page life,
     * shared by every surface that can spawn. It is Host-generation data, so a
     * failed load is reported inside the dialog and creation falls back to the
     * default model instead of blocking.
     */
    let modelCatalogCache = null
    let modelCatalogInflight = null

    /** Load the provider-grouped model catalog once. */
    function loadModelCatalog(ctx) {
      if (modelCatalogCache !== null) return Promise.resolve(modelCatalogCache)
      if (modelCatalogInflight !== null) return modelCatalogInflight
      const remote = serviceOf(ctx, 'remote')
      const session = remote === null || remote === undefined ? undefined : remote.session
      if (session === undefined || typeof session.modelCatalog !== 'function') {
        return Promise.reject(new Error('model catalog service unavailable'))
      }
      modelCatalogInflight = session.modelCatalog().then((response) => {
        if (response === null || response === undefined || response.ok !== true) {
          throw new Error(response?.error?.message ?? `modelCatalog ${String(response?.error?.code ?? 'failed')}`)
        }
        modelCatalogCache = response.value
        return response.value
      }).finally(() => {
        modelCatalogInflight = null
      })
      return modelCatalogInflight
    }

    /** Provider groups trimmed down to what a `<select>` needs. */
    function modelGroupsOf(catalog) {
      const groups = catalog !== null && catalog !== undefined && Array.isArray(catalog.groups) ? catalog.groups : []
      return groups
        .filter((group) => group !== null && typeof group === 'object' && Array.isArray(group.models) && group.models.length > 0)
        .map((group) => ({
          id: String(group.id),
          name: typeof group.name === 'string' && group.name !== '' ? group.name : String(group.id),
          models: group.models
            .filter((model) => model !== null && typeof model === 'object' && typeof model.id === 'string')
            .map((model) => ({ id: model.id, name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id })),
        }))
    }

    /** "provider/model" for the catalog's default selection, or ''. */
    function defaultModelOf(catalog) {
      const selection = catalog !== null && catalog !== undefined ? catalog.default : null
      if (selection === null || selection === undefined) return ''
      if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return ''
      return `${selection.provider}/${selection.model}`
    }

    /** The catalog default when it is selectable, else the first advertised route. */
    function preferredModelOf(catalog) {
      const groups = modelGroupsOf(catalog)
      if (groups.length === 0) return ''
      const wanted = defaultModelOf(catalog)
      if (wanted !== '' && groups.some((group) => group.models.some((model) => `${group.id}/${model.id}` === wanted))) {
        return wanted
      }
      return `${groups[0].id}/${groups[0].models[0].id}`
    }

    /**
     * Open a Session the Host has just created, the way a fork does: wait until the
     * roster snapshot carries its id (the create event and the HTTP answer race),
     * then hand it to uiWorkspace.
     * @returns whether a navigation happened.
     */
    async function openCreatedSession(ctx, sessionId) {
      const workspace = serviceOf(ctx, 'uiWorkspace')
      if (workspace === null || workspace === undefined || typeof workspace.openSession !== 'function') return false
      const sessions = serviceOf(ctx, 'sessions')
      for (let attempt = 0; attempt < 20; attempt += 1) {
        let byId
        try {
          byId = sessions?.list?.getSnapshot?.()?.byId
        } catch {
          byId = undefined
        }
        if (byId === undefined || (byId !== null && byId[sessionId] !== undefined)) break
        await new Promise((resolve) => { setTimeout(resolve, 100) })
      }
      workspace.openSession(sessionId)
      return true
    }

    /**
     * The localStorage key dsh-context uses to seed a Session's conversation
     * view. Writing it is the only supported way to make the fleet tab active
     * without touching dsh-context's own code.
     */
    function viewSeedKey(sessionId) {
      return `dsh.conversation.${sessionId}`
    }

    /** Remember which conversation view a Session should open with. */
    function seedConversationView(sessionId, view) {
      try {
        let record = {}
        try {
          const raw = localStorage.getItem(viewSeedKey(sessionId))
          const parsed = raw === null ? null : JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) record = parsed
        } catch {
          record = {}
        }
        record.view = view
        localStorage.setItem(viewSeedKey(sessionId), JSON.stringify(record))
        return true
      } catch {
        return false
      }
    }

    /**
     * The durable direct-parent address for one node, when one can be built.
     *
     * `ctx.sessions.subagentAddress(id)` is the supported read; when it answers
     * nothing (the parent catalog was never loaded) the address is constructed
     * from the node itself — the form is `{ parentSessionId, childSessionId, mode }`.
     */
    function addressOf(ctx, node) {
      if (node === null || typeof node !== 'object') return null
      const id = typeof node.id === 'string' ? node.id : ''
      if (id === '') return null
      try {
        const sessions = serviceOf(ctx, 'sessions')
        const found = sessions !== undefined && typeof sessions.subagentAddress === 'function'
          ? sessions.subagentAddress(id)
          : undefined
        if (found !== null && typeof found === 'object') return found
      } catch {
        // Build the address from the node below.
      }
      const parent = typeof node.parentId === 'string' && node.parentId !== '' ? node.parentId : ''
      if (parent === '') return null
      return {
        parentSessionId: parent,
        childSessionId: id,
        mode: node.mode === 'one-shot' ? 'one-shot' : 'continuable',
      }
    }

    /**
     * Open one node's own conversation.
     *
     * Contract: `SessionTarget = SessionId | SubagentAddress`. The Session id is
     * tried first — every native member IS a known Session — and a throw (or an
     * unknown id) falls back to the durable direct-parent address. The return
     * value names the method that was used so the panel can say which worked.
     * @returns {'session' | 'address' | 'none'} the method used.
     */
    function openSessionNode(ctx, node) {
      const ui = serviceOf(ctx, 'uiWorkspace')
      if (ui === undefined || typeof ui.openSession !== 'function') return 'none'
      const id = typeof node?.id === 'string' ? node.id : ''
      if (id !== '') {
        try {
          ui.openSession(id)
          return 'session'
        } catch {
          // Fall through to the address form.
        }
      }
      const fallback = addressOf(ctx, node)
      if (fallback === null) return 'none'
      try {
        ui.openSession(fallback)
        return 'address'
      } catch {
        return 'none'
      }
    }

    /** Jump to dsh-context's fleet tab for one node's Session. */
    function openFleetView(ctx, node) {
      const id = typeof node?.id === 'string' ? node.id : ''
      if (id === '') return 'none'
      seedConversationView(id, 'fleet')
      return openSessionNode(ctx, node)
    }

    /**
     * Ask the layout service to show the team page.
     *
     * `ctx.layout.selectPanel(id)` is the documented client-side switch. A panel
     * id that is not registered throws (or is refused), and the layout keeps its
     * previous selection, so the result is verified through `panelInfo` when the
     * store can be read. `false` means "caller must fall back".
     * @returns {boolean} true when the team panel is the active one.
     */
    function selectTeamPanel(ctx) {
      const layout = serviceOf(ctx, 'layout')
      if (layout === undefined || typeof layout.selectPanel !== 'function') return false
      try {
        layout.selectPanel(TEAM_PANEL_ID)
      } catch {
        return false
      }
      try {
        const info = layout.panelInfo !== null && typeof layout.panelInfo?.getSnapshot === 'function'
          ? layout.panelInfo.getSnapshot()
          : null
        if (info !== null && typeof info === 'object' && typeof info.activePanelId === 'string') {
          return info.activePanelId === TEAM_PANEL_ID
        }
      } catch {
        // Cannot verify: trust the documented contract.
      }
      return true
    }

    // ------------------------------------------------------- the row badge

    /**
     * One page-wide roster read, shared by every session row.
     *
     * `sidebar.session.row.trailing` renders once per row, so a per-row request
     * would be pure waste. The cache holds one promise + one value for
     * {@link ROSTER_TTL_MS}; a failed read keeps the last value (or null) and the
     * badge simply renders nothing.
     */
    const ROSTER_TTL_MS = 60_000
    let rosterCache = { at: 0, value: null, pending: null }

    /** The cached leader map (`leaderSessionId → { roomId, members }`). */
    function loadRosterLeaders() {
      const now = Date.now()
      if (rosterCache.value !== null && now - rosterCache.at < ROSTER_TTL_MS) return Promise.resolve(rosterCache.value)
      if (rosterCache.pending !== null) return rosterCache.pending
      rosterCache.pending = (async () => {
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope: 'rooms' }),
          })
          const payload = await response.json()
          if (payload?.ok !== true) throw new Error('bad roster payload')
          const leaders = new Map()
          for (const room of Array.isArray(payload.rooms) ? payload.rooms : []) {
            const leader = room?.leader
            if (leader === null || typeof leader !== 'object' || typeof leader.id !== 'string' || leader.id === '') continue
            leaders.set(leader.id, {
              roomId: typeof room.roomId === 'string' ? room.roomId : '',
              members: Array.isArray(room.members) ? room.members.length : 0,
            })
          }
          rosterCache = { at: Date.now(), value: leaders, pending: null }
          return leaders
        } catch {
          rosterCache = { at: Date.now(), value: rosterCache.value, pending: null }
          return rosterCache.value
        }
      })()
      return rosterCache.pending
    }

    /**
     * Pure badge lookup: the badge only exists on a **room leader's** Session row.
     * @returns {{ roomId: string, members: number } | null}
     */
    function teamBadgeOf(leaders, sessionId) {
      if (leaders === null || typeof leaders !== 'object' || typeof sessionId !== 'string' || sessionId === '') return null
      const found = typeof leaders.get === 'function' ? leaders.get(sessionId) : undefined
      return found === undefined ? null : found
    }

    /**
     * The tiny, always-visible entry on the room leader's own sidebar row.
     *
     * Sits in `sidebar.session.row.trailing` (after the time label), renders
     * nothing on non-leader rows and on a failed read, and one click opens our
     * main panel through the layout service. `stopPropagation` keeps the row's
     * own "open the Session" click from firing.
     */
    function makeTeamRowBadge(ctx) {
      const t = createTranslator(ctx)
      return function XiweiTeamRowBadge(props) {
        const sessionId = typeof props?.sessionId === 'string'
          ? props.sessionId
          : (typeof props?.session?.id === 'string' ? props.session.id : '')
        const [badge, setBadge] = useState(null)
        useEffect(() => {
          if (sessionId === '') return undefined
          let alive = true
          void loadRosterLeaders().then((leaders) => {
            if (!alive) return
            const found = teamBadgeOf(leaders, sessionId)
            if (found !== null) setBadge(found)
          })
          return () => {
            alive = false
          }
        }, [sessionId])
        if (badge === null) return null
        return h('button', {
          type: 'button',
          title: t('team.badgeTip'),
          'aria-label': `${t('team.badgeTip')} · ${badge.members}`,
          onClick: (event) => {
            event.stopPropagation()
            toggleTeamOverlay()
          },
          style: {
            border: `1px solid ${C.border}`,
            borderRadius: '999px',
            background: 'transparent',
            color: C.label2,
            cursor: 'pointer',
            padding: '0 6px',
            marginLeft: '4px',
            fontSize: '10px',
            lineHeight: '16px',
            whiteSpace: 'nowrap',
            flex: '0 0 auto',
          },
        }, t('team.badge', { n: String(badge.members) }))
      }
    }

    /**
     * The `sidebar.panellist` glyph. Current colour only: the sidebar owns the
     * active/inactive colour, so a hard-coded colour would contradict it.
     */
    function XiweiTeamGlyph(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('circle', { cx: 8, cy: 3.2, r: 1.9 }),
      h('circle', { cx: 3.2, cy: 12.6, r: 1.6 }),
      h('circle', { cx: 12.8, cy: 12.6, r: 1.6 }),
      h('path', { d: 'M8 5.1v2.4M8 7.5H3.2v3.5M8 7.5h4.8v3.5' }))
    }

    /** Status → dot colour, shared by the tree rows. */
    const TEAM_DOT = { running: C.success, idle: C.warn, offline: C.idle }

    /** The status word of one roster row (`running` | `idle` | `offline`). */
    function teamStatusOf(node) {
      if (node?.status === 'running') return 'running'
      if (node?.status === 'offline') return 'offline'
      return 'idle'
    }

    /** "12.3k · 4%" — tokens and, when the window is known, occupancy. */
    function teamTokensOf(t, node) {
      const used = typeof node?.used === 'number' && Number.isFinite(node.used) ? node.used : null
      if (used === null) return ''
      const window = typeof node?.window === 'number' && Number.isFinite(node.window) && node.window > 0 ? node.window : null
      if (window === null) return formatTokens(used)
      const pct = Math.max(0, Math.min(100, Math.round((used / window) * 100)))
      return t('team.tokens', { used: formatTokens(used), pct: String(pct) })
    }

    /** "deepseek-flash (max)" — the model the Session last ran with. */
    function teamModelOf(t, node) {
      if (typeof node?.model !== 'string' || node.model === '') return t('team.noModel')
      return node.effort === undefined || node.effort === '' ? node.model : `${node.model} (${node.effort})`
    }

    /** Agent preset → the tiny tag text. Unknown presets keep their id verbatim. */
    const PRESET_KEYS = { standard: 'preset.standard', ptc: 'preset.ptc', minimal: 'preset.minimal', cordis: 'preset.cordis' }

    function presetLabelOf(t, preset) {
      if (typeof preset !== 'string' || preset === '') return ''
      const key = Object.prototype.hasOwnProperty.call(PRESET_KEYS, preset) ? PRESET_KEYS[preset] : null
      return key === null ? preset : t(key)
    }

    /** A row's display name; the Host clips it, this is the defence in depth. */
    function rowNameOf(node) {
      const name = typeof node?.name === 'string' && node.name !== ''
        ? node.name
        : (typeof node?.id === 'string' ? node.id : '')
      return name.length > 18 ? `${name.slice(0, 18)}…` : name
    }

    /**
     * The mode tag (agent preset) beside a row's name.
     *
     * Display only: a plain span with no click handler, so it can never steal the
     * row's own "open this Session" click. `flex: none` keeps it intact while the
     * name truncates; colours come from the theme-token map.
     */
    function presetTagOf(t, node) {
      const label = presetLabelOf(t, node?.agentPreset)
      if (label === '') return null
      return h('span', {
        title: t('team.presetTip', { preset: label }),
        style: {
          background: C.layer2,
          border: `1px solid ${C.border}`,
          borderRadius: '4px',
          color: C.label2,
          flex: '0 0 auto',
          fontSize: '10.5px',
          lineHeight: '16px',
          marginLeft: '4px',
          padding: '0 4px',
          whiteSpace: 'nowrap',
        },
      }, label)
    }

    /**
     * One `scope: 'rooms'` read. Throws on a transport or payload failure so the
     * caller can paint its own status; never validates fields.
     * @returns {Promise<{ rooms: object[], warnings: string[], updatedAt: number }>}
     */
    async function fetchTeamRoster(signal) {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'rooms' }),
        signal,
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        // The caller's status line stays the diagnostic.
      }
      if (!response.ok || payload?.ok !== true) throw new Error(payload?.error?.message ?? `HTTP ${response.status}`)
      return {
        rooms: Array.isArray(payload.rooms) ? payload.rooms : [],
        warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
        updatedAt: typeof payload.generatedAt === 'number' ? payload.generatedAt : Date.now(),
      }
    }

    // --------------------------------------------------- the floating panel

    /**
     * The Session the main area is currently showing.
     *
     * The workspace service retains the displayed Session with `source: 'mainView'`
     * in the sessions-list snapshot; the last row holding that reference is the
     * current one. Read synchronously at render time — a roster poll re-renders
     * the overlay, so the highlight catches up within one poll after a switch.
     */
    function currentSessionIdOf(ctx) {
      try {
        const sessions = serviceOf(ctx, 'sessions')
        const snapshot = sessions?.list?.getSnapshot?.()
        const byId = snapshot?.byId
        if (byId === null || typeof byId !== 'object') return ''
        for (const [id, row] of Object.entries(byId)) {
          if (row === null || typeof row !== 'object') continue
          const retained = Number(row.retainedBy?.mainView ?? 0)
          if (Number.isFinite(retained) && retained > 0) return id
        }
      } catch {
        // No workspace/session service on this layer: nothing to highlight.
      }
      return ''
    }

    /**
     * The floating panel's page-wide state.
     *
     * Deliberately module memory, not component state: it must survive a Session
     * switch and a close/open cycle, and the header badge (a different slot)
     * toggles the same store. Nothing is persisted across a page reload.
     */
    const overlayStore = {
      open: false,
      expanded: new Set(),
      listeners: new Set(),
      /** The Session the user last opened from this panel; '' until then. */
      activeId: '',
      /** Branches are auto-expanded once, on the first payload. */
      seeded: false,
    }

    /** Subscribe to open/expand changes; returns the unsubscribe. */
    function subscribeTeamOverlay(listener) {
      if (typeof listener !== 'function') return () => {}
      overlayStore.listeners.add(listener)
      return () => {
        overlayStore.listeners.delete(listener)
      }
    }

    /** Notify every subscriber without letting one throw break the others. */
    function notifyTeamOverlay() {
      for (const listener of [...overlayStore.listeners]) {
        try {
          listener()
        } catch {
          // A broken subscriber must not take the panel down.
        }
      }
    }

    /** Open/close the floating panel. */
    function setTeamOverlayOpen(open) {
      const next = open === true
      if (overlayStore.open === next) return
      overlayStore.open = next
      notifyTeamOverlay()
    }

    /** Toggle the floating panel (badge, handle). */
    function toggleTeamOverlay() {
      setTeamOverlayOpen(!overlayStore.open)
    }

    /** Whether the floating panel is open (for tests and the badge label). */
    function isTeamOverlayOpen() {
      return overlayStore.open === true
    }

    /** Expand/collapse one node in the floating panel (kept across sessions). */
    function toggleTeamNode(id) {
      if (typeof id !== 'string' || id === '') return
      if (overlayStore.expanded.has(id)) overlayStore.expanded.delete(id)
      else overlayStore.expanded.add(id)
      notifyTeamOverlay()
    }

    /** The layout's current sidebar width, or a 300px fallback. */
    function sidebarWidthOf(ctx) {
      try {
        const layout = serviceOf(ctx, 'layout')
        const info = layout?.layoutInfo?.getSnapshot?.()
        const width = Number(info?.sidebar)
        if (Number.isFinite(width) && width > 0) return width
      } catch {
        // Fall through to the CSS variable / default.
      }
      try {
        const root = typeof document === 'undefined' ? null : document.documentElement
        const raw = root === null ? '' : window.getComputedStyle(root).getPropertyValue('--dsh-windows-sidebar-width')
        const px = Number.parseFloat(raw)
        if (Number.isFinite(px) && px > 0) return px
      } catch {
        // Fall through to the default.
      }
      return 300
    }

    /**
     * The geometry of the main content area, measured from the resident
     * conversation scroller (`[data-conversation-scroll]`, the same anchor
     * dsh-context uses). Its top edge is already BELOW the session tab row
     * (对话 / 轨迹 / 上下文 / 编队 …), and its left edge is where the sidebar ends,
     * so anchoring to it keeps the panel off both without guessing either size.
     * @returns {{ left: number, top: number } | null} where the panel should sit,
     * or null when no conversation is on screen (a main panel is open instead).
     */
    function mainAreaBoxOf() {
      try {
        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null
        const node = document.querySelector('[data-conversation-scroll]')
        if (node === null || typeof node.getBoundingClientRect !== 'function') return null
        const rect = node.getBoundingClientRect()
        if (rect === null || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return null
        return { left: rect.left + 8, top: rect.top + 8 }
      } catch {
        return null
      }
    }

    /** 「组长：<12 chars> · N 名成员」 for the floating panel header. */
    function overlayMetaOf(t, rooms) {
      if (!Array.isArray(rooms) || rooms.length === 0) return ''
      const leader = rooms[0]?.leader
      const raw = leader !== null && typeof leader === 'object' && typeof leader.name === 'string' ? leader.name.trim() : ''
      const short = raw === '' ? '—' : (raw.length > 12 ? `${raw.slice(0, 12)}…` : raw)
      const count = rooms.reduce((sum, room) => sum + (Array.isArray(room?.members) ? room.members.length : 0), 0)
      return t('team.overlayMeta', { leader: short, n: String(count) })
    }

    /** The Session id the floating tree should mark as current. */
    function overlayCurrentIdOf(ctx) {
      const fromWorkspace = currentSessionIdOf(ctx)
      if (fromWorkspace !== '') return fromWorkspace
      return overlayStore.activeId
    }

    /**
     * Resolve which room one roster row belongs to.
     *
     * The Host stamps `roomId` on every roster node (leader, member and
     * subagent), so normally this is a one-field read. The walk below is the
     * belt-and-braces path for an older payload or a synthesized node: match the
     * row id against the leader / members / children of each room.
     * @param {object[]} rooms - the payload's rooms.
     * @param {object} node - the row's node.
     * @returns {{ roomId: string, member: string } | null} the promote target:
     * room id plus the member id (empty for a leader row), or null when the row
     * cannot be attributed to a room.
     */
    function manageTargetOf(rooms, node) {
      if (node === null || typeof node !== 'object') return null
      const id = typeof node.id === 'string' ? node.id : ''
      let roomId = typeof node.roomId === 'string' && node.roomId !== '' ? node.roomId : ''
      if (roomId === '') {
        for (const room of Array.isArray(rooms) ? rooms : []) {
          if (room === null || typeof room !== 'object') continue
          const candidateId = typeof room.roomId === 'string' ? room.roomId : ''
          if (candidateId === '' || id === '') continue
          const walk = (candidate) => {
            if (candidate === null || typeof candidate !== 'object') return false
            if (candidate.id === id) return true
            for (const child of Array.isArray(candidate.children) ? candidate.children : []) {
              if (walk(child)) return true
            }
            return false
          }
          if (walk(room.leader) || (Array.isArray(room.members) && room.members.some((member) => walk(member)))) {
            roomId = candidateId
            break
          }
        }
      }
      if (roomId === '') return null
      const member = node.role === 'member'
        ? (typeof node.memberId === 'string' && node.memberId !== '' ? node.memberId : id)
        : ''
      return { roomId, member }
    }

    /**
     * The 「管理」 button a roster row carries (0.7.0).
     *
     * One button, three surfaces: the floating panel, the 团队 page and the
     * 群聊 page's room roster. Both pointerdown and click stop propagation, so
     * opening the dialog can never trigger the row's own "open this Session"
     * click underneath it.
     * @param {(key: string, params?: object) => string} t - translator.
     * @param {() => void} onOpen - opens the shared manage dialog for that row.
     * @returns the button element.
     */
    function manageButtonOf(t, onOpen) {
      return h(OverlayButton, {
        title: t('team.manage'),
        'aria-label': t('team.manage'),
        onPointerDown: (event) => {
          event.stopPropagation()
        },
        onKeyDown: (event) => {
          // Keep Enter/Space on this button from reaching the row's own
          // keyboard opener; the modal is the only thing it may open.
          event.stopPropagation()
        },
        onClick: (event) => {
          event.stopPropagation()
          onOpen()
        },
        style: { border: `1px solid ${C.border}`, flex: '0 0 auto' },
      }, t('team.manage'))
    }

    /**
     * The management dialog body — extracted from the floating panel at 0.7.0
     * so all three surfaces (浮框 / 团队页 / 群聊页) share ONE implementation.
     *
     * Pure render: every piece of state and every callback arrives from
     * `useTeamManage`; the only network call is the injected `run`.
     * @param {object} view - see `useTeamManage`'s return shape.
     * @returns {object|null} the portaled modal element, or null when closed.
     */
    function renderTeamManageModal(view) {
      const t = view.t
      const dialog = view.dialog
      if (dialog === null || dialog === undefined) return null
      const node = dialog.node ?? {}
      const name = rowNameOf(node)
      const close = view.close
      const go = view.go
      const run = view.run
      const openCreated = view.openCreated
      const busy = view.busy === true
      const form = view.form
      const setForm = view.setForm
      const actionError = view.actionError
      const actionOk = view.actionOk
      const catalog = view.catalog ?? null
      const catalogError = view.catalogError ?? null
      const catalogLoading = view.catalogLoading === true
      const dialogTitle = dialog.kind === 'spawn' ? t('team.spawnTitle') : t('team.manageTitle', { name })
      const disabled = busy
      /**
       * One dialog button, drawn by the Host's own Button so it keeps the app's
       * metrics, hover and focus treatment.
       *
       * The colours are set here rather than left to `variant`: the Host's `primary`
       * variant paints itself from `--dsw-alias-button-primary-fill` and
       * `--dsw-alias-label-primary-foreground`, and neither token is defined by the
       * theme this build ships — measured in the running app, a `variant="primary"`
       * button renders as a grey block with inherited text. The theme tokens in `C`
       * are the ones that actually resolve, so they are what this uses.
       * `block` stretches a button to the column width for the stacked action list;
       * the footer row leaves it off.
       */
      const Button = ui('Button', 'button')
      const Input = ui('Input', 'input')
      const Checkbox = ui('Checkbox', 'input')
      const button = (label, onClick, tone = 'default', block = false) => h(Button, {
        type: 'button',
        variant: 'ghost',
        disabled,
        onClick: (event) => {
          event.stopPropagation()
          if (!disabled) onClick()
        },
        style: {
          // `outline` reads as "an available action", `danger` as "this destroys
          // something"; both keep the label legible on the dialog surface.
          ...tone === 'primary'
            ? { background: C.layer2, border: `1px solid ${C.brand}`, color: C.label1, fontWeight: 600 }
            : tone === 'danger'
              ? { background: 'transparent', border: `1px solid ${C.error}`, color: C.error }
              : { background: 'transparent', border: `1px solid ${C.border}`, color: C.label1 },
          ...block ? { justifyContent: 'flex-start', width: '100%' } : {},
        },
      }, label)
      const fieldStyle = {
        background: C.base,
        border: `1px solid ${C.border}`,
        borderRadius: '8px',
        boxSizing: 'border-box',
        color: C.label1,
        fontFamily: 'inherit',
        fontSize: '13px',
        padding: '8px 10px',
        width: '100%',
      }
      const labeled = (text, control) => h('label', {
        style: { color: C.label2, display: 'flex', flexDirection: 'column', fontSize: '12px', gap: '6px', marginBottom: '12px' },
      }, h('span', null, text), control)
      const hint = (text) => h('p', { style: { color: C.label1, fontSize: '13px', lineHeight: '1.6', margin: '0 0 14px' } }, text)
      const target = manageTargetOf(view.rooms, node)

      let dialogBody
      let dialogFooter
      if (actionOk !== null) {
        // Success is a sentence, never a JSON dump. A freshly created child gets the
        // one thing the user actually needs to know next: it now hangs under this
        // conversation, and opening it is their choice.
        const isSpawn = typeof actionOk === 'object' && actionOk !== null && actionOk.kind === 'spawned'
        const message = isSpawn
          ? (actionOk.native === true ? t('team.spawnedChild', { name: actionOk.label }) : t('team.spawnedFallback', { name: actionOk.label }))
          : (typeof actionOk === 'object' && actionOk !== null ? actionOk.text : String(actionOk))
        dialogBody = h(Fragment, null,
          h('div', { style: { color: C.success, fontSize: '12px', fontWeight: 600, marginBottom: '8px' } }, t('team.okTitle')),
          h('div', { style: { color: C.label1, fontSize: '13px', lineHeight: '1.6', wordBreak: 'break-word' } }, message))
        dialogFooter = isSpawn && typeof actionOk.id === 'string' && actionOk.id !== ''
          ? [
            button(t('team.openCreated'), () => {
              const id = actionOk.id
              close()
              if (typeof openCreated === 'function') void openCreated(id)
            }, 'primary'),
            button(t('team.done'), close),
          ]
          : [button(t('team.done'), close, 'primary')]
      } else if (actionError !== null) {
        dialogBody = h(Fragment, null,
          h('div', { style: { color: C.error, fontSize: '12px', fontWeight: 600, marginBottom: '8px' } }, t('team.errTitle')),
          h('div', { style: { color: C.label1, fontSize: '13px', lineHeight: '1.6', wordBreak: 'break-word' } }, t('team.actionError', { message: actionError })))
        dialogFooter = [button(t('team.retry'), () => go(dialog.kind), 'primary'), button(t('team.cancel'), close)]
      } else if (dialog.kind === 'menu') {
        // The action list: one column of full-width buttons, each opening its own
        // step. `block` is what keeps them aligned in this list; the footer row
        // below uses the same Button without it.
        const top = []
        if (node.role === 'member') top.push(button(t('team.promote'), () => go('promote'), 'primary', true))
        top.push(button(t('team.dispatch'), () => go('dispatch'), 'primary', true))
        if (node.role === 'leader' || node.role === 'solo') top.push(button(t('team.spawn'), () => go('spawn'), 'default', true))
        const dangers = [button(t('team.stop'), () => go('interrupt'), 'danger', true)]
        // A member can be cut off the team entirely; the leader cannot (promote first),
        // so dismissal lives on member rows only.
        if (node.role === 'member') dangers.push(button(t('team.dismiss'), () => go('dismiss'), 'danger', true))
        dialogBody = h(Fragment, null,
          h('p', { style: { color: C.label2, fontSize: '12px', margin: '0 0 12px' } }, t('team.managePick')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, top),
          h('div', { style: { color: C.error, fontSize: '11px', margin: '14px 0 8px' } }, t('team.dangerZone')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, dangers))
        dialogFooter = [button(t('team.cancel'), close)]
      } else if (dialog.kind === 'promote') {
        dialogBody = hint(t('team.promoteHint', { name }))
        const fire = () => {
          if (target === null) {
            setActionError(t('team.noRoom'))
            return
          }
          void run({ action: 'promote-agent', room: target.roomId, member: target.member, keepOld: false })
        }
        dialogFooter = [
          button(t('team.confirmPromote'), () => {
            if (target === null) {
              setActionError(t('team.noRoom'))
              return
            }
            void run({ action: 'promote-agent', room: target.roomId, member: target.member, keepOld: true })
          }, 'primary'),
          button(t('team.confirmPromoteFire'), fire, 'danger'),
          button(t('team.cancel'), close),
        ]
      } else if (dialog.kind === 'dismiss') {
        dialogBody = hint(t('team.dismissHint', { name }))
        dialogFooter = [
          button(t('team.confirmDismiss'), () => {
            void run({ action: 'dismiss-agent', target: node.id, room: target?.roomId, member: target?.member })
          }, 'danger'),
          button(t('team.cancel'), close),
        ]
      } else if (dialog.kind === 'interrupt') {
        dialogBody = hint(t('team.stopHint', { name }))
        dialogFooter = [
          button(t('team.confirmStop'), () => {
            void run({ action: 'interrupt-agent', target: node.id })
          }, 'danger'),
          button(t('team.cancel'), close),
        ]
      } else if (dialog.kind === 'spawn') {
        const groups = modelGroupsOf(catalog)
        const modelSelect = catalogLoading && groups.length === 0
          ? h('div', { style: { color: C.label2, fontSize: '12px', padding: '8px 0' } }, t('team.modelLoading'))
          : h('select', {
            value: form.model,
            onChange: (event) => setForm((current) => ({ ...current, model: event.target.value })),
            style: fieldStyle,
          },
          h('option', { value: '' }, t('team.modelDefault')),
          ...groups.map((group) => h('optgroup', { key: group.id, label: group.name },
            ...group.models.map((model) => h('option', { key: `${group.id}/${model.id}`, value: `${group.id}/${model.id}` }, model.name)))))
        dialogBody = h(Fragment, null,
          labeled(t('team.fieldName'), h(Input, {
            value: form.label,
            placeholder: t('team.fieldNamePlaceholder'),
            onChange: (event) => setForm((current) => ({ ...current, label: event.target.value })),
            style: fieldStyle,
          })),
          labeled(t('team.fieldModel'), modelSelect),
          catalogError === null
            ? null
            : h('div', { style: { color: C.error, fontSize: '11px', margin: '-6px 0 10px' } }, t('team.modelError', { message: catalogError })),
          labeled(t('team.fieldTaskSpawn'), h('textarea', {
            value: form.task,
            rows: 3,
            onChange: (event) => setForm((current) => ({ ...current, task: event.target.value })),
            style: { ...fieldStyle, resize: 'vertical' },
          })),
          h(Checkbox, {
            checked: form.report === true,
            onChange: (checked) => setForm((current) => ({ ...current, report: checked })),
            label: t('team.reportLabel'),
          }),
          h('div', { style: { color: C.label2, fontSize: '11px', lineHeight: '1.5', margin: '6px 0 10px' } }, t('team.reportHint')),
          hint(t('team.spawnHint')))
        dialogFooter = [
          button(busy ? t('team.acting') : t('team.submit'), () => {
            void run({
              action: 'spawn-agent',
              parent: node.id,
              label: form.label.trim(),
              task: form.task.trim(),
              model: form.model,
              report: form.report === true,
            })
          }, 'primary'),
          button(t('team.cancel'), close),
        ]
      } else {
        dialogBody = labeled(t('team.fieldTaskRequired'), h('textarea', {
          value: form.task,
          rows: 4,
          onChange: (event) => setForm((current) => ({ ...current, task: event.target.value })),
          style: { ...fieldStyle, resize: 'vertical' },
        }))
        dialogFooter = [
          button(busy ? t('team.acting') : t('team.submit'), () => {
            if (form.task.trim() === '') {
              setActionError(t('team.fieldTaskRequired'))
              return
            }
            void run({ action: 'dispatch-task', target: node.id, text: form.task.trim() })
          }, 'primary'),
          button(t('team.cancel'), close),
        ]
      }

      // The Host's Modal owns the mask, the focus trap, Escape and the z-order, so
      // this dialog can never again dim the whole window with a hand-rolled overlay.
      // `footer` is a row of Host buttons, the same shape every shipped dialog uses.
      const Modal = ui('Modal')
      return h(Modal, {
        open: true,
        onClose: close,
        title: dialogTitle,
        closeLabel: t('team.close'),
        className: 'xiwei-manage-modal',
        contentClassName: 'xiwei-manage-body',
        footer: h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } }, dialogFooter),
      }, dialogBody)
    }

    /**
     * The manage dialog's state machine — the ONE implementation behind the
     * floating panel, the 团队 page and the 群聊 page (0.7.0).
     *
     * `options.t` is the translator and `options.rooms` the roster used to
     * resolve a row's room. The caller assigns its own loader to
     * `reloadRef.current` after this hook, so a successful action refreshes
     * whichever list that surface renders without this hook knowing about it.
     * Success/error stay on screen inside the dialog; Esc and the mask close it.
     * @param {{ t: Function, rooms: object[] }} options
     * @returns {{ dialog: object|null, open: Function, close: Function,
     *   go: Function, run: Function, reloadRef: object, busy: boolean,
     *   modal: object|null }}
     */
    function useTeamManage(options) {
      const t = options.t
      const emptyForm = () => ({ label: '', task: '', model: '', report: false })
      const [dialog, setDialog] = useState(null)
      const [form, setForm] = useState(emptyForm)
      const [busy, setBusy] = useState(false)
      const [actionError, setActionError] = useState(null)
      const [actionOk, setActionOk] = useState(null)
      const [catalog, setCatalog] = useState(null)
      const [catalogError, setCatalogError] = useState(null)
      const [catalogLoading, setCatalogLoading] = useState(false)
      /** The caller's roster loader; assigned after this hook returns. */
      const reloadRef = useRef(null)

      const close = () => {
        setDialog(null)
        setForm(emptyForm())
        setActionError(null)
        setActionOk(null)
      }
      const open = (node) => {
        setActionError(null)
        setActionOk(null)
        setForm(emptyForm())
        setCatalogError(null)
        setDialog({ kind: 'menu', node })
      }
      const go = (kind) => {
        setActionError(null)
        setActionOk(null)
        setDialog({ kind, node: dialog?.node })
        if (kind === 'spawn') {
          // The model list is Host data, and the form must offer it before the user
          // can press 创建. A failure leaves the model empty (= Host default) and
          // is reported as a line in the dialog, never as a blocked form.
          setCatalogError(null)
          setCatalogLoading(catalog === null)
          void loadModelCatalog(options.ctx).then((value) => {
            setCatalog(value)
            setForm((current) => current.model !== '' ? current : { ...current, model: preferredModelOf(value) })
          }).catch((error) => {
            setCatalogError(messageOf(error))
          }).finally(() => {
            setCatalogLoading(false)
          })
        }
      }

      /**
       * Run one user-level team action through `/api/fleet-ui/action`.
       * `dsh-agent-org` owns the room registry and the kernel transport, so this
       * dialog never edits state itself: it asks the host and asks the caller to
       * reload its roster.
       */
      const run = async (payload) => {
        setBusy(true)
        setActionError(null)
        try {
          const response = await fetch(ACTION_API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          let answer = null
          try {
            answer = await response.json()
          } catch {
            // The error line below carries the diagnostic.
          }
          if (!response.ok || answer?.ok !== true) {
            throw new Error(answer?.error?.message ?? `HTTP ${String(response.status)}`)
          }
          // Keep the dialog open with an explicit success state: the roster is
          // refreshed underneath, and the user closes it when they have read
          // the outcome (never a silent close on top of a slow action).
          const result = answer?.result
          // A newly created agent is a CHILD of the session the dialog was opened
          // from, so creating it must not throw the user out of the page they are
          // looking at. The roster refreshes in place and the success line offers
          // the one optional jump; nothing navigates on its own.
          if (payload?.action === 'spawn-agent' && result !== null && typeof result === 'object') {
            const createdId = typeof result.sessionId === 'string' ? result.sessionId : ''
            const native = result.native === true
            const reload = reloadRef.current
            if (typeof reload === 'function') await reload()
            setActionOk({
              kind: 'spawned',
              label: typeof result.label === 'string' ? result.label : '',
              native,
              id: createdId,
            })
            return
          }
          // Say what happened in words. The Host answers with a structured result;
          // only a result that carries no readable `message` falls back to its JSON.
          let summary = ''
          if (typeof result === 'string' && result !== '') summary = result
          else if (result !== null && typeof result === 'object') {
            summary = typeof result.message === 'string' && result.message !== ''
              ? result.message
              : JSON.stringify(result)
          }
          setActionOk({ kind: 'text', text: String(summary === '' ? 'OK' : summary).slice(0, 240) })
          const reload = reloadRef.current
          if (typeof reload === 'function') await reload()
        } catch (error) {
          setActionError(messageOf(error))
        } finally {
          setBusy(false)
        }
      }

      // The dialog owns Escape: capture + immediate stop, so a page or panel
      // behind it never also reacts to the same key.
      useEffect(() => {
        if (dialog === null) return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.stopImmediatePropagation?.()
          event.stopPropagation()
          if (typeof event.preventDefault === 'function') event.preventDefault()
          setDialog(null)
          setForm(emptyForm())
          setActionError(null)
          setActionOk(null)
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [dialog])

      return {
        dialog,
        open,
        close,
        go,
        run,
        reloadRef,
        busy,
        catalog,
        catalogError,
        catalogLoading,
        modal: renderTeamManageModal({
          t,
          rooms: options.rooms,
          dialog,
          form,
          setForm,
          busy,
          actionError,
          actionOk,
          catalog,
          catalogError,
          catalogLoading,
          close,
          go,
          run,
          openCreated: (id) => openCreatedSession(options.ctx, id),
        }),
      }
    }

    /**
     * The floating 「曦薇团队」 panel + its always-on handle.
     *
     * Non-modal by construction: `shell.overlay` renders into the app frame with
     * no backdrop, and the wrapper keeps `pointer-events: none` so the main area
     * still scrolls and clicks. Only the handle and the panel take pointer
     * events. Clicking a row opens that Session and leaves the panel open; the
     * lead row opens the lead Session. Escape and the × close it.
     */
    function makeTeamOverlay(ctx) {
      const t = createTranslator(ctx)

      return function TeamOverlay() {
        const [, setTick] = useState(0)
        const [state, setState] = useState({ status: 'loading', rooms: [], error: null })
        // The manage dialog is shared with the 团队 and 群聊 pages: one state
        // machine and one modal, three entry points (0.7.0).
        const manage = useTeamManage({ t, rooms: state.rooms, ctx })
        const aliveRef = useRef(true)
        const abortRef = useRef(null)
        const open = isTeamOverlayOpen()
        const currentId = overlayCurrentIdOf(ctx)
        // Sit inside the main content area: right of the sidebar and BELOW the
        // session tab row, never on top of either.
        const box = mainAreaBoxOf()
        const panelLeft = `${Math.round(Math.max(8, box !== null ? box.left : sidebarWidthOf(ctx) + 8))}px`
        const panelTopPx = Math.round(Math.max(124, box !== null ? box.top : 124))
        const panelTop = `${panelTopPx}px`

        useEffect(() => subscribeTeamOverlay(() => {
          setTick((value) => value + 1)
        }), [])

        // Re-render on Session-list changes so the "current Session" highlight
        // follows a switch immediately instead of waiting for the next poll.
        useEffect(() => {
          const sessions = serviceOf(ctx, 'sessions')
          const list = sessions?.list
          if (list === undefined || list === null || typeof list.subscribe !== 'function') return undefined
          try {
            const dispose = list.subscribe(() => {
              setTick((value) => value + 1)
            })
            return typeof dispose === 'function' ? dispose : undefined
          } catch {
            return undefined
          }
        }, [])

        // Re-render when the sidebar width changes, so the panel keeps clearing
        // the sidebar instead of sliding under it after a resize/collapse.
        useEffect(() => {
          const layout = serviceOf(ctx, 'layout')
          const info = layout?.layoutInfo
          if (info === undefined || info === null || typeof info.subscribe !== 'function') return undefined
          try {
            const dispose = info.subscribe(() => {
              setTick((value) => value + 1)
            })
            return typeof dispose === 'function' ? dispose : undefined
          } catch {
            return undefined
          }
        }, [])

        // The measured main-area edge moves with the window: re-measure on resize.
        useEffect(() => {
          if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
          const onResize = () => {
            setTick((value) => value + 1)
          }
          window.addEventListener('resize', onResize)
          return () => window.removeEventListener('resize', onResize)
        }, [])

        const load = useCallback(async () => {
          try {
            abortRef.current?.abort?.()
          } catch {
            // Already settled.
          }
          let controller = null
          try {
            controller = typeof AbortController === 'function' ? new AbortController() : null
          } catch {
            controller = null
          }
          abortRef.current = controller
          try {
            const loaded = await fetchTeamRoster(controller?.signal)
            if (!aliveRef.current) return
            // First payload: expand every branch once, so the three levels are
            // visible immediately instead of hiding behind one more click.
            if (!overlayStore.seeded && loaded.rooms.length > 0) {
              overlayStore.seeded = true
              const walk = (node) => {
                const children = Array.isArray(node?.children) ? node.children : []
                if (children.length === 0) return
                overlayStore.expanded.add(node.id)
                for (const child of children) walk(child)
              }
              for (const room of loaded.rooms) {
                if (room?.leader !== undefined && room.leader !== null) walk(room.leader)
                for (const member of Array.isArray(room?.members) ? room.members : []) walk(member)
              }
            }
            setState({ status: 'ready', rooms: loaded.rooms, error: null })
          } catch (error) {
            if (!aliveRef.current) return
            if (error !== null && typeof error === 'object' && error.name === 'AbortError') return
            setState((current) => ({ ...current, status: 'error', error: messageOf(error) }))
          }
        }, [])

        // The shared dialog refreshes this panel's roster after a successful
        // action; the loader created above is hooked in once per render.
        manage.reloadRef.current = load

        useEffect(() => {
          aliveRef.current = true
          void load()
          const timer = setInterval(() => {
            void load()
          }, TEAM_POLL_MS)
          return () => {
            aliveRef.current = false
            clearInterval(timer)
            try {
              abortRef.current?.abort?.()
            } catch {
              // Nothing left to cancel.
            }
          }
        }, [load])

        // Esc closes the floating panel; capture phase so a focused composer does
        // not swallow it. While the shared management dialog is open, that dialog
        // owns Esc (see `useTeamManage`), so this listener stands down.
        useEffect(() => {
          if (!open) return undefined
          const onKeyDown = (event) => {
            if (event.key !== 'Escape') return
            if (manage.dialog !== null) return
            event.stopPropagation()
            if (typeof event.preventDefault === 'function') event.preventDefault()
            setTeamOverlayOpen(false)
          }
          window.addEventListener('keydown', onKeyDown, true)
          return () => window.removeEventListener('keydown', onKeyDown, true)
        }, [open, manage.dialog])

        // The row's name is the one thing the user reads, so it owns the width. The
        // manage button used to sit permanently between the name and the right edge
        // and squeezed every name to ~30px ("多…", "插件…"); it now appears only for
        // the row under the pointer, and the name always keeps its room.
        const [hoverId, setHoverId] = useState('')
        const renderNode = (node, depth) => {
          if (node === null || typeof node !== 'object') return null
          const children = Array.isArray(node.children) ? node.children : []
          const isOpen = overlayStore.expanded.has(node.id)
          const status = teamStatusOf(node)
          const tokens = teamTokensOf(t, node)
          const isCurrent = currentId !== '' && node.id === currentId
          const isLeader = node.role === 'leader'
          const hovered = hoverId === node.id
          return h('div', { key: node.id },
            h('div', {
              role: 'treeitem',
              'aria-expanded': children.length > 0 ? isOpen : undefined,
              'aria-current': isCurrent ? 'true' : undefined,
              title: node.nameFull !== undefined ? `${node.nameFull} · ${t('team.openTip')}` : t('team.openTip'),
              onPointerEnter: () => setHoverId(node.id),
              onPointerLeave: () => setHoverId((current) => current === node.id ? '' : current),
              onClick: () => {
                overlayStore.activeId = node.id
                openSessionNode(ctx, node)
                // The panel deliberately stays open: switching subagents is one
                // click, never a close-then-open round trip.
              },
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                padding: '5px 8px',
                paddingLeft: `${6 + depth * 16}px`,
                borderLeft: `3px solid ${isCurrent ? C.brand : 'transparent'}`,
                background: isCurrent ? C.layer2 : 'transparent',
                fontWeight: isLeader ? 600 : 400,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              },
            },
            h('span', { style: { width: '12px', flex: '0 0 12px', textAlign: 'center' } },
              children.length > 0
                ? h('button', {
                  type: 'button',
                  'aria-label': isOpen ? 'collapse' : 'expand',
                  onClick: (event) => {
                    event.stopPropagation()
                    toggleTeamNode(node.id)
                  },
                  style: { border: 'none', background: 'transparent', color: C.label2, cursor: 'pointer', padding: 0, fontSize: '10px', lineHeight: 1 },
                }, isOpen ? '▾' : '▸')
                : null),
            h('span', { style: { width: '7px', height: '7px', borderRadius: '999px', background: TEAM_DOT[status], flex: '0 0 auto' } }),
            isLeader
              ? h('span', { style: { color: C.brand, flex: '0 0 auto', fontSize: '10px' } }, t('team.leaderTag'))
              : null,
            h('span', { style: { color: C.label1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', flex: '0 1 auto' } }, rowNameOf(node)),
            presetTagOf(t, node),
            hovered ? manageButtonOf(t, () => manage.open(node)) : null,
            h('span', { style: { flex: '1 1 auto' } }),
            tokens === '' || hovered ? null : h('span', { style: { color: C.label2, fontSize: '10px', flex: '0 0 auto' } }, tokens)),
            children.length > 0 && isOpen ? children.map((child) => renderNode(child, depth + 1)) : null,
          )
        }

        const body = state.rooms.length === 0
          ? h('div', { style: { padding: '10px 10px 12px', color: state.status === 'error' ? C.error : C.label2, fontSize: '11px' } },
            state.status === 'error'
              ? t('team.overlayError', { message: state.error ?? '' })
              : state.status === 'loading' ? t('team.loading') : t('team.overlayEmpty'))
          : state.rooms.map((room) => h('div', { key: room.roomId, role: 'group', 'aria-label': room.roomId },
            room.leader !== undefined && room.leader !== null ? renderNode(room.leader, 0) : null,
            (Array.isArray(room.members) ? room.members : []).map((member) => renderNode(member, 1))))

        return h(Fragment, null,
          // The always-on floating handle, middle of the left edge.
          h('button', {
            type: 'button',
            title: t('team.handleTip'),
            'aria-label': t('team.handleTip'),
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => toggleTeamOverlay(),
            style: {
              alignItems: 'center',
              background: C.layer1,
              border: `1px solid ${C.border2}`,
              borderRadius: '0 8px 8px 0',
              color: C.label2,
              cursor: 'pointer',
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
              left: 0,
              padding: '6px 3px',
              pointerEvents: 'auto',
              position: 'fixed',
              top: '50%',
              transform: 'translateY(-50%)',
              width: '28px',
              zIndex: 55,
            },
          },
          h(XiweiTeamGlyph, { size: 14 }),
          h('span', { style: { fontSize: '9px', lineHeight: 1.1, writingMode: 'vertical-rl' } }, t('team.panel'))),
          open
            ? h('div', {
              role: 'region',
              'aria-label': t('team.overlayTitle'),
              style: {
                background: C.layer1,
                border: `1px solid ${C.border2}`,
                borderRadius: '10px',
                // A raised layer over the conversation: the shadow is what tells the
                // eye this is a panel ON TOP of the content, not part of it.
                boxShadow: '0 8px 28px rgba(0, 0, 0, 0.32)',
                boxSizing: 'border-box',
                color: C.label1,
                display: 'flex',
                flexDirection: 'column',
                left: panelLeft,
                overflow: 'hidden',
                pointerEvents: 'auto',
                position: 'fixed',
                top: panelTop,
                // Wide enough that a real agent name is readable without hovering;
                // 272px left every name clipped to two characters.
                width: 'min(320px, calc(100vw - 120px))',
                maxHeight: `calc(100vh - ${panelTopPx}px - 128px)`,
                // Below the Host's menu (70) so an open menu stays clickable on top
                // of this panel instead of being buried under it.
                zIndex: 60,
              },
            },
            h('div', { style: { borderBottom: `1px solid ${C.border}`, flex: '0 0 auto', padding: '8px 10px 6px' } },
              h('div', { style: { alignItems: 'center', display: 'flex', gap: '6px' } },
                h('span', { style: { color: C.label1, flex: '1 1 auto', fontSize: '12px', fontWeight: 600 } }, t('team.overlayTitle')),
                h(OverlayButton, { title: t('team.refresh'), onClick: () => { void load() } }, t('team.refresh')),
                h(OverlayButton, { title: t('team.close'), 'aria-label': t('team.close'), onClick: () => setTeamOverlayOpen(false) }, '×')),
              h('div', {
                title: overlayMetaOf(t, state.rooms),
                style: { color: C.label2, fontSize: '10px', marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              }, overlayMetaOf(t, state.rooms) || '—')),
            h('div', { style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '4px 10px 6px 4px' }, role: 'tree', 'aria-label': t('team.overlayTitle') }, body))
            : null,
          manage.modal)
      }
    }

    /**
     * The whole 「曦薇团队」 page.
     *
     * Renders what `/api/fleet-ui/graph` answers in `scope: 'rooms'` mode as a
     * three-level tree: the room leader on top, its first-level members under
     * it, and each member's own subagents on the third level. Every row opens
     * its Session (Session id first, then the subagent address); every row also
     * offers the fleet tab for that Session. Read-only: a failing request paints
     * this page, never the native one.
     */
    function makeTeamPanel(ctx, options) {
      const t = createTranslator(ctx)
      /** The root main-page panel clears the window chrome; a conversation tab does not. */
      const framePad = options === undefined || options.framePad !== false

      return function TeamPanel() {
        const [state, setState] = useState({ status: 'loading', rooms: [], warnings: [], error: null, updatedAt: 0 })
        const [expanded, setExpanded] = useState(() => new Set())
        const [autoExpanded, setAutoExpanded] = useState(false)
        const [openedBy, setOpenedBy] = useState(null)
        const [hovered, setHovered] = useState(null)
        const abortRef = useRef(null)
        const aliveRef = useRef(true)

        const load = useCallback(async () => {
          try {
            abortRef.current?.abort?.()
          } catch {
            // An already-settled controller is fine.
          }
          let controller = null
          try {
            controller = typeof AbortController === 'function' ? new AbortController() : null
          } catch {
            controller = null
          }
          abortRef.current = controller
          try {
            const loaded = await fetchTeamRoster(controller?.signal)
            if (!aliveRef.current) return
            setState({
              status: 'ready',
              rooms: loaded.rooms,
              warnings: loaded.warnings,
              error: null,
              updatedAt: loaded.updatedAt,
            })
          } catch (error) {
            if (!aliveRef.current) return
            if (error !== null && typeof error === 'object' && error.name === 'AbortError') return
            setState((current) => ({ ...current, status: 'error', error: messageOf(error) }))
          }
        }, [])

        useEffect(() => {
          aliveRef.current = true
          void load()
          const timer = setInterval(() => {
            void load()
          }, TEAM_POLL_MS)
          return () => {
            aliveRef.current = false
            clearInterval(timer)
            try {
              abortRef.current?.abort?.()
            } catch {
              // Nothing left to cancel.
            }
          }
        }, [load])

        // Expand every branch once data is in: the subagent level is exactly
        // what the user asked to see under the leader, so it starts visible.
        useEffect(() => {
          if (state.status !== 'ready' || autoExpanded) return
          const ids = []
          const walk = (node) => {
            for (const child of Array.isArray(node.children) ? node.children : []) {
              ids.push(child.id)
              walk(child)
            }
          }
          for (const room of state.rooms) {
            if (room.leader !== undefined && room.leader !== null) ids.push(room.leader.id)
            for (const member of Array.isArray(room.members) ? room.members : []) {
              ids.push(member.id)
              walk(member)
            }
          }
          if (ids.length > 0) setExpanded(new Set(ids))
          setAutoExpanded(true)
        }, [state.status, state.rooms, autoExpanded])

        const toggle = useCallback((id) => {
          setExpanded((current) => {
            const next = new Set(current)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
          })
        }, [])

        // The same management dialog the floating panel uses (0.7.0). Every row
        // on this page gets its own 「管理」 button, so managing a member no longer
        // means reopening the floating panel first.
        const manage = useTeamManage({ t, rooms: state.rooms, ctx })
        manage.reloadRef.current = load

        const open = (node) => {
          // The lead row IS the current conversation when this tree is a tab:
          // clicking it navigates nowhere, it just reports "already here".
          if (node?.role === 'leader') {
            setOpenedBy({ method: 'leader', name: node?.name ?? '' })
            return
          }
          const method = openSessionNode(ctx, node)
          setOpenedBy({ method, name: node?.name ?? node?.id ?? '' })
        }
        const openFleet = (node) => {
          const method = openFleetView(ctx, node)
          setOpenedBy({ method, name: node?.name ?? node?.id ?? '' })
        }
        const onKey = (event, node) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          open(node)
        }

        /** One tree row, recursive. */
        const renderNode = (node, depth) => {
          if (node === null || typeof node !== 'object') return null
          const children = Array.isArray(node.children) ? node.children : []
          const isOpen = expanded.has(node.id)
          const status = teamStatusOf(node)
          const hover = hovered === node.id
          const tokens = teamTokensOf(t, node)
          return h('div', { key: node.id },
            h('div', {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '7px 12px',
                paddingLeft: `${12 + depth * 16}px`,
                borderBottom: `1px solid ${C.border}`,
                background: hover ? C.layer1 : 'transparent',
                cursor: 'pointer',
              },
              role: 'treeitem',
              'aria-expanded': children.length > 0 ? isOpen : undefined,
              tabIndex: 0,
              title: node.nameFull !== undefined ? `${node.nameFull} · ${t('team.openTip')}` : t('team.openTip'),
              onMouseEnter: () => setHovered(node.id),
              onMouseLeave: () => setHovered((current) => (current === node.id ? null : current)),
              onClick: () => open(node),
              onKeyDown: (event) => onKey(event, node),
            },
            h('span', { style: { width: '14px', flex: '0 0 14px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
              children.length > 0
                ? h('button', {
                  type: 'button',
                  'aria-label': isOpen ? 'collapse' : 'expand',
                  onClick: (event) => {
                    event.stopPropagation()
                    toggle(node.id)
                  },
                  style: { border: 'none', background: 'transparent', color: C.label2, cursor: 'pointer', padding: 0, fontSize: '10px', lineHeight: 1 },
                }, isOpen ? '▾' : '▸')
                : null),
            h('span', {
              'aria-label': t(`team.${status === 'running' ? 'running' : status === 'offline' ? 'offline' : 'idle'}`),
              style: { width: '8px', height: '8px', borderRadius: '999px', background: TEAM_DOT[status], flex: '0 0 auto' },
            }),
            h('span', { style: { color: C.label1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flex: '0 1 auto' } }, rowNameOf(node)),
            presetTagOf(t, node),
            node.memberId !== undefined
              ? h('span', { style: { color: C.label2, fontSize: '11px', whiteSpace: 'nowrap', flex: '0 0 auto' } }, node.memberId)
              : null,
            h('span', { style: { flex: '1 1 auto' } }),
            h('span', { style: { color: C.label2, fontSize: '11px', whiteSpace: 'nowrap' } }, teamModelOf(t, node)),
            tokens === '' ? null : h('span', { style: { color: C.label2, fontSize: '11px', whiteSpace: 'nowrap' } }, tokens),
            manageButtonOf(t, () => manage.open(node)),
            h('button', {
              type: 'button',
              title: t('team.fleetTip'),
              onClick: (event) => {
                event.stopPropagation()
                openFleet(node)
              },
              style: {
                border: `1px solid ${C.border}`,
                borderRadius: '6px',
                background: 'transparent',
                color: C.label2,
                cursor: 'pointer',
                padding: '2px 8px',
                fontSize: '11px',
                lineHeight: 1.4,
              },
            }, t('team.fleet'))),
            children.length > 0 && isOpen ? children.map((child) => renderNode(child, depth + 1)) : null,
          )
        }

        const rooms = Array.isArray(state.rooms) ? state.rooms : []
        const memberCount = rooms.reduce((sum, room) => sum + (Array.isArray(room.members) ? room.members.length : 0), 0)
        const subCount = rooms.reduce((sum, room) => sum + (Array.isArray(room.members)
          ? room.members.reduce((inner, member) => inner + countSubs(member), 0)
          : 0), 0)
        const headerRight = h('span', { style: { flex: '1 1 auto' } })
        const updated = state.updatedAt > 0 ? t('team.updated', { time: formatClock(state.updatedAt) }) : ''
        const meta = state.status === 'ready'
          ? [t('team.counts', { rooms: String(rooms.length), members: String(memberCount), subs: String(subCount) }), updated].filter((part) => part !== '').join(' · ')
          : ''

        const body = state.status === 'error' && rooms.length === 0
          ? h('div', { style: { padding: '12px 14px', color: C.error, fontSize: '12px' } },
            h('div', null, t('team.error', { message: state.error ?? '' })),
            h('button', {
              type: 'button',
              onClick: () => {
                void load()
              },
              style: { marginTop: '8px', border: `1px solid ${C.border}`, borderRadius: '6px', background: 'transparent', color: C.label1, cursor: 'pointer', padding: '4px 10px', fontSize: '11px' },
            }, t('team.retry')))
          : rooms.length === 0
            ? h('div', { style: { padding: '12px 14px', color: C.label2, fontSize: '12px' } },
              state.status === 'loading' ? t('team.loading') : t('team.empty'))
            : rooms.map((room) => h('div', { key: room.roomId, role: 'group', 'aria-label': room.roomId },
              h('div', { style: { padding: '10px 14px 4px', color: C.label2, fontSize: '11px' } },
                room.root === undefined ? room.roomId : `${room.roomId} · ${room.root}`),
              room.leader !== undefined && room.leader !== null ? renderNode(room.leader, 0) : null,
              (Array.isArray(room.members) ? room.members : []).map((member) => renderNode(member, 1))))

        return h('div', {
          style: {
            height: '100%',
            overflow: 'auto',
            background: C.base,
            color: C.label1,
            fontSize: '13px',
            // Root main pages clear the window chrome; the conversation tab sits
            // under the tab strip already, so it only needs breathing room.
            paddingTop: framePad ? 'var(--dsh-frame-top-clearance, 48px)' : '10px',
            paddingBottom: framePad ? '16px' : '112px',
            boxSizing: 'border-box',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '10px', padding: '12px 14px 6px' } },
          h('div', { style: { fontSize: '16px', fontWeight: 600, color: C.label1 } }, t('team.title')),
          h('div', { style: { color: C.label2, fontSize: '11px' } }, meta),
          headerRight,
          h('button', {
            type: 'button',
            onClick: () => {
              void load()
            },
            style: { border: `1px solid ${C.border}`, borderRadius: '6px', background: 'transparent', color: C.label1, cursor: 'pointer', padding: '3px 10px', fontSize: '11px' },
          }, t('team.refresh'))),
        h('div', { style: { padding: '0 14px 8px', color: C.label2, fontSize: '11px' } }, t('team.subtitle')),
        state.warnings.length > 0
          ? h('div', { style: { padding: '0 14px 8px', color: C.warn, fontSize: '11px' } },
            t('team.warnings', { message: state.warnings.join(' · ').slice(0, 240) }))
          : null,
        h('div', { role: 'tree', 'aria-label': t('team.title') }, body),
        openedBy !== null
          ? h('div', { style: { padding: '10px 14px', color: openedBy.method === 'none' ? C.error : C.label2, fontSize: '11px' } },
            `${openedBy.name} · ${t(`team.openedBy.${openedBy.method}`)}`)
          : null,
        manage.modal)
      }
    }

    /** Count every descendant of one roster member. */
    function countSubs(node) {
      if (node === null || typeof node !== 'object') return 0
      const children = Array.isArray(node.children) ? node.children : []
      let total = children.length
      for (const child of children) total += countSubs(child)
      return total
    }

    // ------------------------------------------------------------ room chat

    /** Sidebar id/order of the room-chat page. */
    const CHAT_PANEL_ID = 'xiwei-room-chat'
    const CHAT_PANEL_ORDER = 26

    /** A room chat is a live conversation, so it polls faster than the roster. */
    const CHAT_POLL_MS = 2000

    /** The `sidebar.panellist` glyph for the room chat: two speech bubbles. */
    function RoomChatGlyph(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M2 3.5h8.5v5H5l-2.5 2v-2H2z' }),
      h('path', { d: 'M6.5 12.5h7.5v-4h-2' }))
    }

    /** GET one room's merged chat transcript. */
    async function fetchRoomChat(roomId, signal) {
      const query = typeof roomId === 'string' && roomId !== '' ? `?room=${encodeURIComponent(roomId)}` : ''
      const response = await fetch(`${ROOM_CHAT_API}${query}`, { method: 'GET', signal })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        // The caller's status line stays the diagnostic.
      }
      if (!response.ok) throw new Error(payload?.error?.message ?? `HTTP ${String(response.status)}`)
      return payload ?? {}
    }

    /** POST the human's message into the room's leader Session. */
    async function sendRoomChat(roomId, text) {
      const response = await fetch(ROOM_CHAT_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: roomId, text }),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        // The caller's status line stays the diagnostic.
      }
      if (!response.ok || payload?.ok !== true) {
        throw new Error(payload?.error?.message ?? `HTTP ${String(response.status)}`)
      }
      return payload
    }

    /** HH:MM for one bubble; empty when the event carries no usable time. */
    function chatClock(value) {
      if (!Number.isFinite(value) || value <= 0) return ''
      try {
        return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      } catch {
        return ''
      }
    }

    /**
     * The room-chat page: one room read as a group chat.
     *
     * The layout is the WeChat one the user asked for: their own messages right,
     * every agent's message left with name and avatar, the host marked on its bubbles.
     * The transcript itself is computed by our host half from the member Sessions'
     * logs, so the page never guesses who said what.
     */
    function makeRoomChatPanel(ctx) {
      const t = createTranslator(ctx)
      return function RoomChatPanel() {
        const [state, setState] = useState({ status: 'loading', rooms: [], room: null, messages: [], warnings: [], error: null })
        const [selected, setSelected] = useState('')
        const [draft, setDraft] = useState('')
        const [sendState, setSendState] = useState({ status: 'idle', error: null, note: null })
        const [stick, setStick] = useState(true)
        const abortRef = useRef(null)
        const aliveRef = useRef(true)
        const scrollerRef = useRef(null)

        const load = useCallback(async () => {
          try {
            abortRef.current?.abort?.()
          } catch {
            // An already-settled controller is fine.
          }
          let controller = null
          try {
            controller = typeof AbortController === 'function' ? new AbortController() : null
          } catch {
            controller = null
          }
          abortRef.current = controller
          try {
            const payload = await fetchRoomChat(selected, controller?.signal)
            if (!aliveRef.current) return
            const rooms = Array.isArray(payload.rooms) ? payload.rooms : []
            setState({
              status: 'ready',
              rooms,
              room: payload.room ?? null,
              messages: Array.isArray(payload.messages) ? payload.messages : [],
              warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
              error: null,
            })
            if (selected === '' && payload.room !== null && payload.room !== undefined) {
              setSelected(String(payload.room.roomId))
            }
          } catch (error) {
            if (!aliveRef.current) return
            if (error !== null && typeof error === 'object' && error.name === 'AbortError') return
            setState((current) => ({ ...current, status: current.status === 'ready' ? 'ready' : 'error', error: messageOf(error) }))
          }
        }, [selected])

        useEffect(() => {
          aliveRef.current = true
          void load()
          const timer = setInterval(() => {
            // A hidden page must not poll: the chat is read when the user looks at it.
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            void load()
          }, CHAT_POLL_MS)
          return () => {
            aliveRef.current = false
            clearInterval(timer)
            try {
              abortRef.current?.abort?.()
            } catch {
              // Nothing left to cancel.
            }
          }
        }, [load])

        // Stay on the newest message unless the user scrolled up to read history.
        useEffect(() => {
          const scroller = scrollerRef.current
          if (scroller === null || !stick) return
          scroller.scrollTop = scroller.scrollHeight
        }, [state.messages, stick])

        const send = useCallback(async () => {
          const text = draft.trim()
          if (text === '' || sendState.status === 'sending' || state.room === null) return
          setSendState({ status: 'sending', error: null, note: null })
          try {
            await sendRoomChat(state.room.roomId, text)
            setDraft('')
            setSendState({ status: 'idle', error: null, note: t('chat.sent') })
            setStick(true)
            setTimeout(() => {
              void load()
            }, 350)
          } catch (error) {
            setSendState({ status: 'idle', error: messageOf(error), note: null })
          }
        }, [draft, sendState.status, state.room, t, load])

        /**
         * The selected room as a roster for the shared management dialog.
         *
         * Built ONLY from what the room-chat payload already carries: the
         * leader Session id and each registry member's `{ id, sessionId }`.
         * Nothing is invented — a member without a Session id is not manageable
         * and renders no 「管理」 button at all (0.7.0).
         */
        const roomForManage = state.room === null || typeof state.room !== 'object' ? null : state.room
        const manageRooms = roomForManage === null
          ? []
          : [{
            roomId: typeof roomForManage.roomId === 'string' ? roomForManage.roomId : '',
            leader: typeof roomForManage.leader === 'string' && roomForManage.leader !== ''
              ? {
                id: roomForManage.leader,
                role: 'leader',
                roomId: roomForManage.roomId,
                name: typeof roomForManage.leaderTitle === 'string' && roomForManage.leaderTitle !== ''
                  ? roomForManage.leaderTitle
                  : t('chat.leader'),
              }
              : null,
            members: (Array.isArray(roomForManage.members) ? roomForManage.members : [])
              .filter((member) => member !== null && typeof member === 'object' && typeof member.sessionId === 'string' && member.sessionId !== '')
              .map((member) => ({
                id: member.sessionId,
                role: 'member',
                roomId: roomForManage.roomId,
                memberId: typeof member.id === 'string' ? member.id : '',
                name: typeof member.id === 'string' && member.id !== '' ? member.id : shortLabel(member.sessionId),
              })),
          }]

        // The same shared manage dialog the floating panel and 团队 page use.
        const manage = useTeamManage({ t, rooms: manageRooms, ctx })
        manage.reloadRef.current = load

        const rosterNodes = manageRooms.length === 0
          ? []
          : [
            ...(manageRooms[0].leader === null ? [] : [{ node: manageRooms[0].leader, tag: t('team.leaderTag') }]),
            ...manageRooms[0].members.map((node) => ({ node, tag: t('chat.memberTag') })),
          ]
        const rosterRow = (node, tag) => h('div', {
          key: node.id,
          role: 'listitem',
          style: { alignItems: 'center', display: 'flex', flex: '1 1 240px', gap: '8px', minWidth: 0, padding: '3px 0' },
        },
        h('span', {
          style: {
            color: C.label1,
            fontWeight: tag === t('chat.memberTag') ? 400 : 600,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }, rowNameOf(node)),
        h('span', { style: { color: tag === t('chat.memberTag') ? C.label2 : C.brand, flex: '0 0 auto', fontSize: '10px' } }, tag),
        h('span', { style: { color: C.label2, flex: '0 0 auto', fontSize: '11px' } }, shortLabel(node.id)),
        h('span', { style: { flex: '1 1 auto' } }),
        manageButtonOf(t, () => manage.open(node)))

        const hostLabel = state.room === null
          ? ''
          : state.room.host === 'leader'
            ? t('chat.hostLeader')
            : t('chat.hostMember', { host: state.room.host })
        const meta = state.room === null
          ? ''
          : t('chat.meta', {
            room: state.room.roomId,
            host: hostLabel,
            rounds: String(state.room.rounds ?? 1),
          })

        const ghostButton = {
          border: `1px solid ${C.border}`,
          borderRadius: '6px',
          background: 'transparent',
          color: C.label1,
          cursor: 'pointer',
          padding: '3px 10px',
          fontSize: '11px',
        }
        const roomSelect = state.rooms.length === 0
          ? null
          : h('select', {
            value: selected,
            'aria-label': t('chat.select'),
            onChange: (event) => {
              setSelected(event.target.value)
              setState((current) => ({ ...current, messages: [], room: null }))
              setStick(true)
            },
            style: {
              marginLeft: 'auto',
              maxWidth: '260px',
              background: C.layer1,
              color: C.label1,
              border: `1px solid ${C.border}`,
              borderRadius: '6px',
              padding: '4px 8px',
              fontSize: '12px',
            },
          }, state.rooms.map((room) => h('option', { key: room.roomId, value: room.roomId },
            `${room.roomId} · ${t('chat.members', { count: String(room.memberCount ?? 0) })}`)))

        const rows = state.messages.map((message) => {
          const mine = message.role === 'user'
          const bubble = h('div', {
            style: {
              maxWidth: '76%',
              background: mine ? C.layer2 : C.layer1,
              border: `1px solid ${mine ? C.brand : C.border}`,
              borderRadius: mine ? '12px 12px 2px 12px' : '2px 12px 12px 12px',
              padding: '9px 12px',
              color: C.label1,
              fontSize: '13px',
              lineHeight: 1.65,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
            },
          }, message.text)
          const nameLine = h('div', {
            style: { display: 'flex', alignItems: 'baseline', gap: '6px', marginBottom: '3px', color: C.label2, fontSize: '11px' },
          },
          h('span', null, mine ? t('chat.you') : (message.speaker ?? t('chat.leader'))),
          message.host === true ? h('span', { style: { color: C.brand } }, `· ${t('chat.hostTag')}`) : null,
          h('span', null, chatClock(message.time)))
          const avatar = mine
            ? null
            : h('div', {
              'aria-hidden': 'true',
              style: {
                flex: '0 0 28px',
                width: '28px',
                height: '28px',
                borderRadius: '50%',
                background: C.layer2,
                border: `1px solid ${message.host === true ? C.brand : C.border}`,
                color: C.label2,
                fontSize: '12px',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                alignSelf: 'flex-start',
              },
            }, String(message.speaker ?? 'A').slice(0, 1).toUpperCase())
          return h('div', {
            key: message.id,
            role: 'listitem',
            style: { display: 'flex', justifyContent: mine ? 'flex-end' : 'flex-start', gap: '8px', marginBottom: '12px' },
          }, avatar, h('div', { style: { minWidth: 0 } }, nameLine, bubble))
        })

        const body = state.status === 'error' && state.messages.length === 0
          ? h('div', { style: { color: C.error, fontSize: '12px', padding: '12px 0' } },
            h('div', null, t('chat.error', { message: state.error ?? '' })),
            h('button', {
              type: 'button',
              onClick: () => {
                void load()
              },
              style: { ...ghostButton, marginTop: '8px' },
            }, t('chat.retry')))
          : state.rooms.length === 0
            ? h('div', { style: { color: C.label2, fontSize: '12px', padding: '12px 0' } }, t('chat.noRooms'))
            : state.messages.length === 0
              ? h('div', { style: { color: C.label2, fontSize: '12px', padding: '12px 0' } },
                state.status === 'loading' ? t('chat.loading') : t('chat.empty'))
              : rows

        return h('div', {
          style: {
            height: '100%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: C.base,
            color: C.label1,
            fontSize: '13px',
            paddingTop: 'var(--dsh-frame-top-clearance, 48px)',
            boxSizing: 'border-box',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '10px', padding: '12px 16px 4px', flexWrap: 'wrap' } },
          h('div', { style: { fontSize: '16px', fontWeight: 600, color: C.label1 } }, t('chat.title')),
          h('div', { style: { color: C.label2, fontSize: '11px' } }, meta),
          h('button', {
            type: 'button',
            onClick: () => {
              void load()
            },
            style: { ...ghostButton, marginLeft: 'auto' },
          }, t('chat.refresh')),
          roomSelect),
        h('div', { style: { padding: '0 16px 8px', color: C.label2, fontSize: '11px' } }, t('chat.subtitle')),
        rosterNodes.length > 0
          ? h('div', {
            role: 'group',
            'aria-label': t('chat.roster'),
            style: { borderBottom: `1px solid ${C.border}`, display: 'flex', flexWrap: 'wrap', gap: '4px 16px', padding: '0 16px 8px' },
          },
          h('div', { style: { alignItems: 'baseline', color: C.label2, display: 'flex', flex: '1 1 100%', fontSize: '11px', gap: '6px' } },
            h('span', null, t('chat.roster'))),
          h('div', { role: 'list', 'aria-label': t('chat.roster'), style: { display: 'flex', flexWrap: 'wrap', gap: '4px 16px', width: '100%' } },
            rosterNodes.map((entry) => rosterRow(entry.node, entry.tag))))
          : null,
        state.room !== null
          ? h('div', { style: { padding: '0 16px 8px', color: C.label2, fontSize: '11px' } },
            t('chat.hint', { rounds: String(state.room.rounds ?? 1) }))
          : null,
        state.warnings.length > 0
          ? h('div', { style: { padding: '0 16px 8px', color: C.warn, fontSize: '11px' } },
            state.warnings.join(' · ').slice(0, 240))
          : null,
        h('div', {
          ref: scrollerRef,
          role: 'log',
          'aria-live': 'polite',
          onScroll: (event) => {
            const element = event.currentTarget
            setStick(element.scrollHeight - element.scrollTop - element.clientHeight < 96)
          },
          style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '6px 16px 12px' },
        }, body),
        state.error !== null && state.messages.length > 0
          ? h('div', { style: { padding: '0 16px 6px', color: C.error, fontSize: '11px' } },
            t('chat.error', { message: state.error }))
          : null,
        h('div', { style: { borderTop: `1px solid ${C.border}`, padding: '10px 16px 14px', display: 'flex', gap: '8px', alignItems: 'flex-end' } },
          h('textarea', {
            value: draft,
            rows: 2,
            placeholder: t('chat.placeholder'),
            'aria-label': t('chat.placeholder'),
            onChange: (event) => {
              setDraft(event.target.value)
              if (sendState.note !== null || sendState.error !== null) setSendState({ status: 'idle', error: null, note: null })
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter' && event.shiftKey !== true) {
                event.preventDefault()
                void send()
              }
            },
            style: {
              flex: '1 1 auto',
              minHeight: '44px',
              maxHeight: '120px',
              resize: 'none',
              background: C.layer1,
              color: C.label1,
              border: `1px solid ${C.border}`,
              borderRadius: '10px',
              padding: '8px 10px',
              fontSize: '13px',
              lineHeight: 1.5,
              boxSizing: 'border-box',
            },
          }),
          h('button', {
            type: 'button',
            onClick: () => {
              void send()
            },
            disabled: sendState.status === 'sending' || state.room === null || draft.trim() === '',
            style: {
              border: `1px solid ${C.brand}`,
              borderRadius: '10px',
              background: 'transparent',
              color: C.label1,
              cursor: 'pointer',
              padding: '10px 16px',
              fontSize: '13px',
              fontWeight: 600,
              opacity: sendState.status === 'sending' || draft.trim() === '' ? 0.55 : 1,
            },
          }, sendState.status === 'sending' ? t('chat.sending') : t('chat.send'))),
        sendState.error !== null
          ? h('div', { style: { padding: '8px 16px 10px', color: C.error, fontSize: '11px' } }, sendState.error)
          : null,
        sendState.note !== null
          ? h('div', { style: { padding: '8px 16px 10px', color: C.label2, fontSize: '11px' } }, sendState.note)
          : null,
        manage.modal)
      }
    }

    // ------------------------------------------------- subagent manage page

    /** Sidebar id/order of the 子代理 page: beside 曦薇团队 (25) and 群聊 (26). */
    const SUBAGENT_PANEL_ID = 'xiwei-subagents'
    const SUBAGENT_PANEL_ORDER = 27

    /** The management list is not a live transcript: a slow poll is enough. */
    const SUBAGENT_POLL_MS = 20000

    /** `/api/fleet-ui/subagents` — GET lists the tree, POST stops or deletes one row. */
    const SUBAGENTS_API = 'api/fleet-ui/subagents'

    /** Status → dot colour; `detached`/`offline` are not the user's problem to fix. */
    const SUBAGENT_DOT = { running: C.success, idle: C.warn, detached: C.error, offline: C.idle }

    /** The `sidebar.panellist` glyph: a small tree of three nodes. */
    function SubagentListGlyph(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('rect', { x: '1.5', y: '2', width: '5', height: '4', rx: '1' }),
      h('rect', { x: '9.5', y: '10', width: '5', height: '4', rx: '1' }),
      h('path', { d: 'M4 6v3.5a2 2 0 0 0 2 2h3.5' }))
    }

    /** GET the subagent list for one tree root. */
    async function fetchSubagents(rootSessionId, signal) {
      const query = typeof rootSessionId === 'string' && rootSessionId !== ''
        ? `?root=${encodeURIComponent(rootSessionId)}`
        : ''
      const response = await fetch(`${SUBAGENTS_API}${query}`, { method: 'GET', signal })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        // The caller's status line stays the diagnostic.
      }
      if (!response.ok || payload?.ok !== true) {
        throw new Error(payload?.error?.message ?? `HTTP ${String(response.status)}`)
      }
      return payload
    }

    /** POST one stop/delete against a single subagent row. */
    async function postSubagentAction(payload) {
      const response = await fetch(SUBAGENTS_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      let body = null
      try {
        body = await response.json()
      } catch {
        // The caller's status line stays the diagnostic.
      }
      if (!response.ok || body?.ok !== true) {
        throw new Error(body?.error?.message ?? `HTTP ${String(response.status)}`)
      }
      return body
    }

    /**
     * The 子代理 page: every subagent of the current tree, newest activity first.
     *
     * Row actions are deliberately asymmetric. 「停止」 maps to
     * `subagents.interrupt`, which stops the current turn and keeps the child
     * resident and continuable. 「删除」 removes the log from disk, so it is
     * enabled only for a row this process does not hold — the kernel has no
     * single-child detach, and deleting a held log corrupts or resurrects it.
     * The page states both limits instead of pretending the button can remove a
     * row from the parent's append-only catalog.
     */
    function makeSubagentPanel(ctx) {
      const t = createTranslator(ctx)
      return function SubagentPanel() {
        const [state, setState] = useState({
          status: 'loading',
          rows: [],
          counts: {},
          warnings: [],
          rootId: '',
          error: null,
          updatedAt: 0,
        })
        /** `{ action: 'stop'|'delete', row } | null` — the confirmation dialog. */
        const [dialog, setDialog] = useState(null)
        const [busyId, setBusyId] = useState('')
        const [note, setNote] = useState(null)
        const abortRef = useRef(null)
        const aliveRef = useRef(true)

        const rootId = currentSessionIdOf(ctx)

        const load = useCallback(async () => {
          try {
            abortRef.current?.abort?.()
          } catch {
            // An already-settled controller is fine.
          }
          let controller = null
          try {
            controller = typeof AbortController === 'function' ? new AbortController() : null
          } catch {
            controller = null
          }
          abortRef.current = controller
          try {
            const payload = await fetchSubagents(rootId, controller?.signal)
            if (!aliveRef.current) return
            setState({
              status: 'ready',
              rows: Array.isArray(payload.rows) ? payload.rows : [],
              counts: payload.counts ?? {},
              warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
              rootId: typeof payload.rootId === 'string' ? payload.rootId : '',
              error: null,
              updatedAt: Number.isFinite(payload.generatedAt) ? payload.generatedAt : Date.now(),
            })
          } catch (error) {
            if (!aliveRef.current) return
            if (error !== null && typeof error === 'object' && error.name === 'AbortError') return
            setState((current) => ({ ...current, status: current.status === 'ready' ? 'ready' : 'error', error: messageOf(error) }))
          }
        }, [rootId])

        useEffect(() => {
          aliveRef.current = true
          void load()
          const timer = setInterval(() => {
            // A hidden page must not poll: the list is read when the user looks at it.
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            void load()
          }, SUBAGENT_POLL_MS)
          return () => {
            aliveRef.current = false
            clearInterval(timer)
            try {
              abortRef.current?.abort?.()
            } catch {
              // Nothing left to cancel.
            }
          }
        }, [load])

        const run = useCallback(async (action, row) => {
          setBusyId(row.id)
          setNote(null)
          try {
            const payload = { action, sessionId: row.id }
            if (state.rootId !== '') payload.rootSessionId = state.rootId
            if (action === 'delete') payload.confirm = true
            const result = await postSubagentAction(payload)
            setNote({ kind: 'ok', text: result?.note ?? t('subagent.done') })
            setDialog(null)
            await load()
          } catch (error) {
            setNote({ kind: 'error', text: t('subagent.actionError', { message: messageOf(error) }) })
          } finally {
            setBusyId('')
          }
        }, [state.rootId, t, load])

        const ghostButton = {
          border: `1px solid ${C.border}`,
          borderRadius: '6px',
          background: 'transparent',
          color: C.label1,
          cursor: 'pointer',
          padding: '3px 10px',
          fontSize: '11px',
        }

        // Search + status filter. A flat list of every descendant is unusable once a
        // tree has dozens of rows, so finding one by name and hiding the dead rows are
        // the two things this page owes the user.
        const [query, setQuery] = useState('')
        const [onlyRunning, setOnlyRunning] = useState(false)
        const Input = ui('Input', 'input')
        const Switch = ui('Switch', 'button')
        const visibleRows = state.rows.filter((row) => {
          if (onlyRunning && row.status !== 'running') return false
          const needle = query.trim().toLowerCase()
          if (needle === '') return true
          return [row.label, row.id, row.preview, row.title, row.parentId]
            .some((field) => typeof field === 'string' && field.toLowerCase().includes(needle))
        })

        const rowOf = (row) => {
          const busy = busyId === row.id
          const stopDisabled = busy
          const deleteDisabled = busy || row.deletable !== true
          const dot = SUBAGENT_DOT[row.status] ?? C.idle
          const meta = [
            `${row.mode}`,
            row.status,
            formatClock(row.lastActiveAt),
            row.parentId === undefined ? '' : `${t('subagent.parent')} ${shortLabel(row.parentId)}`,
          ].filter((part) => part !== '').join(' · ')
          return h('div', {
            key: row.id,
            role: 'listitem',
            style: {
              borderBottom: `1px solid ${C.border}`,
              padding: '9px 14px',
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
            h('span', {
              'aria-label': row.status,
              style: { width: '8px', height: '8px', borderRadius: '999px', background: dot, flex: '0 0 auto' },
            }),
            h('span', {
              title: row.label,
              style: { color: C.label1, fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, row.label),
            h('span', { style: { color: C.label2, fontSize: '11px', flex: '0 0 auto' } }, shortLabel(row.id)),
            h('span', { style: { flex: '1 1 auto' } }),
            h(OverlayButton, {
              disabled: stopDisabled,
              title: t('subagent.stopHint'),
              onClick: () => setDialog({ action: 'stop', row }),
              style: { opacity: stopDisabled ? 0.5 : 1 },
            }, busy ? t('subagent.acting') : t('subagent.stop')),
            h(OverlayButton, {
              disabled: deleteDisabled,
              title: row.deletable === true ? t('subagent.deleteHint') : (row.deleteWarning ?? t('subagent.deleteBlocked')),
              onClick: () => setDialog({ action: 'delete', row }),
              style: {
                border: `1px solid ${row.deletable === true ? C.border : C.border2}`,
                color: row.deletable === true ? C.error : C.label2,
                opacity: deleteDisabled ? 0.5 : 1,
                cursor: deleteDisabled ? 'default' : 'pointer',
              },
            }, t('subagent.delete'))),
          h('div', { style: { color: C.label2, fontSize: '11px', overflowWrap: 'anywhere' } }, meta),
          row.diagnostic !== undefined
            ? h('div', { style: { color: C.error, fontSize: '11px' } }, t('subagent.diagnostic', { reason: row.diagnostic }))
            : null,
          row.preview !== undefined && row.preview !== ''
            ? h('div', { style: { color: C.label2, fontSize: '11px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, row.preview)
            : (row.title !== undefined ? h('div', { style: { color: C.label2, fontSize: '11px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, row.title) : null),
          row.deletable !== true && row.deleteWarning !== undefined
            ? h('div', { style: { color: C.warn, fontSize: '10.5px' } }, row.deleteWarning)
            : null)
        }

        const rows = visibleRows.map(rowOf)
        const meta = state.status === 'ready'
          ? t('subagent.meta', {
            total: String(state.counts.total ?? state.rows.length),
            running: String(state.counts.running ?? 0),
            deletable: String(state.counts.deletable ?? 0),
          })
          : ''

        // The confirm step is a Host modal: it owns the mask, Escape and the focus
        // trap, and its buttons are the app's own buttons.
        const Modal = ui('Modal')
        const Button = ui('Button', 'button')
        const dialogBox = dialog === null
          ? null
          : h(Modal, {
            open: true,
            onClose: () => setDialog(null),
            title: dialog.action === 'delete' ? t('subagent.deleteTitle') : t('subagent.stopTitle'),
            closeLabel: t('subagent.cancel'),
            tone: dialog.action === 'delete' ? 'warning' : undefined,
            footer: h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
              h(Button, {
                variant: 'ghost',
                onClick: () => setDialog(null),
                style: { border: `1px solid ${C.border}`, color: C.label1 },
              }, t('subagent.cancel')),
              h(Button, {
                variant: 'ghost',
                disabled: busyId !== '',
                onClick: () => { void run(dialog.action, dialog.row) },
                style: {
                  background: C.layer2,
                  border: `1px solid ${dialog.action === 'delete' ? C.error : C.brand}`,
                  color: dialog.action === 'delete' ? C.error : C.label1,
                  fontWeight: 600,
                },
              }, busyId === '' ? t('subagent.confirm') : t('subagent.acting'))),
          },
          h('div', { style: { fontSize: '12px', lineHeight: 1.7, color: C.label2, whiteSpace: 'pre-wrap' } },
            dialog.action === 'delete'
              ? t('subagent.deleteBody', { name: dialog.row.label })
              : t('subagent.stopBody', { name: dialog.row.label })))

        return h('div', {
          style: {
            height: '100%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: C.base,
            color: C.label1,
            fontSize: '13px',
            paddingTop: 'var(--dsh-frame-top-clearance, 48px)',
            boxSizing: 'border-box',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '10px', padding: '12px 14px 6px', flexWrap: 'wrap' } },
          h('div', { style: { fontSize: '16px', fontWeight: 600 } }, t('subagent.title')),
          h('div', { style: { color: C.label2, fontSize: '11px' } }, meta),
          h('span', { style: { flex: '1 1 auto' } }),
          h(OverlayButton, { onClick: () => { void load() } }, t('subagent.refresh'))),
        h('div', { style: { padding: '0 14px 8px', color: C.label2, fontSize: '11px' } }, t('subagent.subtitle')),
        // The toolbar: one search box and one "running only" switch. Both are Host
        // controls, so they behave like every other field in the app.
        state.rows.length > 0
          ? h('div', { style: { alignItems: 'center', display: 'flex', gap: '12px', padding: '0 14px 10px' } },
            h(Input, {
              value: query,
              placeholder: t('subagent.searchPlaceholder'),
              'aria-label': t('subagent.searchPlaceholder'),
              onChange: (event) => setQuery(event.target.value),
              style: { flex: '0 1 280px', fontSize: '12px' },
            }),
            h('div', { style: { alignItems: 'center', display: 'flex', gap: '6px' } },
              h(Switch, {
                checked: onlyRunning,
                onChange: setOnlyRunning,
                label: t('subagent.onlyRunning'),
              }),
              h('span', { style: { color: C.label2, fontSize: '11px' } }, t('subagent.onlyRunning'))),
            h('span', { style: { flex: '1 1 auto' } }),
            h('span', { style: { color: C.label2, fontSize: '11px' } }, t('subagent.showing', { shown: String(visibleRows.length), total: String(state.rows.length) })))
          : null,
        h('div', { style: { padding: '0 14px 8px', color: C.warn, fontSize: '11px', lineHeight: 1.6 } }, t('subagent.limit')),
        state.warnings.length > 0
          ? h('div', { style: { padding: '0 14px 8px', color: C.warn, fontSize: '11px' } },
            t('subagent.warnings', { message: state.warnings.join(' · ').slice(0, 240) }))
          : null,
        note !== null
          ? h('div', { style: { padding: '0 14px 8px', color: note.kind === 'ok' ? C.success : C.error, fontSize: '11px' } }, note.text)
          : null,
        state.status === 'error' && state.rows.length === 0
          ? h('div', { style: { padding: '12px 14px', color: C.error, fontSize: '12px' } },
            h('div', null, t('subagent.error', { message: state.error ?? '' })),
            h('button', {
              type: 'button',
              onClick: () => {
                void load()
              },
              style: { ...ghostButton, marginTop: '8px' },
            }, t('subagent.retry')))
          : state.rows.length === 0
            ? h('div', { style: { padding: '12px 14px', color: C.label2, fontSize: '12px' } },
              state.status === 'loading' ? t('subagent.loading') : t('subagent.empty'))
            : visibleRows.length === 0
              ? h('div', { style: { padding: '12px 14px', color: C.label2, fontSize: '12px' } }, t('subagent.noMatch'))
              : h('div', {
                role: 'list',
                'aria-label': t('subagent.title'),
                style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto' },
              }, rows),
        dialogBox)
      }
    }

    /** The first 8 characters of an id, or the whole short one. */
    function shortLabel(id) {
      if (typeof id !== 'string') return ''
      return id.length > 8 ? `${id.slice(0, 8)}…` : id
    }

    return {
      // `remote.session` is a nested Client service: accessing it needs both names
      // declared, otherwise the proxy throws "Cannot get property remote.session
      // without inject". The spawn dialog reads the Host model catalog through it.
      inject: ['slots', 'remote', 'remote.session'],
      apply(ctx) {
        const labelOf = () => {
          try {
            return ctx.locale.bind(NS)('team.panel')
          } catch {
            return ZH['team.panel']
          }
        }
        // 1) The sidebar row, next to 插件 / 自动化任务 / 上下文洞察.
        guard('team-entry', () => ctx.slots.inject('sidebar.panellist', () => guard('team-entry-register', () => claimSeat('team-entry', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: TEAM_PANEL_ID,
          order: TEAM_PANEL_ORDER,
          locale: NS,
          label: labelOf,
        }, XiweiTeamGlyph)))))
        // 2) The page the row addresses: the layout's root `main` keyed slot.
        guard('team-panel', () => ctx.slots.inject('main', () => guard('team-panel-register', () => claimSeat('team-panel', () => ctx.slots.register({
          name: 'main',
          key: TEAM_PANEL_ID,
          locale: NS,
        }, makeTeamPanel(ctx))))))
        // 2b) The room-chat page: one room read as a group chat, with a composer
        //     that speaks into the leader Session. Same sidebar mechanism, its own id.
        const chatLabelOf = () => {
          try {
            return ctx.locale.bind(NS)('chat.panel')
          } catch {
            return ZH['chat.panel']
          }
        }
        guard('room-chat-entry', () => ctx.slots.inject('sidebar.panellist', () => guard('room-chat-entry-register', () => claimSeat('room-chat-entry', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: CHAT_PANEL_ID,
          order: CHAT_PANEL_ORDER,
          locale: NS,
          label: chatLabelOf,
        }, RoomChatGlyph)))))
        guard('room-chat-panel', () => ctx.slots.inject('main', () => guard('room-chat-panel-register', () => claimSeat('room-chat-panel', () => ctx.slots.register({
          name: 'main',
          key: CHAT_PANEL_ID,
          locale: NS,
        }, makeRoomChatPanel(ctx))))))
        // 2c) The 子代理 page: one row per subagent of the current tree, newest
        //     activity first, with a stop (interrupt) and a delete (log removal)
        //     action. The delete is disabled for any live row on purpose.
        const subagentLabelOf = () => {
          try {
            return ctx.locale.bind(NS)('subagent.panel')
          } catch {
            return ZH['subagent.panel']
          }
        }
        guard('subagent-entry', () => ctx.slots.inject('sidebar.panellist', () => guard('subagent-entry-register', () => claimSeat('subagent-entry', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: SUBAGENT_PANEL_ID,
          order: SUBAGENT_PANEL_ORDER,
          locale: NS,
          label: subagentLabelOf,
        }, SubagentListGlyph)))))
        guard('subagent-panel', () => ctx.slots.inject('main', () => guard('subagent-panel-register', () => claimSeat('subagent-panel', () => ctx.slots.register({
          name: 'main',
          key: SUBAGENT_PANEL_ID,
          locale: NS,
        }, makeSubagentPanel(ctx))))))
        // 3) The floating panel: `shell.overlay` renders into the app frame with
        //    NO backdrop. It carries its own always-on handle, keeps
        //    `pointer-events: none` on nothing but its two children, and toggles
        //    through the page-wide store the row badge shares.
        guard('team-overlay', () => ctx.slots.inject('shell.overlay', () => guard('team-overlay-register', () => claimSeat('team-overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'xiwei-team.panel',
          order: 30,
          locale: NS,
        }, makeTeamOverlay(ctx))))))
        // 4) The row badge: a tiny 「团队·N」 on the room leader's own sidebar
        //    row (trailing, after the time label). Non-leader rows render nothing;
        //    clicking it toggles the floating panel above.
        guard('team-row-badge', () => ctx.slots.inject('sidebar.session.row.trailing', () => guard('team-row-badge-register', () => claimSeat('team-row-badge', () => ctx.slots.register({
          name: 'sidebar.session.row.trailing',
          id: 'xiwei-team-badge',
          order: 10,
          locale: NS,
        }, makeTeamRowBadge(ctx))))))
        // `conversation.view` id `fleet` remains dsh-context's; we never shadow it,
        // and the old `team` tab was removed at the user's request.
        if (failures.length > 0) console.warn('[dsh-fleet-ui] seats failed:', failures)
      },
      /**
       * Test seam only: the headless smoke test drives the components and the
       * open helpers directly, since it cannot install real slots. The runtime
       * loader ignores extra properties.
       */
      components: {
        FleetView,
        makeTeamPanel,
        makeRoomChatPanel,
        makeSubagentPanel,
        fetchSubagents,
        postSubagentAction,
        fetchRoomChat,
        sendRoomChat,
        chatClock,
        makeTeamOverlay,
        makeTeamRowBadge,
        manageTargetOf,
        teamBadgeOf,
        selectTeamPanel,
        currentSessionIdOf,
        fetchTeamRoster,
        toggleTeamOverlay,
        setTeamOverlayOpen,
        isTeamOverlayOpen,
        subscribeTeamOverlay,
        toggleTeamNode,
        loadRosterLeaders,
        openSessionNode,
        openFleetView,
        addressOf,
        createTranslator,
      },
    }
  },
})
