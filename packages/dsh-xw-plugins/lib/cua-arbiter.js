/**
 * CUA request arbiter — one desktop, several agents.
 *
 * Computer-Use tools act on the ONE physical desktop. When two agents call them
 * at the same time they fight: each click lands wherever the other agent just
 * put things. This module gives the desktop a lease:
 *
 *   - Mutating CUA tools (`click`, `type_text`, `launch_app`, …) run one agent
 *     at a time, in arrival order. Read-only tools (`get_window_state`, …)
 *     never wait.
 *   - `handoffMode: 'turn'` (default) is the conservative排队 rule the user
 *     asked for first: the next agent starts only when the holder's TURN ends
 *     (the Host calls `releaseTurn`) — not between its tool calls. A hard
 *     safety limit (`turnHardLimitMs`) keeps a stuck holder from freezing the
 *     desktop forever.
 *   - `handoffMode: 'burst'` is the fine-grained alternative: the lease is
 *     released after `idleHandoffMs` of quiet, and a holder that runs longer
 *     than `maxHoldMs` yields at its next quiet point so nobody starves.
 *   - Every session keeps a ledger: its last snapshot (windows / focus) and
 *     the last few actions, plus the window LAYOUT it started from. When the
 *     lease comes back after somebody else used the desktop, the arbiter can
 *     plan a window-level rollback (restore that session's window frames and
 *     foreground) and hands the agent a note describing what changed.
 *
 * The module is pure: no timers it cannot inject, no Host calls. `index.js`
 * owns the Cordis wiring and the actual CUA dispatch used for layout restore.
 *
 * @module dsh-xw-plugins/lib/cua-arbiter
 */

/** Every CUA tool name starts with this. */
export const CUA_PREFIX = 'cua_driver_native__'

/**
 * Tools that only read. They are safe to run while another agent mutates the
 * desktop, so they never join the queue.
 */
const READ_ONLY_TOOLS = new Set([
  'check_permissions',
  'clipboard_read',
  'debug_window_info',
  'get_accessibility_tree',
  'get_agent_cursor_state',
  'get_browser_state',
  'get_config',
  'get_cursor_position',
  'get_desktop_state',
  'get_recording_state',
  'get_screen_size',
  'get_session',
  'get_session_state',
  'get_window_state',
  'health_report',
  'list_apps',
  'list_sessions',
  'list_windows',
  'zoom',
])

/**
 * Classify one tool name.
 * @param name - the tool name the model called.
 * @returns `read` for snapshot/inspection tools, `control` for everything that
 * can change the desktop, `none` for a tool this module does not manage.
 */
export function cuaToolKind(name) {
  if (typeof name !== 'string' || !name.startsWith(CUA_PREFIX)) return 'none'
  const short = name.slice(CUA_PREFIX.length)
  return READ_ONLY_TOOLS.has(short) ? 'read' : 'control'
}

/** A refusal the model can read: the desktop stayed busy past the wait budget. */
export class CuaBusyError extends Error {
  /**
   * @param message - already user/model-facing Chinese sentence.
   * @param detail - structured facts for logs and the status surface.
   */
  constructor(message, detail = {}) {
    super(message)
    this.name = 'CuaBusyError'
    this.detail = detail
  }
}

/** Short session label for notes: ids are long and unreadable in a tool result. */
function shortId(value) {
  const text = typeof value === 'string' ? value : ''
  return text.length > 10 ? `${text.slice(0, 8)}…` : text
}

/** Truncate one argument digest so a ledger entry stays small. */
function digestArguments(args) {
  let text
  try {
    text = JSON.stringify(args ?? null)
  } catch {
    text = String(args)
  }
  if (typeof text !== 'string') return ''
  return text.length > 160 ? `${text.slice(0, 157)}…` : text
}

/** Pull the window list / focus out of a snapshot result without trusting its shape. */
function summarizeSnapshot(toolName, value, now) {
  const record = { tool: toolName, at: now, windows: [], focused: null, elements: null }
  if (value === null || typeof value !== 'object') return record
  // MCP-backed tools carry their structured data under `structuredContent`.
  const structured = value.structuredContent !== undefined ? value.structuredContent : value
  if (structured === null || typeof structured !== 'object') return record
  const list = Array.isArray(structured)
    ? structured
    : Array.isArray(structured._legacy_windows)
      ? structured._legacy_windows
      : Array.isArray(structured.windows) ? structured.windows : []
  record.windows = list.slice(0, 16).map((item) => {
    const row = item !== null && typeof item === 'object' ? item : {}
    const windowId = typeof row.window_id === 'number' ? row.window_id : typeof row.id === 'number' ? row.id : undefined
    const bounds = row.bounds !== null && typeof row.bounds === 'object'
      ? row.bounds
      : { x: row.x, y: row.y, width: row.width, height: row.height }
    return {
      pid: typeof row.pid === 'number' ? row.pid : undefined,
      windowId,
      title: typeof row.title === 'string' ? row.title.slice(0, 60) : undefined,
      bounds: typeof bounds.width === 'number' && typeof bounds.height === 'number'
        && typeof bounds.x === 'number' && typeof bounds.y === 'number'
        ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
        : undefined,
    }
  })
  if (typeof structured.focused_window_id === 'number') record.focused = structured.focused_window_id
  else if (typeof structured.focusedWindowId === 'number') record.focused = structured.focusedWindowId
  if (Array.isArray(structured.elements)) record.elements = structured.elements.length
  else if (typeof structured.elements === 'number') record.elements = structured.elements
  else if (typeof structured.element_count === 'number') record.elements = structured.element_count
  return record
}

/** One line describing a saved snapshot, for the resume note. */
function describeSnapshot(record) {
  if (record === undefined) return ''
  const parts = []
  if (record.windows.length > 0) {
    const first = record.windows.find((window) => window.windowId === record.focused) ?? record.windows[0]
    parts.push(`窗口 ${record.windows.length} 个（当前关注 ${first.windowId ?? '?'}${first.title === undefined ? '' : `「${first.title}」`}）`)
  }
  if (record.elements !== null) parts.push(`元素 ${record.elements} 个`)
  return parts.join('，')
}

/**
 * The arbiter. One instance per plugin load; all state is in memory.
 *
 * Time is read through `options.now` so tests can pin it; the queue handoff
 * timer is injectable the same way (`setTimeout`/`clearTimeout` defaults).
 */
export class CuaArbiter {
  /**
   * @param options - tuning; every field has a production default.
   */
  constructor(options = {}) {
    this.handoffMode = options.handoffMode ?? 'turn'
    this.idleHandoffMs = options.idleHandoffMs ?? 1_200
    this.maxHoldMs = options.maxHoldMs ?? 8_000
    this.turnHardLimitMs = options.turnHardLimitMs ?? 15 * 60_000
    this.waitTimeoutMs = options.waitTimeoutMs ?? 10 * 60_000
    this.actionMemory = options.actionMemory ?? 12
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? setTimeout
    this.clearTimer = options.clearTimer ?? clearTimeout
    /** Session id holding the desktop lease, or null. */
    this.holder = null
    /** When the current holder got the lease. */
    this.holderSince = 0
    /** Calls from the holder currently in flight (same-agent calls may overlap). */
    this.holderActive = 0
    /** Set when the holder should yield at its next quiet point (burst slicing / turn end). */
    this.yieldPending = false
    /** FIFO of sessions waiting for the lease. */
    this.queue = []
    /** Per-session ledger: snapshot, layout, recent actions, pending resume note. */
    this.sessions = new Map()
    /** Last handoff, for the status surface. */
    this.lastHandoff = null
    this.handoffTimer = null
    this.slices = 0
    this.waits = 0
    this.refusals = 0
  }

  /** The ledger entry for one session, created on first use. */
  entry(sessionId) {
    let record = this.sessions.get(sessionId)
    if (record === undefined) {
      record = { sessionId, snapshot: undefined, layout: undefined, actions: [], lastActiveAt: 0, resume: undefined }
      this.sessions.set(sessionId, record)
    }
    return record
  }

  /** Whether a session currently holds the lease. */
  holds(sessionId) {
    return this.holder !== null && this.holder === sessionId
  }

  /**
   * Ask for the desktop for one call.
   *
   * @param sessionId - calling agent's session id.
   * @param toolName - the CUA tool name (for the status surface and notes).
   * @param signal - the call's abort signal.
   * @returns `{ waitedMs, switched }` once granted. `switched` is true when the
   * lease came back from another session, i.e. its resume note may exist and
   * its layout may need restoring.
   * @throws {CuaBusyError} when the wait budget or the caller's signal ends it.
   */
  async begin(sessionId, toolName, signal) {
    const startedAt = this.now()
    if (this.holder === sessionId) {
      if (this.holderActive === 0) this.cancelHandoff()
      this.holderActive += 1
      if (this.handoffMode === 'burst' && this.sliceExpired()) this.yieldPending = true
      return { waitedMs: 0, switched: false }
    }
    if (this.holder === null && this.queue.length === 0) {
      const switched = this.grant(sessionId, startedAt)
      this.holderActive = 1
      return { waitedMs: 0, switched }
    }
    // Enqueue (or join an existing entry for the same session, so a batch of
    // parallel calls from one waiter is granted together).
    let row = this.queue.find((candidate) => candidate.sessionId === sessionId)
    if (row === undefined) {
      row = { sessionId, waiters: [], enqueuedAt: this.now(), toolName }
      this.queue.push(row)
    }
    this.waits += 1
    const waitStarted = this.now()
    const grantedAt = await new Promise((resolve, reject) => {
      let settled = false
      const waiter = {
        toolName,
        resolve: (value) => {
          if (settled) return
          settled = true
          resolve(value)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          reject(error)
        },
      }
      const timer = this.setTimer(() => {
        this.removeWaiter(row, waiter)
        this.refusals += 1
        waiter.reject(new CuaBusyError(
          `桌面正被另一个代理使用，本次界面操作排队 ${Math.round(this.waitTimeoutMs / 60_000)} 分钟仍未轮到，已放弃。`
            + '请稍后重试；如果只是读画面，可以用 cua_driver_native__get_window_state 等只读工具。',
          { waitingMs: this.now() - waitStarted, holder: this.holder, tool: toolName },
        ))
      }, this.waitTimeoutMs)
      waiter.timer = timer
      waiter.onAbort = () => {
        this.clearTimer(timer)
        this.removeWaiter(row, waiter)
        const error = new Error('界面操作排队被取消')
        error.name = 'AbortError'
        waiter.reject(error)
      }
      if (signal !== undefined) {
        if (signal.aborted === true) {
          this.clearTimer(timer)
          this.removeWaiter(row, waiter)
          waiter.reject(Object.assign(new Error('界面操作排队被取消'), { name: 'AbortError' }))
          return
        }
        waiter.signal = signal
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      row.waiters.push(waiter)
      row.toolName = toolName
    })
    this.holderActive += 1
    return {
      waitedMs: this.now() - startedAt,
      switched: grantedAt?.switched ?? false,
    }
  }

  /** Remove one waiter and drop the queue row once it is empty. */
  removeWaiter(row, waiter) {
    if (row === undefined) return
    if (waiter.timer !== undefined) this.clearTimer(waiter.timer)
    if (waiter.signal !== undefined) waiter.signal.removeEventListener?.('abort', waiter.onAbort)
    const index = row.waiters.indexOf(waiter)
    if (index >= 0) row.waiters.splice(index, 1)
    if (row.waiters.length === 0) {
      const queueIndex = this.queue.indexOf(row)
      if (queueIndex >= 0) this.queue.splice(queueIndex, 1)
    }
  }

  /** Give the lease to one session; returns whether the previous holder differed. */
  grant(sessionId, at) {
    const previous = this.holder
    this.holder = sessionId
    this.holderSince = at
    this.yieldPending = false
    this.holderActive = 0
    const switched = previous !== null && previous !== sessionId
    if (switched) {
      this.lastHandoff = { from: previous, to: sessionId, at: this.now() }
      const interrupted = this.interruptions(sessionId)
      if (interrupted.length > 0) this.entry(sessionId).resume = this.buildResume(sessionId, interrupted)
    }
    this.slices += 1
    return switched
  }

  /** Actions another session performed while this session was idle. */
  interruptions(sessionId) {
    const me = this.sessions.get(sessionId)
    const since = me?.lastActiveAt ?? 0
    const list = []
    for (const [otherId, record] of this.sessions) {
      if (otherId === sessionId) continue
      for (const action of record.actions) {
        if (action.at > since) list.push({ ...action, sessionId: otherId })
      }
    }
    return list.sort((left, right) => left.at - right.at).slice(-6)
  }

  /** Build the resume note from the ledger. */
  buildResume(sessionId, interrupted) {
    const me = this.entry(sessionId)
    const last = interrupted.at(-1)
    const lines = []
    const others = [...new Set(interrupted.map((action) => shortId(action.sessionId)))]
    if (last !== undefined) {
      lines.push(`你在等待期间，桌面被 ${others.join('、')} 用过 ${interrupted.length} 次；最近一次是 ${shortId(last.sessionId)} 的 ${last.tool}。`)
    }
    const snapshot = describeSnapshot(me.snapshot)
    if (snapshot !== '') lines.push(`你上一份界面快照：${snapshot}。`)
    const lastAction = me.actions.at(-1)
    if (lastAction !== undefined) {
      lines.push(`你上次的操作：${lastAction.tool}${lastAction.arguments === '' ? '' : ` ${lastAction.arguments}`}。`)
    }
    lines.push('继续之前注意：旧坐标与元素标记（element_token）可能已经失效，如果下一步要点击，先调用 cua_driver_native__get_window_state 重新取一次快照；只读工具不受排队影响。')
    return lines.join('')
  }

  /** Append one line to the session's pending resume note (written by the layout restore). */
  appendResume(sessionId, text) {
    if (typeof text !== 'string' || text === '') return
    const record = this.entry(sessionId)
    record.resume = record.resume === undefined ? text : `${record.resume}${text}`
  }

  /** Consume the session's resume note, if any. */
  takeResume(sessionId) {
    const record = this.sessions.get(sessionId)
    if (record === undefined || record.resume === undefined) return undefined
    const note = record.resume
    record.resume = undefined
    return note
  }

  /** Record one finished call's effect on the ledger. */
  observed(sessionId, toolName, args, result) {
    const record = this.entry(sessionId)
    record.lastActiveAt = this.now()
    const failed = result !== null && typeof result === 'object' && result.isError === true
    const value = result !== null && typeof result === 'object' && result.isError !== true ? result.value : undefined
    const kind = cuaToolKind(toolName)
    if (kind === 'read' && value !== undefined) {
      record.snapshot = summarizeSnapshot(toolName, value, this.now())
      return
    }
    if (kind !== 'control') return
    record.actions.push({
      tool: toolName,
      arguments: digestArguments(args),
      at: this.now(),
      ok: !failed,
    })
    if (record.actions.length > this.actionMemory) record.actions.splice(0, record.actions.length - this.actionMemory)
  }

  /** Observe a call that failed before dispatch, so the ledger still reflects the attempt. */
  observedFailure(sessionId, toolName, args) {
    this.observed(sessionId, toolName, args, { isError: true })
  }

  /**
   * Remember the window layout this session started from, unless one is stored.
   *
   * The stored layout is the rollback TARGET: the desktop as this agent found it
   * before it began working. Later changes by other agents do not overwrite it.
   * @param sessionId - owning session.
   * @param windows - window rows (`pid`, `window_id`/`id`, `title`, `bounds`/`x`…).
   * @param focused - the focused window id, when the source reports it.
   */
  rememberLayout(sessionId, windows, focused) {
    const record = this.entry(sessionId)
    if (record.layout !== undefined) return
    const rows = Array.isArray(windows) ? windows : []
    record.layout = {
      at: this.now(),
      windows: rows.slice(0, 24).map((row) => {
        const item = row !== null && typeof row === 'object' ? row : {}
        const bounds = item.bounds !== null && typeof item.bounds === 'object'
          ? item.bounds
          : { x: item.x, y: item.y, width: item.width, height: item.height }
        return {
          pid: typeof item.pid === 'number' ? item.pid : undefined,
          windowId: typeof item.window_id === 'number' ? item.window_id : typeof item.id === 'number' ? item.id : undefined,
          title: typeof item.title === 'string' ? item.title.slice(0, 60) : undefined,
          bounds: typeof bounds.width === 'number' && typeof bounds.height === 'number'
            && typeof bounds.x === 'number' && typeof bounds.y === 'number'
            ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
            : undefined,
        }
      }),
      focused: typeof focused === 'number' ? focused : null,
    }
  }

  /** Whether a session has a rollback target to restore. */
  hasLayout(sessionId) {
    return this.entry(sessionId).layout !== undefined
  }

  /**
   * Plan a window-level rollback against the CURRENT window list.
   *
   * Only windows that still exist are restored (frame + foreground); a window
   * that disappeared is reported, never relaunched or killed — closing or
   * reopening somebody's app is not a safe generic operation.
   * @param sessionId - session whose saved layout is the target.
   * @param currentWindows - windows reported by `list_windows` right now.
   * @returns frames to apply, the window to bring to front, and what is missing.
   */
  planLayoutRestore(sessionId, currentWindows) {
    const layout = this.entry(sessionId).layout
    if (layout === undefined) return { frames: [], focus: null, missing: [] }
    const current = Array.isArray(currentWindows) ? currentWindows : []
    const present = new Set()
    for (const row of current) {
      const item = row !== null && typeof row === 'object' ? row : {}
      const windowId = typeof item.window_id === 'number' ? item.window_id : typeof item.id === 'number' ? item.id : undefined
      const pid = typeof item.pid === 'number' ? item.pid : undefined
      if (windowId !== undefined && pid !== undefined) present.add(`${pid}:${windowId}`)
    }
    const frames = []
    const missing = []
    for (const window of layout.windows) {
      if (window.windowId === undefined || window.pid === undefined) continue
      if (!present.has(`${window.pid}:${window.windowId}`)) {
        missing.push(window.title ?? `${window.pid}:${window.windowId}`)
        continue
      }
      if (window.bounds !== undefined) {
        frames.push({
          pid: window.pid,
          windowId: window.windowId,
          bounds: window.bounds,
          title: window.title,
        })
      }
    }
    const focus = layout.focused === null
      ? null
      : frames.find((frame) => frame.windowId === layout.focused) ?? null
    return { frames, focus, missing }
  }

  /** Release one call; the last call of a holder decides the next handoff. */
  finish(sessionId) {
    if (this.holder !== sessionId) return
    this.holderActive = Math.max(0, this.holderActive - 1)
    if (this.holderActive > 0) return
    this.entry(sessionId).lastActiveAt = this.now()
    if (this.queue.length === 0) {
      this.holder = null
      this.holderSince = 0
      this.yieldPending = false
      this.cancelHandoff()
      return
    }
    if (this.handoffMode === 'burst') {
      if (this.yieldPending) {
        this.cancelHandoff()
        this.releaseToNext()
        return
      }
      this.scheduleHandoff()
      return
    }
    // Turn mode: the next agent waits for this turn to end (releaseTurn) or for
    // the safety limit.
    this.scheduleTurnLimit()
  }

  /** The holder's turn ended (or its agent went idle/disposed): hand the desktop over. */
  releaseTurn(sessionId) {
    if (this.holder !== sessionId) return
    if (this.holderActive > 0) {
      this.yieldPending = true
      return
    }
    this.cancelHandoff()
    if (this.queue.length > 0) this.releaseToNext()
    else {
      this.holder = null
      this.holderSince = 0
    }
  }

  /** Arm the burst idle handoff. */
  scheduleHandoff() {
    this.cancelHandoff()
    this.handoffTimer = this.setTimer(() => {
      this.handoffTimer = null
      if (this.holderActive === 0 && this.holder !== null && this.queue.length > 0) this.releaseToNext()
    }, this.idleHandoffMs)
    this.unrefTimer()
  }

  /** Arm the turn-mode safety limit. */
  scheduleTurnLimit() {
    this.cancelHandoff()
    this.handoffTimer = this.setTimer(() => {
      this.handoffTimer = null
      if (this.holderActive === 0 && this.holder !== null && this.queue.length > 0) this.releaseToNext()
    }, this.turnHardLimitMs)
    this.unrefTimer()
  }

  /** Never keep the Host process alive just for a handoff. */
  unrefTimer() {
    const timer = this.handoffTimer
    if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
  }

  /** Cancel a pending handoff/limit timer. */
  cancelHandoff() {
    if (this.handoffTimer !== null) {
      this.clearTimer(this.handoffTimer)
      this.handoffTimer = null
    }
  }

  /** Move the lease to the first waiting session and wake its calls. */
  releaseToNext() {
    this.cancelHandoff()
    const next = this.queue.shift()
    if (next === undefined) {
      this.holder = null
      this.holderSince = 0
      return
    }
    const waiters = next.waiters.splice(0, next.waiters.length)
    const switched = this.grant(next.sessionId, this.now())
    for (const waiter of waiters) {
      if (waiter.timer !== undefined) this.clearTimer(waiter.timer)
      if (waiter.signal !== undefined) waiter.signal.removeEventListener?.('abort', waiter.onAbort)
      waiter.resolve({ switched })
    }
  }

  /** Whether the burst holder already exceeded its slice while someone waits. */
  sliceExpired() {
    return this.holder !== null
      && this.queue.length > 0
      && this.now() - this.holderSince >= this.maxHoldMs
  }

  /** Public status for the Host route, the `plugin_drawers` tool, and the tab. */
  status() {
    const at = this.now()
    return {
      holder: this.holder,
      holderSince: this.holderSince === 0 ? null : this.holderSince,
      holdingMs: this.holder === null ? 0 : Math.max(0, at - this.holderSince),
      queue: this.queue.map((row) => ({
        sessionId: row.sessionId,
        tool: row.toolName,
        waitingMs: Math.max(0, at - row.enqueuedAt),
        calls: row.waiters.length,
      })),
      lastHandoff: this.lastHandoff,
      slices: this.slices,
      waits: this.waits,
      refusals: this.refusals,
      handoffMode: this.handoffMode,
      idleHandoffMs: this.idleHandoffMs,
      maxHoldMs: this.maxHoldMs,
      turnHardLimitMs: this.turnHardLimitMs,
      waitTimeoutMs: this.waitTimeoutMs,
      sessions: [...this.sessions.entries()].map(([sessionId, record]) => ({
        sessionId,
        snapshot: record.snapshot === undefined ? null : {
          tool: record.snapshot.tool,
          windows: record.snapshot.windows.length,
          focused: record.snapshot.focused,
          elements: record.snapshot.elements,
          at: record.snapshot.at,
        },
        layout: record.layout === undefined ? null : {
          windows: record.layout.windows.length,
          focused: record.layout.focused,
          at: record.layout.at,
        },
        lastAction: record.actions.at(-1) ?? null,
      })),
    }
  }

  /** Drop every timer and waiter (plugin unload). */
  dispose() {
    this.cancelHandoff()
    for (const row of this.queue.splice(0, this.queue.length)) {
      for (const waiter of row.waiters.splice(0, row.waiters.length)) {
        if (waiter.timer !== undefined) this.clearTimer(waiter.timer)
        waiter.reject(Object.assign(new Error('界面操作排队已停止'), { name: 'AbortError' }))
      }
    }
    this.holder = null
    this.holderActive = 0
  }
}
