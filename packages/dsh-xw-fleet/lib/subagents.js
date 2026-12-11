/**
 * dsh-fleet-ui — pure subagent-management logic.
 *
 * The 子代理 page lists every subagent of the current conversation tree, newest
 * activity first, and decides which rows may be stopped or deleted. Everything
 * here is deterministic and free of IO so `node test/subagents.test.mjs`
 * exercises the ordering and the enable rules without booting a Harness.
 *
 * Kernel facts this file encodes (verified against the running bundle):
 *   - the parent-owned `subagentCatalog` is APPEND-ONLY: releasing an Activation
 *     removes nothing from it, so a row never disappears on its own;
 *   - therefore deleting a subagent's log leaves its catalog row behind, which
 *     the kernel then reports as `diagnostic: unavailable` — the page must say so;
 *   - there is NO per-child detach/delete API: `interrupt` stops a turn and
 *     `drainDescendants` tears down the WHOLE tree and blocks new admission.
 *     The only real delete is removing the session log from disk.
 *
 * @module dsh-fleet-ui/lib/subagents
 */

/** Modes a catalog row may carry; `unknown` keeps a row visible without promising continuation. */
export const SUBAGENT_MODES = ['continuable', 'one-shot', 'external', 'unknown']

/** Rows that are only reachable through persisted headers (the catalog no longer names them). */
export const STATUS_ORDER = { running: 0, idle: 1, detached: 2, offline: 3 }

/** Longest preview kept per row. */
export const PREVIEW_LIMIT = 140

/**
 * Normalize one catalog/persisted mode value.
 * @param {unknown} value - candidate mode.
 * @returns {'continuable'|'one-shot'|'external'|'unknown'} a displayable mode.
 */
export function normalizeMode(value) {
  return SUBAGENT_MODES.includes(value) ? value : 'unknown'
}

/**
 * Flatten one live or persisted header into the identity fields this page shows.
 * @param {object} header - Session header (`id` plus optional lineage fields).
 * @returns {object} `{ id, parentId, mode, label?, cwd?, createdAt }`.
 */
export function headerFacts(header) {
  const id = typeof header?.id === 'string' ? header.id : ''
  const parentId = typeof header?.parentSession === 'string' ? header.parentSession : ''
  return {
    id,
    parentId,
    ...(parentId === '' ? {} : { parentId }),
    createdAt: Number.isFinite(header?.createdAt) ? header.createdAt : 0,
    ...(typeof header?.origin === 'string' ? { origin: header.origin } : {}),
  }
}

/**
 * Fold one Session's events into the two facts the list needs beyond the header:
 * when it last did anything, and what its last visible message said.
 *
 * `lastAt` is the newest `SessionEvent.time`, which is the most reliable
 * "recently used" value the build exposes: `sessionPersistence.list()` carries
 * only `createdAt` + an opaque revision, and the UI's `updatedAt` folds
 * `lastPromptAt`, which only advances on USER-authored messages — an idle
 * subagent woken by `send_message` never moves it.
 * @param {object[]} events - the Session's events, ascending.
 * @returns {{ lastAt: number, preview: string, title?: string }} zero/empty when unknown.
 */
export function foldActivity(events) {
  let lastAt = 0
  let preview = ''
  let title
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    const time = Number.isFinite(event.time) ? event.time : 0
    if (time > lastAt) lastAt = time
    if (event.type === 'session/title') {
      const value = typeof event.data?.title === 'string' ? event.data.title.trim() : ''
      if (value !== '') title = value
      continue
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    const content = event.data?.message?.content ?? event.data?.content
    const text = contentText(content)
    if (text !== '') preview = text
  }
  return { lastAt, preview: truncate(preview, PREVIEW_LIMIT).text, ...(title === undefined ? {} : { title }) }
}

/**
 * Flatten one message's content blocks into plain text.
 * @param {unknown} content - a content-block array (or a bare string).
 * @returns {string} the flattened text, empty when there is none.
 */
export function contentText(content) {
  if (typeof content === 'string') return content.replace(/\s+/g, ' ').trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text.trim())
    else if (block.type === 'image') parts.push('[图片]')
    else if (block.type === 'file') parts.push(`[文件 ${String(block.attachment?.name ?? '')}]`)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/** Collapse whitespace and cut to `limit`, appending an ellipsis only when cut. */
export function truncate(value, limit) {
  if (typeof value !== 'string') return { text: '', truncated: false }
  const flat = value.replace(/\s+/g, ' ').trim()
  if (!Number.isFinite(limit) || limit <= 0 || flat.length <= limit) return { text: flat, truncated: false }
  return { text: `${flat.slice(0, limit)}…`, truncated: true }
}

/**
 * Whether one row may be deleted right now.
 *
 * The one hard rule is the kernel's: a LIVE Session is refused, because its
 * Agent and clients still hold it and removing the log underneath them corrupts
 * or resurrects the conversation. Everything else is a warning, not a refusal.
 * @param {object} row - a row produced by {@link buildSubagentList}.
 * @returns {{ allowed: boolean, reason?: string, warning?: string }} the verdict.
 */
export function deleteVerdict(row) {
  if (row?.live === true) {
    return {
      allowed: false,
      reason: 'live',
      warning: '先停止；内核没有单个 detach/delete API',
    }
  }
  if (typeof row?.diagnostic === 'string') {
    // The catalog still names this child but no log backs it: there is nothing
    // left to delete, and the row will stay here whatever we do.
    return {
      allowed: false,
      reason: 'no-log',
      warning: '日志已经不在了（目录是只追加日志，这条 diagnostic 残行无法移除）',
    }
  }
  if (row?.inTree === true) {
    return {
      allowed: true,
      warning: '删除磁盘后，父会话目录里会留下一条 diagnostic: unavailable 的残行（目录是只追加日志，无法回退）',
    }
  }
  return { allowed: true }
}

/**
 * Build the page payload: every subagent of one tree, newest activity first.
 *
 * `facts` is assembled by the Host half (IO) so this function stays pure:
 *   - `rootId`         the tree root (`''` when the caller named nothing);
 *   - `treeRows`       `subagents.listDescendants(rootId)` rows, normalized;
 *   - `headers`        `{ [id]: SessionHeader }` for persisted + live Sessions;
 *   - `live`           `{ [id]: true }` for Sessions held by this process;
 *   - `running`        `{ [id]: true }` for Agents inside a turn;
 *   - `activity`       `{ [id]: { lastAt, preview } }` from {@link foldActivity};
 *   - `catalogLabels`  `{ [id]: { label?, name? } }` from the parent catalogs;
 *   - `titles`         `{ [id]: string }` from `sessionTitle`.
 * @param {object} facts - the Host-assembled facts.
 * @returns {{ rootId: string, rows: object[], counts: object }} the payload body.
 */
export function buildSubagentList(facts) {
  const f = facts ?? {}
  const headers = f.headers ?? {}
  const live = f.live ?? {}
  const running = f.running ?? {}
  const activity = f.activity ?? {}
  const catalogLabels = f.catalogLabels ?? {}
  const titles = f.titles ?? {}
  const treeRows = Array.isArray(f.treeRows) ? f.treeRows : []

  /** Depth of a catalog row: the service reports it, but a missing one is computed. */
  const depthOf = (row) => (Number.isFinite(row?.depth) ? row.depth : 1)

  /** @type {Map<string, object>} */
  const rows = new Map()
  const put = (id, seed) => {
    if (typeof id !== 'string' || id === '') return undefined
    const current = rows.get(id)
    if (current !== undefined) return current
    const header = headers[id] ?? { id }
    const entry = catalogLabels[id] ?? {}
    const idLive = live[id] === true
    const inTree = seed.inTree === true
    const status = running[id] === true
      ? 'running'
      : idLive ? 'idle' : inTree ? 'detached' : 'offline'
    const folded = activity[id] ?? { lastAt: 0, preview: '' }
    const title = typeof titles[id] === 'string' && titles[id] !== '' ? titles[id] : undefined
    const label = typeof seed.label === 'string' && seed.label !== ''
      ? seed.label
      : typeof entry.label === 'string' && entry.label !== ''
        ? entry.label
        : typeof entry.name === 'string' && entry.name !== ''
          ? entry.name
          : undefined
    const row = {
      id,
      label: label ?? title ?? shortId(id),
      labelSource: label !== undefined ? 'catalog' : title !== undefined ? 'title' : 'id',
      ...(typeof header.parentSession === 'string' && header.parentSession !== ''
        ? { parentId: header.parentSession }
        : seed.parentId !== undefined ? { parentId: seed.parentId } : {}),
      mode: normalizeMode(seed.mode),
      status,
      statusRank: STATUS_ORDER[status] ?? 9,
      depth: depthOf(seed),
      inTree,
      live: idLive,
      lastActiveAt: folded.lastAt > 0 ? folded.lastAt : (Number.isFinite(header.createdAt) ? header.createdAt : 0),
      preview: folded.preview,
      ...(title === undefined ? {} : { title }),
      ...(typeof seed.diagnostic === 'string' ? { diagnostic: seed.diagnostic } : {}),
    }
    rows.set(id, row)
    return row
  }

  for (const treeRow of treeRows) {
    if (treeRow === null || typeof treeRow !== 'object') continue
    const id = typeof treeRow.sessionId === 'string'
      ? treeRow.sessionId
      : typeof treeRow.id === 'string' ? treeRow.id : ''
    if (id === '') continue
    if (treeRow.kind === 'diagnostic') {
      // A catalog row whose Session log is gone: keep it visible and name the reason.
      put(id, {
        inTree: true,
        parentId: typeof treeRow.parentId === 'string' ? treeRow.parentId : undefined,
        depth: treeRow.depth,
        diagnostic: typeof treeRow.reason === 'string' ? treeRow.reason : 'unavailable',
        mode: 'unknown',
      })
      continue
    }
    put(id, {
      inTree: true,
      parentId: typeof treeRow.parentId === 'string' ? treeRow.parentId : undefined,
      depth: treeRow.depth,
      mode: treeRow.mode,
      label: typeof treeRow.label === 'string' && treeRow.label !== ''
        ? treeRow.label
        : typeof treeRow.name === 'string' && treeRow.name !== '' ? treeRow.name : undefined,
    })
  }

  // Persisted subagent Sessions the current catalog no longer names (older trees,
  // deleted rows, or a root the caller did not supply). They stay visible as
  // `offline` so a cleanup can reach them.
  const rootId = typeof f.rootId === 'string' ? f.rootId : ''
  const insideTree = (id) => {
    if (rows.get(id)?.inTree === true) return true
    const seen = new Set([id])
    let cursor = typeof headers[id]?.parentSession === 'string' ? headers[id].parentSession : ''
    for (let depth = 0; depth < 64 && cursor !== '' && !seen.has(cursor); depth += 1) {
      if (cursor === rootId) return true
      if (rows.has(cursor)) return true
      seen.add(cursor)
      cursor = typeof headers[cursor]?.parentSession === 'string' ? headers[cursor].parentSession : ''
    }
    return false
  }
  for (const [id, header] of Object.entries(headers)) {
    if (rows.has(id)) continue
    if (header?.origin !== 'subagent') continue
    if (rootId !== '' && !insideTree(id)) continue
    put(id, { inTree: false })
  }

  const list = [...rows.values()].map((row) => {
    const verdict = deleteVerdict(row)
    return {
      ...row,
      deletable: verdict.allowed,
      ...(verdict.reason === undefined ? {} : { deleteBlockedReason: verdict.reason }),
      ...(verdict.warning === undefined ? {} : { deleteWarning: verdict.warning }),
    }
  })
  // Newest activity first; the id breaks ties so the order is stable across polls.
  list.sort((left, right) => right.lastActiveAt - left.lastActiveAt || String(left.id).localeCompare(String(right.id)))

  const counts = {
    total: list.length,
    running: list.filter((row) => row.status === 'running').length,
    live: list.filter((row) => row.live).length,
    inTree: list.filter((row) => row.inTree).length,
    deletable: list.filter((row) => row.deletable).length,
    cleanup: list.filter((row) => row.deletable && row.live !== true).length,
  }
  return { rootId, rows: list, counts }
}

/** A short id for a row that has no name at all. */
export function shortId(id) {
  if (typeof id !== 'string') return ''
  const tail = id.startsWith('session-org-') ? id.slice('session-org-'.length) : id
  return tail.length <= 26 ? tail : `${tail.slice(0, 12)}…${tail.slice(-8)}`
}
