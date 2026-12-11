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
 * @module dsh-plugin-drawers/lib/cua-arbiter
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

/**
 * Control tools whose target is a specific window when the call names both
 * `pid` and a window id. Those calls get their own `win:<pid>:<windowId>` lane,
 * so two agents working on two windows do not have to wait for each other.
 *
 * Everything else — `launch_app`, `bring_to_front` (focus), the
 * `browser_*` family, a click that only has screen coordinates, whole-desktop
 * capture — cannot be pinned to one window and therefore uses the exclusive
 * `desktop` lane. Guessing a window there would let two really-global actions
 * run at once.
 */
const WINDOW_TARGETED_TOOLS = new Set([
  'click',
  'double_click',
  'right_click',
  'type_text',
  'press_key',
  'hotkey',
  'scroll',
  'drag',
  'set_window_frame',
  'get_window_state',
  'zoom',
])

/** A finite number from one argument field, or undefined. */
function numberField(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** The window id an argument object names, accepting both spellings. */
function windowIdOf(args) {
  if (args === null || typeof args !== 'object') return undefined
  return numberField(args.windowId) ?? numberField(args.window_id)
}

/** The lane key for one concrete window. */
export function windowLaneKey(pid, windowId) {
  return `win:${String(pid)}:${String(windowId)}`
}

/**
 * Decide which lane one Computer-Use call belongs to.
 *
 * A lane is a serialization domain, not a permission: calls in different
 * window lanes may run concurrently, the `desktop` lane excludes every other
 * lane, and calls that cannot name one window use `desktop`.
 *
 * @param name - the CUA tool name.
 * @param args - the call arguments (pid / windowId / window_id).
 * @returns `{ lane, kind, pid?, windowId? }`; `kind` is `desktop` or `window`.
 */
export function cuaLaneOf(name, args) {
  const short = typeof name === 'string' && name.startsWith(CUA_PREFIX) ? name.slice(CUA_PREFIX.length) : ''
  const pid = numberField(args?.pid)
  const windowId = windowIdOf(args)
  if (short !== '' && WINDOW_TARGETED_TOOLS.has(short) && pid !== undefined && windowId !== undefined) {
    return { lane: windowLaneKey(pid, windowId), kind: 'window', pid, windowId }
  }
  return { lane: 'desktop', kind: 'desktop' }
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
    /**
     * Lane plane (the current model): one map entry per serialization domain.
     * `desktop` is exclusive against every other lane; `win:<pid>:<windowId>`
     * lanes run in parallel with each other. Lanes are granted per CALL, so a
     * single slow action never reserves the whole desktop for a whole turn.
     */
    this.lanes = new Map()
    this.laneSeq = 0
    /** Acquisition order per session, so a context-less finish can release the right lane. */
    this.acquisitions = new Map()
    this.laneSlices = 0
    this.laneWaits = 0
    this.laneRefusals = 0
    this.lastLaneHandoff = null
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
   * @param context - optional lane context (`cuaLaneOf(name, args)` or
   *   `{ lane: 'desktop' }`). Omitted keeps the legacy whole-desktop lease so
   *   existing callers keep their exact behaviour.
   * @returns `{ waitedMs, switched }` once granted. `switched` is true when the
   * lease came back from another session, i.e. its resume note may exist and
   * its layout may need restoring.
   * @throws {CuaBusyError} when the wait budget or the caller's signal ends it.
   */
  async begin(sessionId, toolName, signal, context) {
    const startedAt = this.now()
    if (context !== undefined && context !== null) {
      return this.beginLane(sessionId, toolName, signal, context)
    }
    if (this.holder === sessionId) {
      if (this.holderActive === 0) this.cancelHandoff()
      this.holderActive += 1
      if (this.handoffMode === 'burst' && this.sliceExpired()) this.yieldPending = true
      return { waitedMs: 0, switched: false }
    }
    if (this.holder === null && this.queue.length === 0 && this.lanesIdle()) {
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
   * A v2 rollback point also records each window's stacking position
   * (`z_index`, higher = closer to the front) and whether it was minimized, so
   * a restore can recreate the stack and report what it cannot recreate.
   * @param sessionId - owning session.
   * @param windows - window rows (`pid`, `window_id`/`id`, `title`, `bounds`/`x`…,
   *   optional `z_index`, `minimized`).
   * @param focused - the focused window id, when the source reports it.
   */
  rememberLayout(sessionId, windows, focused) {
    const record = this.entry(sessionId)
    if (record.layout !== undefined) return
    const rows = Array.isArray(windows) ? windows : []
    record.layout = {
      version: 2,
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
          zIndex: typeof item.z_index === 'number' ? item.z_index
            : typeof item.zIndex === 'number' ? item.zIndex : null,
          minimized: item.minimized === true,
        }
      }),
      focused: typeof focused === 'number' ? focused : null,
    }
  }

  /** Whether a session has a rollback target to restore. */
  hasLayout(sessionId) {
    return this.entry(sessionId).layout !== undefined
  }

  /** Index one window list by `${pid}:${windowId}` with the restore-relevant fields. */
  static indexWindows(windows) {
    const rows = new Map()
    for (const row of Array.isArray(windows) ? windows : []) {
      const item = row !== null && typeof row === 'object' ? row : {}
      const windowId = typeof item.window_id === 'number' ? item.window_id : typeof item.id === 'number' ? item.id : undefined
      const pid = typeof item.pid === 'number' ? item.pid : undefined
      if (windowId === undefined || pid === undefined) continue
      const bounds = item.bounds !== null && typeof item.bounds === 'object'
        ? item.bounds
        : { x: item.x, y: item.y, width: item.width, height: item.height }
      rows.set(`${pid}:${windowId}`, {
        pid,
        windowId,
        title: typeof item.title === 'string' ? item.title : undefined,
        bounds: typeof bounds.width === 'number' && typeof bounds.height === 'number'
          && typeof bounds.x === 'number' && typeof bounds.y === 'number'
          ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
          : undefined,
        zIndex: typeof item.z_index === 'number' ? item.z_index
          : typeof item.zIndex === 'number' ? item.zIndex : null,
        minimized: item.minimized === true,
      })
    }
    return rows
  }

  /** Apply the optional one-window scope of a lane restore to a saved window row. */
  static inScope(window, options) {
    const scope = options?.window
    if (scope === null || scope === undefined) return true
    const pid = typeof scope.pid === 'number' ? scope.pid : undefined
    const windowId = typeof scope.windowId === 'number' ? scope.windowId
      : typeof scope.window_id === 'number' ? scope.window_id : undefined
    if (pid === undefined || windowId === undefined) return true
    return window.pid === pid && window.windowId === windowId
  }

  /**
   * Plan a window-level rollback against the CURRENT window list.
   *
   * Only windows that still exist are touched (frame, stacking order, and
   * foreground); a window that disappeared is reported, never relaunched or
   * killed — closing or reopening somebody's app is not a safe generic
   * operation. A window the rollback point recorded as minimized is reported
   * as unrestorable: the CUA surface has no minimize/restore verb, so forcing a
   * frame on it would pop it up instead of restoring the saved state.
   * @param sessionId - session whose saved layout is the target.
   * @param currentWindows - windows reported by `list_windows` right now.
   * @param options - `{ window?: { pid, windowId } }` limits the restore to one
   *   window (the scope of a window lane); omitted restores the whole desktop.
   * @returns frames to apply, the stacking order to raise, the foreground
   *   window, what is missing, and what cannot be restored.
   */
  planLayoutRestore(sessionId, currentWindows, options = {}) {
    const layout = this.entry(sessionId).layout
    if (layout === undefined) {
      return { frames: [], raise: [], focus: null, missing: [], unrestorable: [], windowCount: 0, restoredCount: 0 }
    }
    const present = CuaArbiter.indexWindows(currentWindows)
    const frames = []
    const missing = []
    const unrestorable = []
    const targets = layout.windows.filter((window) => window.windowId !== undefined
      && window.pid !== undefined
      && CuaArbiter.inScope(window, options))
    for (const window of targets) {
      const key = `${window.pid}:${window.windowId}`
      if (!present.has(key)) {
        missing.push(window.title ?? key)
        continue
      }
      if (window.minimized === true) {
        unrestorable.push({ pid: window.pid, windowId: window.windowId, title: window.title, reason: 'minimized' })
        continue
      }
      frames.push({
        pid: window.pid,
        windowId: window.windowId,
        bounds: window.bounds,
        title: window.title,
        zIndex: window.zIndex,
      })
    }
    // Ascending stacking order: raising the lowest first leaves the highest
    // saved window frontmost. Unknown z-order windows are raised first because
    // only the known part of the order can be reproduced.
    const raise = [...frames].sort((left, right) => {
      if (left.zIndex === null && right.zIndex === null) return 0
      if (left.zIndex === null) return -1
      if (right.zIndex === null) return 1
      return left.zIndex - right.zIndex
    }).map((frame) => ({ pid: frame.pid, windowId: frame.windowId, title: frame.title }))
    const focus = layout.focused === null
      ? null
      : frames.find((frame) => frame.windowId === layout.focused) ?? null
    return {
      frames,
      raise,
      focus,
      missing,
      unrestorable,
      windowCount: targets.length,
      restoredCount: frames.length,
    }
  }

  /**
   * Compare a rollback target with the desktop as it is AFTER the restore ran.
   *
   * Pure counterpart of `planLayoutRestore`: the Host applies the frames and
   * stacking order, reads the window list once more, and passes it here so the
   * `[界面恢复]` note can state what really came back instead of claiming
   * success.
   * @param sessionId - session whose layout is the target.
   * @param currentWindows - window list read after the restore.
   * @param focused - the focused window id reported with that list, when known.
   * @param options - `{ window?, tolerancePx? }`.
   * @returns `{ checked, matched, differences, focusOk, zOrderOk, unrestorable }`;
   *   `focusOk` / `zOrderOk` are null when the answer cannot be known.
   */
  verifyLayoutRestore(sessionId, currentWindows, focused, options = {}) {
    const layout = this.entry(sessionId).layout
    if (layout === undefined) {
      return { checked: [], matched: [], differences: [], focusOk: null, zOrderOk: null, unrestorable: [] }
    }
    const tolerance = typeof options.tolerancePx === 'number' ? Math.max(0, options.tolerancePx) : 2
    const present = CuaArbiter.indexWindows(currentWindows)
    const targets = layout.windows.filter((window) => window.windowId !== undefined
      && window.pid !== undefined
      && CuaArbiter.inScope(window, options))
    const checked = []
    const matched = []
    const differences = []
    const unrestorable = []
    for (const window of targets) {
      const key = `${window.pid}:${window.windowId}`
      // A window the rollback point saw as minimized cannot be verified: CUA has
      // no minimize/restore verb, so the Host only reports it.
      if (window.minimized === true) {
        unrestorable.push({ pid: window.pid, windowId: window.windowId, title: window.title, reason: 'minimized' })
        continue
      }
      const now = present.get(key)
      if (now === undefined) {
        differences.push({ pid: window.pid, windowId: window.windowId, title: window.title, field: 'missing', expected: '存在', actual: '已不在' })
        continue
      }
      checked.push(key)
      let ok = true
      if (window.bounds !== undefined) {
        if (now.bounds === undefined) {
          differences.push({ pid: window.pid, windowId: window.windowId, title: window.title, field: 'bounds', expected: window.bounds, actual: null })
          ok = false
        } else if (Math.abs(window.bounds.x - now.bounds.x) > tolerance
          || Math.abs(window.bounds.y - now.bounds.y) > tolerance
          || Math.abs(window.bounds.width - now.bounds.width) > tolerance
          || Math.abs(window.bounds.height - now.bounds.height) > tolerance) {
          differences.push({
            pid: window.pid,
            windowId: window.windowId,
            title: window.title,
            field: 'bounds',
            expected: window.bounds,
            actual: now.bounds,
          })
          ok = false
        }
      }
      if (now.minimized === true) {
        differences.push({ pid: window.pid, windowId: window.windowId, title: window.title, field: 'minimized', expected: false, actual: true })
        ok = false
      }
      if (ok) matched.push(key)
    }
    const expectedFocus = layout.focused
    const focusOk = expectedFocus === null
      ? null
      : typeof focused === 'number' ? focused === expectedFocus : null
    // Stacking order can only be compared where both sides report z_index.
    const zPairs = []
    for (const window of targets) {
      if (window.minimized === true) continue
      const now = present.get(`${window.pid}:${window.windowId}`)
      if (now === undefined || window.zIndex === null || now.zIndex === null) continue
      zPairs.push({ key: `${window.pid}:${window.windowId}`, saved: window.zIndex, current: now.zIndex })
    }
    let zOrderOk = null
    if (zPairs.length >= 2) {
      const savedOrder = zPairs.slice().sort((left, right) => left.saved - right.saved).map((pair) => pair.key).join('|')
      const currentOrder = zPairs.slice().sort((left, right) => left.current - right.current).map((pair) => pair.key).join('|')
      zOrderOk = savedOrder === currentOrder
      if (!zOrderOk) {
        differences.push({ field: 'zOrder', expected: savedOrder, actual: currentOrder })
      }
    }
    return { checked, matched, differences, focusOk, zOrderOk, unrestorable }
  }

  /**
   * Release one call.
   *
   * Legacy callers (no lane context) keep the old whole-desktop behaviour. A
   * lane caller passes the same context it used for `begin`; a context-less
   * call after a lane grant releases the most recent lane acquisition, which
   * keeps older tests and integrations working.
   * @param sessionId - the releasing session.
   * @param context - optional lane context, as passed to `begin`.
   */
  finish(sessionId, context) {
    const laneKey = context === undefined || context === null
      ? undefined
      : this.resolveLaneContext(context).key
    if (laneKey === undefined && this.holder === sessionId) {
      this.finishLegacy(sessionId)
      this.scheduleLanes()
      return
    }
    if (laneKey !== undefined) {
      this.finishLane(sessionId, laneKey)
      return
    }
    const acquisition = this.popAcquisition(sessionId)
    if (acquisition !== undefined) {
      this.finishLane(sessionId, acquisition)
      return
    }
    if (this.holder === sessionId) {
      this.finishLegacy(sessionId)
      this.scheduleLanes()
    }
  }

  /** The legacy whole-desktop release path, unchanged for callers without lanes. */
  finishLegacy(sessionId) {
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

  // --------------------------------------------------------------- lanes

  /**
   * Turn a caller context into one lane identity.
   *
   * Accepted shapes: the object from `cuaLaneOf` (`{ lane, pid, windowId }`),
   * a raw `{ pid, window_id }`, or `{ lane: 'desktop' }`.
   * @param context - caller-provided lane context.
   * @returns `{ key, kind, pid, windowId }`.
   */
  resolveLaneContext(context) {
    const raw = context !== null && typeof context === 'object' ? context : {}
    if (typeof raw.lane === 'string' && raw.lane.startsWith('win:')) {
      const parts = raw.lane.slice(4).split(':')
      const pid = numberField(raw.pid) ?? Number(parts[0])
      const windowId = windowIdOf(raw) ?? Number(parts[1])
      const numericPid = numberField(pid)
      const numericWindow = numberField(windowId)
      if (numericPid !== undefined && numericWindow !== undefined) {
        return { key: windowLaneKey(numericPid, numericWindow), kind: 'window', pid: numericPid, windowId: numericWindow }
      }
      return { key: 'desktop', kind: 'desktop' }
    }
    if (raw.lane === 'desktop') return { key: 'desktop', kind: 'desktop' }
    const pid = numberField(raw.pid)
    const windowId = windowIdOf(raw)
    if (pid !== undefined && windowId !== undefined) {
      return { key: windowLaneKey(pid, windowId), kind: 'window', pid, windowId }
    }
    return { key: 'desktop', kind: 'desktop' }
  }

  /** The mutable record of one lane, created on first use. */
  laneEntry(key, meta = {}) {
    let lane = this.lanes.get(key)
    if (lane === undefined) {
      lane = {
        key,
        kind: key === 'desktop' ? 'desktop' : 'window',
        pid: meta.pid,
        windowId: meta.windowId,
        seq: ++this.laneSeq,
        /** sessionId -> in-flight call count. */
        active: new Map(),
        /** Rows waiting for this lane, FIFO; calls from one session share a row. */
        queue: [],
        lastSession: null,
        lastActiveAt: 0,
      }
      this.lanes.set(key, lane)
    } else {
      if (lane.pid === undefined && meta.pid !== undefined) lane.pid = meta.pid
      if (lane.windowId === undefined && meta.windowId !== undefined) lane.windowId = meta.windowId
    }
    return lane
  }

  /** Remember which lane one call acquired, for a context-less finish. */
  recordAcquisition(sessionId, laneKey) {
    let list = this.acquisitions.get(sessionId)
    if (list === undefined) {
      list = []
      this.acquisitions.set(sessionId, list)
    }
    list.push(laneKey)
  }

  /** Forget the most recent acquisition of one session (or one exact lane). */
  consumeAcquisition(sessionId, laneKey) {
    const list = this.acquisitions.get(sessionId)
    if (list === undefined) return
    const index = laneKey === undefined ? list.length - 1 : list.lastIndexOf(laneKey)
    if (index >= 0) list.splice(index, 1)
    if (list.length === 0) this.acquisitions.delete(sessionId)
  }

  /** Remove the most recent acquisition and return its lane key. */
  popAcquisition(sessionId) {
    const list = this.acquisitions.get(sessionId)
    if (list === undefined || list.length === 0) return undefined
    const key = list.pop()
    if (list.length === 0) this.acquisitions.delete(sessionId)
    return key
  }

  /** In-flight calls across every lane. */
  laneActiveTotal() {
    let total = 0
    for (const lane of this.lanes.values()) total += lane.active.size
    return total
  }

  /** In-flight calls in window lanes only (the desktop lane excludes those). */
  windowActiveTotal() {
    let total = 0
    for (const lane of this.lanes.values()) {
      if (lane.kind === 'window') total += lane.active.size
    }
    return total
  }

  /** Whether any lane holds or waits for work. */
  lanesBusy() {
    for (const lane of this.lanes.values()) {
      if (lane.active.size > 0 || lane.queue.length > 0) return true
    }
    return false
  }

  /** Whether every lane is completely idle (legacy grants require this). */
  lanesIdle() {
    return !this.lanesBusy()
  }

  /** Whether the legacy whole-desktop plane currently holds or waits for work. */
  legacyBusy() {
    return this.holder !== null || this.queue.length > 0
  }

  /**
   * Whether one call could start in this lane right now.
   *
   * Window lanes are parallel with each other but never with the desktop lane.
   * A queued desktop call blocks NEW window grants so a window lane cannot
   * keep the desktop lane waiting forever; a legacy whole-desktop holder or
   * queue blocks every lane (normally only screen_batch-era callers use it).
   */
  canGrantLane(lane) {
    if (this.legacyBusy()) return false
    const desktop = this.lanes.get('desktop')
    if (lane.kind === 'window') {
      if (desktop !== undefined && (desktop.active.size > 0 || desktop.queue.length > 0)) return false
      return lane.active.size === 0
    }
    if (lane.active.size > 0) return false
    for (const other of this.lanes.values()) {
      if (other !== lane && other.kind === 'window' && other.active.size > 0) return false
    }
    return true
  }

  /** Start one call in a lane. */
  grantLane(lane, sessionId) {
    lane.active.set(sessionId, (lane.active.get(sessionId) ?? 0) + 1)
    lane.lastSession = sessionId
    lane.lastActiveAt = this.now()
    this.laneSlices += 1
    this.recordAcquisition(sessionId, lane.key)
  }

  /** Start every call waiting in one lane row, resolving them together. */
  grantLaneRow(lane, row) {
    const index = lane.queue.indexOf(row)
    if (index >= 0) lane.queue.splice(index, 1)
    const waiters = row.waiters.splice(0, row.waiters.length)
    const now = this.now()
    const waitedMs = Math.max(0, now - row.enqueuedAt)
    const previousSession = lane.lastSession
    // Every row was queued because the lane was not grantable, so the call did
    // wait; a different previous session is additional evidence of a handoff.
    const switched = row.queued === true
      || (previousSession !== null && previousSession !== row.sessionId)
    lane.lastActiveAt = now
    lane.lastSession = row.sessionId
    if (switched) {
      this.lastLaneHandoff = {
        lane: lane.key,
        from: row.lastSession ?? previousSession,
        to: row.sessionId,
        at: now,
      }
    }
    for (const waiter of waiters) {
      if (waiter.timer !== undefined) this.clearTimer(waiter.timer)
      if (waiter.signal !== undefined) waiter.signal.removeEventListener?.('abort', waiter.onAbort)
      lane.active.set(row.sessionId, (lane.active.get(row.sessionId) ?? 0) + 1)
      this.laneSlices += 1
      this.recordAcquisition(row.sessionId, lane.key)
      waiter.resolve({ waitedMs, switched, lane: lane.key, kind: lane.kind })
    }
  }

  /** Drop one lane waiter and its row when empty. */
  removeLaneWaiter(lane, row, waiter) {
    if (row === undefined) return
    if (waiter.timer !== undefined) this.clearTimer(waiter.timer)
    if (waiter.signal !== undefined) waiter.signal.removeEventListener?.('abort', waiter.onAbort)
    const index = row.waiters.indexOf(waiter)
    if (index >= 0) row.waiters.splice(index, 1)
    if (row.waiters.length === 0) {
      const queueIndex = lane.queue.indexOf(row)
      if (queueIndex >= 0) lane.queue.splice(queueIndex, 1)
    }
  }

  /** Ask for one window (or the desktop) lane. */
  async beginLane(sessionId, toolName, signal, context) {
    const resolved = this.resolveLaneContext(context)
    const lane = this.laneEntry(resolved.key, resolved)
    const startedAt = this.now()
    if ((lane.active.get(sessionId) ?? 0) > 0) {
      // Same-session reentrancy: an agent's parallel calls on one lane do not
      // deadlock behind each other. Strict serialization is between sessions.
      this.grantLane(lane, sessionId)
      return { waitedMs: 0, switched: false, lane: lane.key, kind: lane.kind }
    }
    if (this.canGrantLane(lane) && lane.queue.length === 0) {
      this.grantLane(lane, sessionId)
      return { waitedMs: 0, switched: false, lane: lane.key, kind: lane.kind }
    }
    let row = lane.queue.find((candidate) => candidate.sessionId === sessionId)
    if (row === undefined) {
      row = { sessionId, toolName, waiters: [], enqueuedAt: this.now(), seq: ++this.laneSeq, lastSession: lane.lastSession, queued: true }
      lane.queue.push(row)
    }
    this.laneWaits += 1
    const waitStarted = this.now()
    const granted = await new Promise((resolve, reject) => {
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
        this.removeLaneWaiter(lane, row, waiter)
        this.laneRefusals += 1
        waiter.reject(new CuaBusyError(
          `界面操作排队：车道 ${lane.key === 'desktop' ? 'desktop（整屏操作）' : lane.key} 正被另一个代理使用，`
            + `本次操作排队 ${Math.round(this.waitTimeoutMs / 60_000)} 分钟仍未轮到，已放弃。`
            + '请稍后重试；只读工具（get_window_state 等）不受排队影响。',
          { waitingMs: this.now() - waitStarted, holder: lane.lastSession, lane: lane.key, tool: toolName },
        ))
      }, this.waitTimeoutMs)
      waiter.timer = timer
      waiter.onAbort = () => {
        this.clearTimer(timer)
        this.removeLaneWaiter(lane, row, waiter)
        const error = new Error('界面操作排队被取消')
        error.name = 'AbortError'
        waiter.reject(error)
      }
      if (signal !== undefined) {
        if (signal.aborted === true) {
          this.clearTimer(timer)
          this.removeLaneWaiter(lane, row, waiter)
          waiter.reject(Object.assign(new Error('界面操作排队被取消'), { name: 'AbortError' }))
          return
        }
        waiter.signal = signal
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      row.waiters.push(waiter)
      row.toolName = toolName
    })
    // A waiter can be granted while its lane was drained by another finish.
    return {
      waitedMs: this.now() - startedAt,
      switched: granted?.switched ?? false,
      lane: lane.key,
      kind: lane.kind,
    }
  }

  /** Release one in-flight call from one lane. */
  finishLane(sessionId, laneKey) {
    const lane = this.lanes.get(laneKey)
    if (lane === undefined) return
    const count = lane.active.get(sessionId) ?? 0
    if (count <= 0) return
    if (count > 1) lane.active.set(sessionId, count - 1)
    else lane.active.delete(sessionId)
    lane.lastActiveAt = this.now()
    this.consumeAcquisition(sessionId, laneKey)
    let stillActive = false
    for (const other of this.lanes.values()) {
      if ((other.active.get(sessionId) ?? 0) > 0) {
        stillActive = true
        break
      }
    }
    if (!stillActive) this.entry(sessionId).lastActiveAt = this.now()
    this.scheduleLanes()
  }

  /**
   * Grant whatever the lane rules allow next.
   *
   * Order: a queued desktop call wins once every lane is quiet (and blocks new
   * window grants while queued); otherwise window lanes are granted in arrival
   * order, one row per lane, so different windows progress in parallel.
   */
  scheduleLanes() {
    if (this.legacyBusy()) return
    const desktop = this.lanes.get('desktop')
    if (desktop !== undefined && desktop.queue.length > 0) {
      if (desktop.active.size === 0 && this.windowActiveTotal() === 0) {
        this.grantLaneRow(desktop, desktop.queue[0])
      }
      return
    }
    const candidates = []
    for (const lane of this.lanes.values()) {
      if (lane.kind !== 'window') continue
      if (lane.queue.length === 0 || lane.active.size > 0) continue
      candidates.push(lane)
    }
    candidates.sort((left, right) => {
      const leftRow = left.queue[0]
      const rightRow = right.queue[0]
      if (leftRow.enqueuedAt !== rightRow.enqueuedAt) return leftRow.enqueuedAt - rightRow.enqueuedAt
      return leftRow.seq - rightRow.seq
    })
    for (const lane of candidates) {
      if (lane.queue.length === 0) continue
      this.grantLaneRow(lane, lane.queue[0])
    }
    this.pumpLegacy()
  }

  /** Start a queued legacy waiter once every lane has drained. */
  pumpLegacy() {
    if (this.holder !== null || this.queue.length === 0) return
    if (this.laneActiveTotal() > 0) return
    if (!this.lanesIdle()) return
    this.releaseToNext()
  }

  /** Status rows for the lane plane. */
  laneStatusList() {
    const at = this.now()
    const rows = []
    for (const lane of this.lanes.values()) {
      rows.push({
        lane: lane.key,
        kind: lane.kind,
        pid: lane.pid,
        windowId: lane.windowId,
        active: [...lane.active.entries()].map(([sessionId, calls]) => ({ sessionId, calls })),
        queue: lane.queue.map((row) => ({
          sessionId: row.sessionId,
          tool: row.toolName,
          waitingMs: Math.max(0, at - row.enqueuedAt),
          calls: row.waiters.length,
        })),
        lastSession: lane.lastSession,
        idleMs: lane.active.size === 0 ? Math.max(0, at - lane.lastActiveAt) : 0,
      })
    }
    rows.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'desktop' ? -1 : 1
      const leftBusy = left.active.length > 0 || left.queue.length > 0 ? 1 : 0
      const rightBusy = right.active.length > 0 || right.queue.length > 0 ? 1 : 0
      if (leftBusy !== rightBusy) return rightBusy - leftBusy
      return right.idleMs - left.idleMs
    })
    return rows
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
    this.scheduleLanes()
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
    // A lane holds part of the desktop: keep the legacy queue parked until the
    // lanes drain, then `scheduleLanes()` pumps it again.
    if (!this.lanesIdle()) return
    const next = this.queue.shift()
    if (next === undefined) {
      this.holder = null
      this.holderSince = 0
      this.scheduleLanes()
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
      // The lane plane, always present so older readers keep their fields and
      // newer ones can show who occupies which window.
      laneMode: true,
      lanes: this.laneStatusList(),
      laneCounters: { slices: this.laneSlices, waits: this.laneWaits, refusals: this.laneRefusals },
      lastLaneHandoff: this.lastLaneHandoff,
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
    for (const lane of this.lanes.values()) {
      for (const row of lane.queue.splice(0, lane.queue.length)) {
        for (const waiter of row.waiters.splice(0, row.waiters.length)) {
          if (waiter.timer !== undefined) this.clearTimer(waiter.timer)
          waiter.reject(Object.assign(new Error('界面操作排队已停止'), { name: 'AbortError' }))
        }
      }
      lane.active.clear()
    }
    this.holder = null
    this.holderActive = 0
    this.acquisitions.clear()
  }
}
