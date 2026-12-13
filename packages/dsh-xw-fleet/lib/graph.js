/**
 * dsh-fleet-ui — pure graph logic.
 *
 * Everything in this module is deterministic and free of Cordis, timers, and
 * filesystem access, so the whole data model of the 编队 view can be exercised
 * by `node test/graph.test.mjs` without booting a Harness.
 *
 * Three inputs describe the fleet:
 *
 *   1. the room registry (`agent-org-rooms.json`, written by dsh-agent-org) —
 *      the ONLY place that links a room leader to its first-level members,
 *      because those members are independent root Sessions with no
 *      `parentSession`;
 *   2. Session headers — `parentSession` is the only link from a subagent to
 *      its dispatcher;
 *   3. per-session event summaries — tool calls and their results are the only
 *      record of who talked to whom.
 *
 * @module dsh-fleet-ui/lib/graph
 */

/** File name of the room registry inside the DSH home directory. */
export const ROOM_FILE = 'agent-org-rooms.json'

/** Default number of surviving records per edge. */
export const ITEM_LIMIT = 50

/** `full: true` limit. */
export const FULL_ITEM_LIMIT = 500

/** Default character budget of one record's text. */
export const TEXT_LIMIT = 160

/** `full: true` character budget. */
export const FULL_TEXT_LIMIT = 2000

/** Events scanned per Session, newest first. */
export const EVENT_SCAN_LIMIT = 2000

/** Response ceiling; larger payloads are shrunk and marked. */
export const PAYLOAD_BYTES = 512 * 1024

/** Message kinds that are not a "message" for the per-node counters. */
const NON_MESSAGE_KINDS = new Set(['team'])

/** Session ids are opaque strings; this is only a sanity bound. */
const ID_PATTERN = /^[\w.:-]{1,300}$/

// ------------------------------------------------------------------ strings

/**
 * Collapse whitespace and cut to `limit` characters.
 *
 * The record text lands in a one-line tooltip and in a detail row, so line
 * breaks are flattened here once instead of at every render site.
 * @param {unknown} value - arbitrary candidate text.
 * @param {number} limit - maximum characters, `0` or less means "no cut".
 * @returns {{ text: string, truncated: boolean }} the flattened text and whether
 * a suffix was dropped.
 */
export function truncateText(value, limit) {
  if (typeof value !== 'string') return { text: '', truncated: false }
  const flat = value.replace(/\s+/g, ' ').trim()
  if (!Number.isFinite(limit) || limit <= 0 || flat.length <= limit) return { text: flat, truncated: false }
  return { text: flat.slice(0, limit), truncated: true }
}

/** `12.3k`-style token counts. */
export function formatTokens(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** `HH:mm:ss` in the viewer's local time; empty string for an unusable value. */
export function formatClock(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** `刚刚` / `3 分钟前` / `2 天前`; empty string when unknown. */
export function formatAgo(ms, now) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  const reference = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const delta = Math.max(0, reference - ms)
  if (delta < 45_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  return `${Math.floor(delta / 86_400_000)} 天前`
}

/** A short, stable display label for an id nobody titled. */
export function shortId(id) {
  if (typeof id !== 'string') return ''
  const tail = id.startsWith('session-org-') ? id.slice('session-org-'.length) : id
  return tail.length <= 26 ? tail : `${tail.slice(0, 12)}…${tail.slice(-8)}`
}

// -------------------------------------------------------------------- rooms

/**
 * Normalize the room registry document.
 *
 * Unknown fields are dropped rather than forwarded: this document is written by
 * another plugin and its members appear in the UI verbatim.
 * @param {unknown} doc - the parsed `agent-org-rooms.json`.
 * @returns {{ rooms: object[], rejected: string[] }} rooms in file order and the
 * room ids that were dropped as malformed.
 */
export function normalizeRooms(doc) {
  const rooms = []
  const rejected = []
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { rooms, rejected }
  for (const [roomId, record] of Object.entries(doc)) {
    if (!ID_PATTERN.test(roomId) || record === null || typeof record !== 'object' || Array.isArray(record)) {
      rejected.push(roomId)
      continue
    }
    const members = []
    for (const member of Array.isArray(record.members) ? record.members : []) {
      if (member === null || typeof member !== 'object') continue
      const sessionId = typeof member.sessionId === 'string' && ID_PATTERN.test(member.sessionId) ? member.sessionId : ''
      if (sessionId === '') continue
      members.push({
        id: typeof member.id === 'string' && member.id !== '' ? member.id : shortId(sessionId),
        sessionId,
        ...typeof member.name === 'string' && member.name !== '' ? { name: member.name } : {},
        route: typeof member.route === 'string' && member.route !== '' ? member.route : undefined,
        ...member.forked === true ? { forked: true } : {},
        ...member.retired === true ? { retired: true } : {},
      })
    }
    rooms.push({
      roomId,
      root: typeof record.root === 'string' ? record.root : undefined,
      leader: typeof record.leader === 'string' && ID_PATTERN.test(record.leader) ? record.leader : undefined,
      host: typeof record.host === 'string' && record.host !== '' ? record.host : undefined,
      rounds: Number.isInteger(record.rounds) && record.rounds > 0 ? record.rounds : undefined,
      members,
    })
  }
  return { rooms, rejected }
}

/** Index children by `parentSession`, ignoring self-links and cycles later. */
export function childIndex(headers) {
  /** @type {Map<string, string[]>} */
  const children = new Map()
  for (const [id, header] of Object.entries(headers ?? {})) {
    const parent = header && typeof header.parentSession === 'string' ? header.parentSession : undefined
    if (parent === undefined || parent === id) continue
    const list = children.get(parent)
    if (list === undefined) children.set(parent, [id])
    else list.push(id)
  }
  return children
}

/**
 * Resolve the family root for an arbitrary Session.
 *
 * The three cases in the product spec, in priority order: the Session IS a room
 * leader; the Session IS a first-level member; the Session is a descendant of
 * either. Anything else is a solo Session whose family is itself.
 * @param {string} focusId - the Session the viewer is looking at.
 * @param {object[]} rooms - normalized rooms.
 * @param {Record<string, { parentSession?: string }>} headers - Session headers.
 * @returns {{ rootId: string, solo: boolean, reason: string }} the root and why.
 */
export function resolveRoot(focusId, rooms, headers) {
  if (typeof focusId !== 'string' || focusId === '') return { rootId: '', solo: true, reason: 'no-focus' }
  const leaderRoom = rooms.find((room) => room.leader === focusId)
  if (leaderRoom !== undefined) return { rootId: focusId, solo: false, reason: 'leader' }
  const memberRoom = rooms.find((room) => room.members.some((member) => member.sessionId === focusId))
  if (memberRoom !== undefined) {
    if (memberRoom.leader === undefined) return { rootId: focusId, solo: true, reason: 'leaderless-room' }
    return { rootId: memberRoom.leader, solo: false, reason: 'member' }
  }
  // Ancestor walk: a subagent carries `parentSession` back to its dispatcher, and
  // from a member the next step up is the registry, not the log.
  const seen = new Set([focusId])
  let cursor = focusId
  for (let depth = 0; depth < 64; depth += 1) {
    const parent = headers?.[cursor]?.parentSession
    if (typeof parent !== 'string' || parent === '' || seen.has(parent)) break
    seen.add(parent)
    const room = rooms.find((candidate) => candidate.leader === parent)
    if (room !== undefined) return { rootId: parent, solo: false, reason: 'ancestor-leader' }
    const owner = rooms.find((candidate) => candidate.members.some((member) => member.sessionId === parent))
    if (owner !== undefined) {
      if (owner.leader !== undefined) return { rootId: owner.leader, solo: false, reason: 'ancestor-member' }
      return { rootId: parent, solo: true, reason: 'leaderless-room' }
    }
    cursor = parent
  }
  return { rootId: focusId, solo: true, reason: 'unfiled' }
}

/**
 * The whole family under one root.
 *
 * Family = root + every room the root leads + each room's members + every
 * descendant of all of those (recursive through `parentSession`).
 * @param {string} rootId - resolved root.
 * @param {object[]} rooms - normalized rooms.
 * @param {Record<string, { parentSession?: string }>} headers - Session headers.
 * @param {string[]} [descendantSeed] - ids already discovered by `subagents.listDescendants`.
 * @returns {{ rootId: string, memberOf: Map<string, { roomId: string, member: object, room: object }>,
 *   roomList: object[], ids: string[], parents: Record<string, string | null> }} the family.
 */
export function collectFamily(rootId, rooms, headers, descendantSeed = []) {
  /** @type {Map<string, { roomId: string, member: object, room: object }>} */
  const memberOf = new Map()
  const roomList = rooms.filter((room) => room.leader === rootId)
  /** Members kept as a demoted ex-leader: their old subagent children are history. */
  const retired = new Set()
  for (const room of roomList) {
    for (const member of room.members) {
      memberOf.set(member.sessionId, { roomId: room.roomId, member, room })
      if (member.retired === true) retired.add(member.sessionId)
    }
  }
  const children = childIndex(headers)
  /** @type {Record<string, string | null>} */
  const parents = {}
  for (const [id, header] of Object.entries(headers ?? {})) {
    parents[id] = typeof header?.parentSession === 'string' ? header.parentSession : null
  }
  const ids = [rootId]
  const seen = new Set([rootId])
  // The root is already placed; its OWN children are the first thing to expand.
  // Seeding the queue with the root id instead would leave the leader's own
  // subagents out of the family entirely.
  const queue = [
    ...(children.get(rootId) ?? []),
    ...memberOf.keys(),
    ...descendantSeed.filter((id) => typeof id === 'string'),
  ]
  while (queue.length > 0) {
    const id = queue.shift()
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    // A demoted ex-leader keeps its old subagent children in the log, but they were
    // replaced by the promoted leader's peer sessions; showing both is a duplicate.
    if (retired.has(id)) continue
    for (const child of children.get(id) ?? []) queue.push(child)
  }
  return { rootId, memberOf, roomList, ids, parents }
}

// --------------------------------------------------------------------- nodes

/**
 * Render order of a node list: leader, then each room (busiest first), then the
 * room's members alphabetically, then their descendants by creation time.
 *
 * Ordering lives here rather than in the client so the bar chart (which follows
 * the tree order) and the tree agree without a second sort.
 * @param {object[]} nodes - nodes carrying `id`, `role`, `roomId`, `parentId`.
 * @param {object[]} rooms - room summaries carrying `roomId`, `messageCount`, `running`.
 * @returns {object[]} a new array in render order.
 */
export function orderNodes(nodes, rooms) {
  const root = nodes.find((node) => node.role === 'leader')
  const byParent = new Map()
  for (const node of nodes) {
    if (node.role === 'leader') continue
    const key = node.parentId ?? ''
    const list = byParent.get(key)
    if (list === undefined) byParent.set(key, [node])
    else list.push(node)
  }
  const summaryOf = new Map(rooms.map((room) => [room.roomId, room]))
  const roomOrder = (roomId) => {
    const summary = summaryOf.get(roomId)
    const busy = (summary?.messageCount ?? 0) > 0 || (summary?.running ?? 0) > 0
    return [busy ? 0 : 1, -(summary?.messageCount ?? 0), String(summary?.label ?? roomId)]
  }
  const names = new Map(nodes.map((node) => [node.id, String(node.name ?? node.id)]))
  const byName = (a, b) => names.get(a.id).localeCompare(names.get(b.id), 'zh-Hans-CN')
  const ordered = []
  const push = (node) => {
    if (node === undefined || ordered.includes(node)) return
    ordered.push(node)
    const children = (byParent.get(node.id) ?? []).slice().sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
    for (const child of children) push(child)
  }
  if (root !== undefined) push(root)
  const roomIds = [...new Set(nodes.map((node) => node.roomId).filter((id) => typeof id === 'string' && id !== ''))]
  roomIds.sort((a, b) => {
    const left = roomOrder(a)
    const right = roomOrder(b)
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] < right[index]) return -1
      if (left[index] > right[index]) return 1
    }
    return 0
  })
  for (const roomId of roomIds) {
    const members = nodes.filter((node) => node.role === 'member' && node.roomId === roomId).sort(byName)
    for (const member of members) push(member)
  }
  // Anything unreachable (a malformed parent link) still has to render.
  for (const node of nodes) push(node)
  return ordered
}

/**
 * Split rooms into the ones shown expanded and the quiet ones folded away.
 *
 * "Quiet" means no message ever crossed the room and no agent in it is running:
 * the acceptance run leaves a dozen throwaway `lab*` rooms behind, and they must
 * not push the real fleet off screen.
 * @param {object[]} rooms - room summaries from the payload.
 * @returns {{ main: object[], others: object[] }} both keep the payload order.
 */
export function foldRooms(rooms) {
  const main = []
  const others = []
  for (const room of rooms) {
    const busy = (room.messageCount ?? 0) > 0 || (room.running ?? 0) > 0
    if (busy) main.push(room)
    else others.push(room)
  }
  return { main, others }
}

// --------------------------------------------------------------------- edges

/** Stable edge key. */
export function edgeId(from, to, kind) {
  return `${from}>${to}:${kind}`
}

/**
 * Aggregate raw records into edges.
 *
 * One record per (from, to, kind) survives, with `count` accumulated and the
 * newest `itemLimit` records kept in ascending time order — the detail dialog
 * reads as a transcript, not as a feed.
 * @param {Array<{ from: string, to: string, kind: string, time: number, seq: number,
 *   text?: string, note?: string }>} records - raw records.
 * @param {{ itemLimit?: number, textLimit?: number }} [options] - limits.
 * @returns {object[]} edges sorted by (kind, from, to).
 */
export function aggregateEdges(records, options = {}) {
  const itemLimit = Number.isFinite(options.itemLimit) ? options.itemLimit : ITEM_LIMIT
  const textLimit = Number.isFinite(options.textLimit) ? options.textLimit : TEXT_LIMIT
  /** @type {Map<string, object>} */
  const buckets = new Map()
  for (const record of records ?? []) {
    if (record === null || typeof record !== 'object') continue
    const { from, to, kind } = record
    if (typeof from !== 'string' || typeof to !== 'string' || from === '' || to === '' || from === to) continue
    if (typeof kind !== 'string' || kind === '') continue
    const id = edgeId(from, to, kind)
    const time = Number.isFinite(record.time) ? record.time : 0
    const flat = truncateText(record.text, textLimit)
    const item = {
      seq: Number.isFinite(record.seq) ? record.seq : 0,
      time,
      kind,
      text: flat.text,
      chars: typeof record.chars === 'number' && Number.isFinite(record.chars) ? record.chars : (typeof record.text === 'string' ? record.text.length : 0),
    }
    if (record.note !== undefined) item.note = record.note
    let bucket = buckets.get(id)
    if (bucket === undefined) {
      bucket = { id, from, to, kind, count: 0, lastAt: 0, items: [], itemsDropped: 0, textTruncated: false }
      buckets.set(id, bucket)
    }
    bucket.count += 1
    if (time > bucket.lastAt) bucket.lastAt = time
    if (flat.truncated) bucket.textTruncated = true
    bucket.items.push(item)
  }
  const edges = []
  for (const bucket of buckets.values()) {
    bucket.items.sort((a, b) => (a.time - b.time) || (a.seq - b.seq))
    if (bucket.items.length > itemLimit) {
      const dropped = bucket.items.length - itemLimit
      bucket.itemsDropped += dropped
      bucket.items = bucket.items.slice(dropped)
    }
    const edge = {
      id: bucket.id,
      from: bucket.from,
      to: bucket.to,
      kind: bucket.kind,
      count: bucket.count,
      lastAt: bucket.lastAt,
      items: bucket.items,
    }
    if (bucket.itemsDropped > 0 || bucket.textTruncated) edge.truncated = true
    edges.push(edge)
  }
  edges.sort((a, b) => a.kind.localeCompare(b.kind) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
  return edges
}

/**
 * Per-node message counters derived from the surviving edges.
 * @param {object[]} edges - aggregated edges.
 * @param {string} nodeId - node to count for.
 * @returns {{ sent: number, received: number, lastAt: number }} totals.
 */
export function countMessages(edges, nodeId) {
  let sent = 0
  let received = 0
  let lastAt = 0
  for (const edge of edges) {
    if (NON_MESSAGE_KINDS.has(edge.kind)) continue
    if (edge.from === nodeId) {
      sent += edge.count
      if (edge.lastAt > lastAt) lastAt = edge.lastAt
    }
    if (edge.to === nodeId) {
      received += edge.count
      if (edge.lastAt > lastAt) lastAt = edge.lastAt
    }
  }
  return { sent, received, lastAt }
}

// ------------------------------------------------------------------- payload

/** Byte length of a JSON payload, measured the way the wire measures it. */
export function jsonBytes(value) {
  const text = JSON.stringify(value)
  return typeof Buffer === 'function' ? Buffer.byteLength(text, 'utf8') : text.length
}

/**
 * Keep a payload under `limit` bytes by dropping the oldest detail records.
 *
 * The tree, the bars, and the edge list itself always survive: only `items`
 * shrink, and every edge that lost records is marked `truncated`.
 * @param {object} payload - the response about to be sent.
 * @param {number} [limit] - byte ceiling.
 * @returns {object} the same object, possibly with fewer items.
 */
export function shrinkPayload(payload, limit = PAYLOAD_BYTES) {
  if (jsonBytes(payload) <= limit) return payload
  const edges = Array.isArray(payload.edges) ? payload.edges : []
  while (edges.length > 0 && jsonBytes(payload) > limit) {
    let victim = null
    let victimScore = -1
    for (const edge of edges) {
      const score = edge.items.length
      if (score > victimScore) {
        victim = edge
        victimScore = score
      }
    }
    if (victim === null || victimScore === 0) break
    const drop = Math.max(1, Math.ceil(victim.items.length / 2))
    victim.items = victim.items.slice(drop)
    victim.truncated = true
  }
  // Only the detail records shrink; the tree, the bars and the edge list survive,
  // so the caller learns that details are incomplete from this one flag.
  payload.truncated = true
  return payload
}
