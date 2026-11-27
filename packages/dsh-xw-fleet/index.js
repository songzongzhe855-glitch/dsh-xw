/**
 * dsh-xw-fleet — Host half.
 *
 * The 编队 view needs a fact the browser cannot compute: who belongs to whom.
 * That fact lives in three places this half reads and nothing else:
 *
 *   1. `agent-org-rooms.json` in the DSH home — the ONLY registry that links a
 *      room leader to its first-level members (they are independent root
 *      Sessions with no `parentSession`, so no log can connect them);
 *   2. Session headers via `sessionPersistence.list()` — `parentSession` is the
 *      only link from a subagent to its dispatcher, live or not;
 *   3. each Session's own event log — `tool/call` + `tool/result` pairs are the
 *      only record of who dispatched, reported, messaged or built a room.
 *
 * The response shape is fixed by the product spec and is the whole contract
 * between the halves; the browser polls it while it is visible.
 *
 * This module never writes: the room registry belongs to dsh-xw-agents, and the
 * session logs belong to the Harness. Everything it learns lives in an
 * in-process cache that a file change simply invalidates by key.
 *
 * @module dsh-xw-fleet
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  aggregateEdges,
  collectFamily,
  countMessages,
  EVENT_SCAN_LIMIT,
  FULL_ITEM_LIMIT,
  FULL_TEXT_LIMIT,
  ITEM_LIMIT,
  normalizeRooms,
  orderNodes,
  PAYLOAD_BYTES,
  resolveRoot,
  ROOM_FILE,
  shortId,
  shrinkPayload,
  TEXT_LIMIT,
  truncateText,
} from './lib/graph.js'

import {
  aggregateReports,
  normalizeCatalog,
  normalizePresetName,
  normalizeReports,
  REPORTS_FILE,
  truncatePreview,
} from './lib/cockpit.js'

export const name = 'dsh-xw-fleet'

/** No hard dependency: each missing service degrades one field, not the view. */
export const inject = []

/** Owner-only Fetch route, on the same authenticated `/api` channel as dsh-xw-plugins. */
export const ROUTE_PATH = '/api/fleet-ui/graph'

/** Read-only view of the leader's report inbox. */
export const REPORTS_ROUTE = '/api/fleet-ui/reports'

/** The one write this plugin offers: switching a live agent's permission preset. */
export const ACTION_ROUTE = '/api/fleet-ui/action'

/** Bound the JSON envelope before parsing. */
const BODY_LIMIT = 64 * 1024

/** Tools whose calls become an edge in the family graph. */
const EDGE_TOOLS = new Set(['subagent', 'subagent_fork', 'send_message', 'send_task', 'report', 'create_room'])

/** Tools whose `tool/result` is a message back to the dispatcher. */
const RETURN_TOOLS = new Set(['subagent', 'subagent_fork'])

/** Newest interesting calls kept per Session; older dispatches fall off the tail. */
const MAX_CALLS = 400

/** Longest result text kept for one `return` edge. */
const MAX_RESULT_CHARS = 2000

// ---------------------------------------------------------------- utilities

/** `ctx.get` without ever throwing out of the plugin. */
function safeGet(ctx, key) {
  try {
    return ctx.get(key)
  } catch {
    return undefined
  }
}

/** Error message that survives non-Error throws. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** A trimmed string field, or undefined. */
function optionalString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** A JSON response with the headers this route always sends. */
function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** Read a JSON object body, bounded. */
async function readJsonBody(request) {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > BODY_LIMIT) return { problem: 'too-large' }
  const text = await request.text()
  if (text.length > BODY_LIMIT) return { problem: 'too-large' }
  if (text.trim() === '') return { body: {} }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { problem: 'not-object' }
    return { body: parsed }
  } catch {
    return { problem: 'invalid-json' }
  }
}

/** Parse one tool's `arguments` string; a malformed one contributes nothing. */
function parseArguments(raw) {
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Flatten a tool-result message's content blocks into text. */
function resultText(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[图片]')
    else if (block.type === 'file') parts.push(`[文件 ${String(block.attachment?.name ?? '')}]`)
  }
  if (parts.length === 0 && typeof message?.text === 'string') parts.push(message.text)
  return parts.join('\n')
}

// ------------------------------------------------------------ room registry

/** Every place the registry may live, most specific first. */
function roomFileCandidates() {
  return homeDirectories().map((directory) => join(directory, ROOM_FILE))
}

/** The DSH home (and the profile's parent) — everything this plugin reads lives there. */
function homeDirectories() {
  const directories = []
  for (const candidate of [process.env.DSH_HOME, process.env.DSH_PROFILE_DIR, dirname(process.env.DSH_PROFILE_DIR ?? ''), join(homedir(), '.dsh')]) {
    if (typeof candidate !== 'string' || candidate === '' || candidate === '.') continue
    if (!directories.includes(candidate)) directories.push(candidate)
  }
  return directories
}

/** Registry read cache; keyed by the file's text so an edit is picked up. */
let roomsCache = null

/**
 * Read and normalize the room registry.
 * @returns {Promise<{ rooms: object[], warning?: string }>} rooms (possibly empty)
 * and a human-readable reason when the file could not be used.
 */
async function loadRooms() {
  const candidates = roomFileCandidates()
  for (const path of candidates) {
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      continue
    }
    if (roomsCache !== null && roomsCache.text === text) return { rooms: roomsCache.rooms }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return { rooms: [], warning: `房间注册表格式无效：${path}` }
    }
    const { rooms, rejected } = normalizeRooms(parsed)
    roomsCache = { text, rooms }
    return {
      rooms,
      warning: rejected.length === 0 ? undefined : `房间注册表有 ${rejected.length} 个条目格式不对，已跳过`,
    }
  }
  return { rooms: [], warning: `读不到房间注册表（已尝试 ${candidates.length} 处）` }
}

// ------------------------------------------------------------ report inbox

/** Report cache keyed by the file's text, so an unchanged inbox costs one read. */
let reportsCache = null

/**
 * Read the leader's report inbox.
 *
 * The file belongs to dsh-xw-agents and is drained by the leader's
 * `collect_reports`; this half only ever reads it. A missing or corrupt file is an
 * empty inbox plus a visible warning, never an error.
 * @returns {Promise<{ entries: object[], summary: object, warnings: string[], source?: string }>}
 * the normalized entries (newest first), their per-agent aggregate, and any
 * reason the file could not be used.
 */
async function loadReports() {
  const candidates = homeDirectories().map((directory) => join(directory, REPORTS_FILE))
  for (const path of candidates) {
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      continue
    }
    if (reportsCache !== null && reportsCache.text === text) return { ...reportsCache.value, source: path }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      const value = { entries: [], summary: aggregateReports([]), warnings: [`回报收件箱格式无效：${path}`] }
      reportsCache = { text, value }
      return { ...value, source: path }
    }
    const { entries, warnings } = normalizeReports(parsed)
    const value = { entries, summary: aggregateReports(entries), warnings }
    reportsCache = { text, value }
    return { ...value, source: path }
  }
  return { entries: [], summary: aggregateReports([]), warnings: [`读不到回报收件箱（已尝试 ${candidates.length} 处）`] }
}

// --------------------------------------------------------- session snapshots

/** Persisted session snapshots, keyed by id, refreshed on every request. */
async function loadSnapshots(ctx, warnings) {
  /** @type {Map<string, object>} */
  const snapshots = new Map()
  const persistence = safeGet(ctx, 'sessionPersistence')
  if (persistence === undefined || typeof persistence.list !== 'function') {
    warnings.push('这一层没有 sessionPersistence：只能看到本进程里活着的会话')
    return snapshots
  }
  try {
    for (const snapshot of await persistence.list()) {
      if (snapshot === null || typeof snapshot !== 'object') continue
      const id = snapshot.header?.id
      if (typeof id !== 'string') continue
      snapshots.set(id, snapshot)
    }
  } catch (error) {
    warnings.push(`会话清单读取失败：${messageOf(error)}`)
  }
  return snapshots
}

/** Live sessions keyed by id. */
function liveSessions(ctx) {
  /** @type {Map<string, object>} */
  const live = new Map()
  const sessions = safeGet(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.list !== 'function') return live
  try {
    for (const session of sessions.list()) {
      if (typeof session?.id === 'string') live.set(session.id, session)
    }
  } catch {
    // A store failure is not fatal: the persisted headers still describe the tree.
  }
  return live
}

// -------------------------------------------------------------- event folding

/**
 * Cache of per-session summaries.
 *
 * A key is `L<seq>` for a live session (the log may grow) and `R<revision>` for a
 * stored one (the persistence layer promises the revision changes when the log
 * does). A summary is therefore reused until its source really changed, which is
 * what makes a 5 s poll cheap even with thirty sessions in the family.
 * @type {Map<string, { key: string, summary: object }>}
 */
const summaryCache = new Map()

/** Oldest events read in addition to the tail, for the Session title. */
const HEAD_EVENTS = 80

/**
 * Read the events this graph actually folds: the newest tail plus the head.
 *
 * `Session.snapshotEvents(from, to)` is a plain array slice and the persisted
 * handle's `read(offset, length)` reads a window, so asking for the tail costs
 * the tail — not the history. The head range exists only because the title and
 * the first model selection are written once, long before the tail; a Session
 * short enough for both ranges to overlap is read once, whole.
 * @param {object} ctx - Host plugin context.
 * @param {string} id - Session to read.
 * @param {Map<string, object>} live - live Sessions by id.
 * @param {number|undefined} eventCount - persisted event count, when known.
 * @returns {Promise<object[]>} events, ascending.
 */
async function readEvents(ctx, id, live, eventCount) {
  const session = live.get(id)
  if (session !== undefined) {
    try {
      const seq = session.seq
      if (Number.isFinite(seq) && seq > EVENT_SCAN_LIMIT) return session.snapshotEvents(Math.max(0, seq - EVENT_SCAN_LIMIT), seq)
      return session.snapshotEvents(0, session.seq)
    } catch {
      // Fall through to persistence.
    }
  }
  const persistence = safeGet(ctx, 'sessionPersistence')
  if (persistence === undefined || typeof persistence.open !== 'function') return []
  let handle
  try {
    handle = await persistence.open(id, 'read')
    const total = Number.isFinite(eventCount) ? eventCount : undefined
    if (total === undefined || total <= EVENT_SCAN_LIMIT + HEAD_EVENTS) {
      const whole = await handle.read(0)
      return Array.isArray(whole?.events) ? whole.events : []
    }
    const head = await handle.read(0, HEAD_EVENTS)
    const tail = await handle.read(total - EVENT_SCAN_LIMIT, EVENT_SCAN_LIMIT)
    return [...(Array.isArray(head?.events) ? head.events : []), ...(Array.isArray(tail?.events) ? tail.events : [])]
  } catch {
    return []
  } finally {
    try {
      await handle?.close?.()
    } catch {
      // A close failure must not hide events already read.
    }
  }
}

/**
 * Fold one Session's event tail into the few facts the graph needs.
 *
 * Only the newest {@link EVENT_SCAN_LIMIT} events are scanned: the tail carries
 * the current model, the open turn and every dispatch the fleet is still talking
 * about, and an unbounded scan would make a poll proportional to history.
 * @param {object[]} events - the Session's events, ascending.
 * @returns {object} the summary.
 */
export function summarizeEvents(events) {
  const scan = Array.isArray(events) && events.length > EVENT_SCAN_LIMIT
    ? events.slice(events.length - EVENT_SCAN_LIMIT)
    : (Array.isArray(events) ? events : [])
  let lastAt = 0
  let openTurn = false
  let title
  let provider
  let model
  let reasoningEffort
  let contextWindow
  let promptTokens = null
  /** @type {Array<object>} */
  const calls = []
  /** @type {Map<string, string>} */
  const results = new Map()
  const wanted = new Set()
  for (const event of scan) {
    if (event === null || typeof event !== 'object') continue
    const time = Number.isFinite(event.time) ? event.time : 0
    if (time > lastAt) lastAt = time
    const data = event.data
    switch (event.type) {
      case 'turn/start':
        openTurn = true
        break
      case 'turn/end':
        openTurn = false
        break
      case 'request/context':
        if (typeof data?.provider === 'string' && data.provider !== '') provider = data.provider
        if (typeof data?.model === 'string' && data.model !== '') model = data.model
        if (Number.isFinite(data?.contextWindow)) contextWindow = data.contextWindow
        break
      case 'request/header': {
        const config = data?.header?.config
        if (typeof config?.provider === 'string' && config.provider !== '') provider = config.provider
        if (typeof config?.model === 'string' && config.model !== '') model = config.model
        if (typeof config?.reasoningEffort === 'string' && config.reasoningEffort !== '') reasoningEffort = config.reasoningEffort
        break
      }
      case 'assistant/message': {
        const usage = data?.usage
        if (usage !== undefined && typeof usage === 'object') {
          const prompt = Number(usage.inputTokens ?? 0) + Number(usage.cacheReadTokens ?? 0) + Number(usage.cacheWriteTokens ?? 0)
          if (Number.isFinite(prompt)) promptTokens = prompt
        }
        const source = data?.message?.source
        if (provider === undefined && typeof source?.provider === 'string') provider = source.provider
        if (model === undefined && typeof source?.model === 'string') model = source.model
        break
      }
      case 'session/title':
        if (typeof data?.title === 'string' && data.title.trim() !== '') title = data.title.trim()
        break
      case 'tool/call': {
        const toolName = typeof data?.name === 'string' ? data.name : ''
        if (!EDGE_TOOLS.has(toolName)) break
        const args = parseArguments(data?.arguments)
        const call = {
          seq: Number.isFinite(event.seq) ? event.seq : 0,
          time,
          callId: typeof data?.callId === 'string' ? data.callId : '',
          name: toolName,
          args,
        }
        calls.push(call)
        if (call.callId !== '' && RETURN_TOOLS.has(toolName)) wanted.add(call.callId)
        if (calls.length > MAX_CALLS) calls.shift()
        break
      }
      case 'tool/result': {
        const callId = typeof data?.message?.toolCallId === 'string' ? data.message.toolCallId : ''
        if (callId === '' || !wanted.has(callId)) break
        const flat = truncateText(resultText(data.message), MAX_RESULT_CHARS)
        results.set(callId, flat.text)
        break
      }
      default:
        break
    }
  }
  return { lastAt, openTurn, title, provider, model, reasoningEffort, contextWindow, promptTokens, calls, results }
}

/** Summaries for the given ids, reusing cache entries whose source did not change. */
async function loadSummaries(ctx, ids, live, snapshots) {
  /** @type {Map<string, object>} */
  const summaries = new Map()
  await Promise.all(ids.map(async (id) => {
    const session = live.get(id)
    const snapshot = snapshots.get(id)
    const known = summaryCache.get(id)
    if (session !== undefined) {
      const key = `L${String(session.seq)}`
      if (known !== undefined && known.key === key) {
        summaries.set(id, known.summary)
        return
      }
      const summary = summarizeEvents(await readEvents(ctx, id, live))
      summaryCache.set(id, { key, summary })
      summaries.set(id, summary)
      return
    }
    const revision = typeof snapshot?.revision === 'string' || typeof snapshot?.revision === 'number'
      ? String(snapshot.revision)
      : undefined
    const key = revision === undefined ? 'missing' : `R${revision}`
    if (known !== undefined && known.key === key) {
      summaries.set(id, known.summary)
      return
    }
    const summary = summarizeEvents(await readEvents(ctx, id, live, snapshot?.eventCount))
    summaryCache.set(id, { key, summary })
    summaries.set(id, summary)
  }))
  return summaries
}

// ------------------------------------------------------------------ the graph

/** Drop cache entries for sessions that left the family, so the map stays bounded. */
function pruneCache(keep) {
  if (summaryCache.size <= keep.size + 64) return
  for (const id of [...summaryCache.keys()]) {
    if (!keep.has(id)) summaryCache.delete(id)
  }
}

/** Resolve a display name to a family node id. */
function resolveByName(byName, value) {
  const name = optionalString(value)
  if (name === undefined) return undefined
  return byName.get(name.toLowerCase())
}

/** Index every alias a family node answers to. */
function buildNameIndex(nodes) {
  /** @type {Map<string, string>} */
  const byName = new Map()
  const add = (alias, id) => {
    if (typeof alias !== 'string') return
    const key = alias.trim().toLowerCase()
    if (key === '') return
    if (!byName.has(key)) byName.set(key, id)
  }
  for (const node of nodes) {
    add(node.name, node.id)
    add(node.memberId, node.id)
    const bare = String(node.name ?? '').replace(/^\[[^\]]*\]\s*(?:★\s*)?/, '')
    add(bare, node.id)
    add(String(bare).split('/').pop(), node.id)
  }
  return byName
}

/**
 * Build the whole response payload for one request.
 * @param {object} ctx - Host plugin context.
 * @param {{ sessionId: string, full?: boolean }} request - the request body.
 * @returns {Promise<object>} the payload described by the product spec.
 */
export async function buildGraph(ctx, request) {
  const warnings = []
  const full = request.full === true
  const itemLimit = full ? FULL_ITEM_LIMIT : ITEM_LIMIT
  const textLimit = full ? FULL_TEXT_LIMIT : TEXT_LIMIT
  const focusId = optionalString(request.sessionId) ?? ''
  const { rooms, warning } = await loadRooms()
  if (warning !== undefined) warnings.push(warning)
  const snapshots = await loadSnapshots(ctx, warnings)
  const live = liveSessions(ctx)

  /** @type {Record<string, object>} */
  const headers = {}
  for (const [id, snapshot] of snapshots) headers[id] = snapshot.header ?? { id }
  for (const [id, session] of live) headers[id] = session.header ?? { id }

  if (focusId === '') {
    return {
      ok: false,
      error: { code: 'fleet-ui/session', message: '缺少 sessionId' },
      focusId,
      warnings,
    }
  }

  const resolved = resolveRoot(focusId, rooms, headers)
  const rootId = resolved.rootId === '' ? focusId : resolved.rootId
  const family = resolved.solo
    ? { rootId, memberOf: new Map(), roomList: [], ids: [rootId], parents: {} }
    : collectFamily(rootId, rooms, headers, await descendantsOf(ctx, rootId, warnings))

  // Headers for registry members that were never materialized still describe a node.
  const ids = [...family.ids]
  const summaries = await loadSummaries(ctx, ids, live, snapshots)
  pruneCache(new Set(ids))
  /** @type {Map<string, string>} */
  const dispatchNames = new Map()

  const memberOf = family.memberOf
  const nodeIds = new Set(ids)
  /** @type {object[]} */
  const nodes = []
  const memberIdOf = new Map()
  for (const room of family.roomList) {
    for (const member of room.members) memberIdOf.set(member.sessionId, member.id)
  }
  // The preset catalog is process-level, so it is read once per payload; the
  // per-node value needs the live Session, which is why it is still null for an
  // agent this process is not holding.
  const permissionCatalog = readPermissionCatalog(ctx, warnings)
  for (const id of ids) {
    const header = headers[id] ?? { id }
    const summary = summaries.get(id) ?? summarizeEvents([])
    const owner = memberOf.get(id)
    const parentId = id === rootId ? null : nearestFamilyParent(id, nodeIds, family.parents, rootId)
    const role = id === rootId
      ? (resolved.solo ? 'solo' : 'leader')
      : (owner === undefined ? 'sub' : 'member')
    const session = live.get(id)
    const pressure = session === undefined ? undefined : contextPressureOf(ctx, session)
    const route = owner?.member?.route
    const [routeProvider, routeModel] = typeof route === 'string' && route.includes('/')
      ? route.split('/', 2)
      : [undefined, undefined]
    const name = sessionTitleOf(ctx, session)
      ?? summary.title
      ?? (owner === undefined ? undefined : owner.member.id)
      ?? shortId(id)
    const node = {
      id,
      name,
      role,
      roomId: owner?.roomId,
      parentId,
      depth: depthOf(parentId, rootId, nodes),
      dir: owner?.room?.root ?? header.cwd,
      agentPreset: header.agentPreset,
      provider: summary.provider ?? routeProvider,
      model: summary.model ?? routeModel,
      reasoningEffort: summary.reasoningEffort,
      status: session === undefined ? 'offline' : (summary.openTurn ? 'running' : 'idle'),
      startedAt: Number.isFinite(header.createdAt) ? header.createdAt : 0,
      lastActiveAt: summary.lastAt > 0 ? summary.lastAt : undefined,
      contextUsed: pressure !== undefined ? pressure.used : summary.promptTokens,
      contextWindow: pressure !== undefined ? pressure.window : summary.contextWindow,
      messagesSent: 0,
      messagesReceived: 0,
      lastMessageAt: undefined,
      memberId: memberIdOf.get(id),
      permission: session === undefined ? null : currentPresetOf(ctx, session),
    }
    nodes.push(node)
  }

  const edges = buildEdges(nodes, summaries, { itemLimit, textLimit }, dispatchNames)
  // A dispatched subagent is best named by the name its dispatcher gave it;
  // its session title is the first user message and reads as a sentence.
  for (const node of nodes) {
    const label = dispatchNames.get(node.id)
    if (label !== undefined) node.name = `二级 · ${label}`
  }
  for (const node of nodes) {
    const counted = countMessages(edges, node.id)
    node.messagesSent = counted.sent
    node.messagesReceived = counted.received
    if (counted.lastAt > 0) node.lastMessageAt = counted.lastAt
  }

  /** @type {object[]} */
  const roomSummaries = family.roomList.map((room) => {
    const memberIds = room.members.map((member) => member.sessionId)
    const memberSet = new Set(memberIds)
    let messageCount = 0
    for (const edge of edges) {
      if (memberSet.has(edge.from) || memberSet.has(edge.to)) messageCount += edge.count
    }
    const roomNodes = nodes.filter((node) => memberSet.has(node.id))
    return {
      roomId: room.roomId,
      label: room.roomId,
      leaderId: room.leader,
      memberIds: roomNodes.map((node) => node.id),
      messageCount,
      running: roomNodes.filter((node) => node.status === 'running').length,
      agentCount: roomNodes.length,
    }
  })

  const ordered = orderNodes(nodes, roomSummaries)
  const totals = {
    agents: ordered.length,
    rooms: roomSummaries.length,
    running: ordered.filter((node) => node.status === 'running').length,
    messages: edges.reduce((sum, edge) => sum + edge.count, 0),
  }

  const payload = {
    ok: true,
    rootId,
    focusId,
    generatedAt: Date.now(),
    solo: resolved.solo,
    reason: resolved.reason,
    nodes: ordered,
    edges,
    rooms: roomSummaries,
    totals,
    // Additive cockpit fields: the detail panel offers these and shows the
    // node's own `permission`.
    permissionOptions: permissionCatalog.options,
    permissionDefault: permissionCatalog.defaultPreset,
    warnings,
  }
  return shrinkPayload(payload, PAYLOAD_BYTES)
}

/** The selectable permission presets, or an empty catalog with a visible warning. */
function readPermissionCatalog(ctx, warnings) {
  const service = safeGet(ctx, 'permissionPresets')
  if (service === undefined || typeof service.catalog !== 'function') {
    warnings.push('这一层没有 permissionPresets：权限档不可切换')
    return { options: [], defaultPreset: '' }
  }
  try {
    return normalizeCatalog(service.catalog())
  } catch (error) {
    warnings.push(`读取权限档失败：${messageOf(error)}`)
    return { options: [], defaultPreset: '' }
  }
}

/** The live agent's effective preset, or undefined when it is not live / unknown. */
function currentPresetOf(ctx, session) {
  const service = safeGet(ctx, 'permissionPresets')
  if (service === undefined || typeof service.current !== 'function') return undefined
  try {
    const value = service.current(session)
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * A live Session's title, straight from the service that owns titles.
 *
 * A tail-only log read cannot see `session/title` (it is written once, early), so
 * the title comes from `sessionTitle.get()` instead of from the scanned window.
 * @param {object} ctx - Host plugin context.
 * @param {object|undefined} session - the live Session, if any.
 * @returns {string|undefined} the title, or undefined when there is none.
 */
function sessionTitleOf(ctx, session) {
  if (session === undefined) return undefined
  const service = safeGet(ctx, 'sessionTitle')
  if (service === undefined || typeof service.get !== 'function') return undefined
  try {
    const snapshot = service.get(session)
    const title = snapshot?.title
    return typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined
  } catch {
    return undefined
  }
}

/** `ctx.get('tokenMeter').contextPressure` for one live session, never throwing. */function contextPressureOf(ctx, session) {
  const meter = safeGet(ctx, 'tokenMeter')
  if (meter === undefined || typeof meter.contextPressure !== 'function') return undefined
  try {
    const pressure = meter.contextPressure(session)
    const used = Number(pressure?.pressureTokens)
    const window = Number(pressure?.contextWindow)
    if (!Number.isFinite(used)) return undefined
    return { used, window: Number.isFinite(window) && window > 0 ? window : null }
  } catch {
    return undefined
  }
}

/** Depth from the leader, resolved against nodes already placed. */
function depthOf(parentId, rootId, nodes) {
  if (parentId === null || parentId === rootId) return parentId === null ? 0 : 1
  const parent = nodes.find((node) => node.id === parentId)
  return parent === undefined ? 1 : parent.depth + 1
}

/** Nearest ancestor that is actually a member of this family. */
function nearestFamilyParent(id, nodeIds, parents, rootId) {
  const seen = new Set([id])
  let cursor = parents[id]
  for (let depth = 0; depth < 64; depth += 1) {
    if (typeof cursor !== 'string' || cursor === '' || seen.has(cursor)) return rootId
    if (nodeIds.has(cursor)) return cursor
    seen.add(cursor)
    cursor = parents[cursor]
  }
  return rootId
}

/** Ids the `subagents` service knows about, as a fallback for headers we cannot read. */
async function descendantsOf(ctx, rootId, warnings) {
  const subagents = safeGet(ctx, 'subagents')
  if (subagents === undefined || typeof subagents.listDescendants !== 'function') return []
  try {
    const entries = await subagents.listDescendants(rootId)
    const ids = []
    for (const entry of Array.isArray(entries) ? entries : []) {
      const id = optionalString(entry?.sessionId) ?? optionalString(entry?.id)
      if (id !== undefined) ids.push(id)
    }
    return ids
  } catch (error) {
    warnings.push(`子代理清单读取失败：${messageOf(error)}`)
    return []
  }
}

/**
 * Turn recorded tool calls into aggregated edges.
 *
 * A `subagent` call is matched to a child Session by creation order: the parent's
 * children are sorted by `createdAt` and each dispatch takes the first one that
 * was created at or after the call. Names alone cannot identify a child (a leader
 * may dispatch the same name twice), and the result text does not carry the id,
 * so the ordering is the strongest link the log actually provides.
 * @param {object[]} nodes - family nodes.
 * @param {Map<string, object>} summaries - per-node event summaries.
 * @param {{ itemLimit: number, textLimit: number }} limits - record limits.
 * @returns {object[]} aggregated edges.
 */
export function buildEdges(nodes, summaries, limits, dispatchNames) {
  const byName = buildNameIndex(nodes)
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const childrenOf = new Map()
  for (const node of nodes) {
    if (typeof node.parentId !== 'string') continue
    const list = childrenOf.get(node.parentId)
    if (list === undefined) childrenOf.set(node.parentId, [node])
    else list.push(node)
  }
  for (const list of childrenOf.values()) list.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  /** @type {Array<object>} */
  const records = []
  for (const node of nodes) {
    const summary = summaries.get(node.id)
    if (summary === undefined) continue
    // Only a dispatched subagent can be the target of a `subagent` call: a
    // first-level member is placed by the room registry and has no such record,
    // even though it too carries `parentId = leader` for layout.
    const children = (childrenOf.get(node.id) ?? []).filter((child) => child.role === 'sub')
    const used = new Set()
    /** @type {Array<{ callId: string, childId: string, time: number, seq: number }>} */
    const dispatches = []
    for (const call of summary.calls) {
      const args = call.args ?? {}
      switch (call.name) {
        case 'subagent':
        case 'subagent_fork': {
          const child = matchChild(children, used, call.time)
          const text = optionalString(args.prompt) ?? optionalString(args.description) ?? optionalString(args.task) ?? child?.name ?? ''
          if (child !== undefined) {
            used.add(child.id)
            dispatches.push({ callId: call.callId, childId: child.id, time: call.time, seq: call.seq })
            // The dispatch's own `name` is the only human-meaningful label a
            // subagent has; its session title is the first user message, which
            // reads as a sentence on a 158px card.
            const label = optionalString(args.name) ?? optionalString(args.label)
            if (label !== undefined && dispatchNames !== undefined) dispatchNames.set(child.id, label)
            records.push({ from: node.id, to: child.id, kind: 'dispatch', time: call.time, seq: call.seq, text })
          }
          break
        }
        case 'send_message': {
          const target = resolveByName(byName, args.agent) ?? resolveByName(byName, args.to) ?? resolveByName(byName, args.name)
          const text = optionalString(args.message) ?? optionalString(args.text) ?? ''
          if (target !== undefined && target !== node.id) {
            records.push({ from: node.id, to: target, kind: 'message', time: call.time, seq: call.seq, text })
          }
          break
        }
        case 'send_task': {
          const target = resolveByName(byName, args.to) ?? resolveByName(byName, args.member) ?? resolveByName(byName, args.name) ?? resolveByName(byName, args.agent)
          const text = optionalString(args.text) ?? optionalString(args.task) ?? optionalString(args.message) ?? ''
          if (target !== undefined && target !== node.id) {
            records.push({ from: node.id, to: target, kind: 'task', time: call.time, seq: call.seq, text })
          }
          break
        }
        case 'report': {
          const target = typeof node.parentId === 'string' ? node.parentId : undefined
          const text = optionalString(args.text) ?? optionalString(args.report) ?? optionalString(args.message) ?? ''
          if (target !== undefined && target !== node.id) {
            records.push({ from: node.id, to: target, kind: 'report', time: call.time, seq: call.seq, text })
          }
          break
        }
        case 'create_room': {
          const roomId = optionalString(args.room) ?? optionalString(args.id)
          const text = optionalString(args.brief) ?? optionalString(args.room) ?? ''
          for (const candidate of nodes) {
            if (candidate.role !== 'member') continue
            if (roomId !== undefined && candidate.roomId !== roomId) continue
            if (roomId === undefined && candidate.parentId !== node.id) continue
            records.push({ from: node.id, to: candidate.id, kind: 'team', time: call.time, seq: call.seq, text })
          }
          break
        }
        default:
          break
      }
    }
    // `subagent` results are the only tool result that is a message back up the tree.
    for (const dispatch of dispatches) {
      const text = summary.results?.get(dispatch.callId)
      if (typeof text !== 'string' || text === '') continue
      const child = byId.get(dispatch.childId)
      if (child === undefined) continue
      records.push({ from: child.id, to: node.id, kind: 'return', time: dispatch.time, seq: dispatch.seq, text })
    }
  }
  return aggregateEdges(records, limits)
}

/**
 * Match one dispatch to the child Session it started.
 * @param {object[]} children - the caller's children, ascending by `createdAt`.
 * @param {Set<string>} used - children already matched to an earlier dispatch.
 * @param {number} time - the tool-call time.
 * @returns {object|undefined} the child, or undefined when nothing plausible exists.
 */
function matchChild(children, used, time) {
  const free = children.filter((child) => !used.has(child.id))
  if (free.length === 0) return undefined
  if (free.length === children.length) {
    const after = free.find((child) => (child.startedAt ?? 0) >= time - 1000)
    if (after !== undefined) return after
  }
  return free[0]
}

// ------------------------------------------------------------------- roster

/**
 * Read the identity a Session publishes about itself as a subagent.
 *
 * `sessionProjections.stateOf(session, 'subagent')` is a Host-only read of the
 * projection dsh-xw-agents writes for every native member (mode + label). It is
 * optional: when the build has no `sessionProjections` service, or no unit
 * registered under that key, the caller falls back to the Session title.
 * @param {unknown} value - projection state, already read.
 * @returns {{ label?: string, mode?: 'one-shot' | 'continuable' } | null}
 */
function identityOfState(value) {
  const rec = value !== null && typeof value === 'object' ? value : null
  if (rec === null) return null
  const inner = rec.identity !== null && typeof rec.identity === 'object' ? rec.identity : rec
  const label = typeof inner.label === 'string' && inner.label !== '' ? inner.label : undefined
  const mode = inner.mode === 'one-shot' || inner.mode === 'continuable' ? inner.mode : undefined
  if (label === undefined && mode === undefined) return null
  return { ...(label !== undefined ? { label } : {}), ...(mode !== undefined ? { mode } : {}) }
}

/**
 * Build the sidebar panel payload: every room as a small tree.
 *
 * shape: `{ roomId, root, leader, members: [member + children...] }`, where a
 * node is `{ id, role, name, parentId?, memberId?, status, model?, effort?,
 * used, window, children }`. The third level is what each first-level member
 * spawned with the `subagent` tool; it is read from
 * `subagents.listDescendants(member)` and parented by each Session's persisted
 * `parentSession`, so a missing descendant list simply hides that level.
 *
 * Read-only. Every optional service degrades one field (a warning), never the
 * whole payload.
 * @param {object} ctx - Host plugin context.
 * @returns {Promise<object>} the roster payload.
 */
export async function buildRoomsPayload(ctx) {
  const warnings = []
  const { rooms, warning } = await loadRooms()
  if (warning !== undefined) warnings.push(warning)
  const snapshots = await loadSnapshots(ctx, warnings)
  const live = liveSessions(ctx)

  /** @type {Record<string, object>} */
  const headers = {}
  for (const [id, snapshot] of snapshots) headers[id] = snapshot.header ?? { id }
  for (const [id, session] of live) headers[id] = session.header ?? { id }

  /** header `parentSession` → direct children, for descendants the service missed. */
  const childIndex = new Map()
  for (const [id, header] of Object.entries(headers)) {
    const parent = header !== null && typeof header === 'object' && typeof header.parentSession === 'string'
      ? header.parentSession
      : ''
    if (parent === '' || parent === id) continue
    const list = childIndex.get(parent)
    if (list === undefined) childIndex.set(parent, [id])
    else list.push(id)
  }

  /** Every descendant of one id according to the persisted headers (cycle-safe). */
  function descendantsFromHeaders(rootId) {
    const out = []
    const seen = new Set([rootId])
    const queue = [...(childIndex.get(rootId) ?? [])]
    while (queue.length > 0) {
      const id = queue.shift()
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      seen.add(id)
      out.push(id)
      for (const child of childIndex.get(id) ?? []) queue.push(child)
    }
    return out
  }

  const ids = new Set()
  /** @type {Map<string, string[]>} member session id → discovered descendant ids */
  const descendants = new Map()
  for (const room of rooms) {
    if (typeof room.leader === 'string' && room.leader !== '') ids.add(room.leader)
    for (const member of room.members) {
      ids.add(member.sessionId)
      const found = new Set([...(await descendantsOf(ctx, member.sessionId, warnings)), ...descendantsFromHeaders(member.sessionId)])
      const list = [...found]
      descendants.set(member.sessionId, list)
      for (const id of list) ids.add(id)
    }
  }
  const summaries = await loadSummaries(ctx, [...ids], live, snapshots)
  const projections = safeGet(ctx, 'sessionProjections')

  /**
   * The catalog entries a dispatcher recorded for its direct children.
   *
   * `subagentCatalog` is what dsh-xw-agents writes when it creates a native
   * member: `{ childId, label, name }` per child. It is the one label source that
   * survives a member Session whose own `subagent` projection is unreadable
   * (e.g. a Session not held live by this process), which is exactly the case
   * that made member rows fall back to their preamble titles.
   * @param {string} sessionId - the dispatcher Session.
   * @returns {Map<string, { label?: string, name?: string }>} child id → entry.
   */
  const catalogCache = new Map()
  function catalogEntriesOf(sessionId) {
    if (catalogCache.has(sessionId)) return catalogCache.get(sessionId)
    const entries = new Map()
    catalogCache.set(sessionId, entries)
    const session = live.get(sessionId)
    if (session === undefined || projections === undefined || typeof projections.stateOf !== 'function') return entries
    try {
      const state = projections.stateOf(session, 'subagentCatalog')
      const head = state !== null && typeof state === 'object' && state.head !== null && typeof state.head === 'object'
        ? state.head
        : state
      const values = Array.isArray(head?.values) ? head.values : (Array.isArray(head) ? head : [])
      for (const entry of values) {
        if (entry === null || typeof entry !== 'object') continue
        const childId = typeof entry.childId === 'string' ? entry.childId : ''
        if (childId === '' || entries.has(childId)) continue
        const label = typeof entry.label === 'string' && entry.label !== '' ? entry.label : undefined
        const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : undefined
        if (label === undefined && name === undefined) continue
        entries.set(childId, { ...(label !== undefined ? { label } : {}), ...(name !== undefined ? { name } : {}) })
      }
    } catch {
      // No catalog on this layer: the Session's own projection still applies.
    }
    return entries
  }

  /** The catalog entry of one child, looked up in its ancestors' catalogs. */
  function entryFromAncestors(id) {
    let cursor = typeof headers[id]?.parentSession === 'string' ? headers[id].parentSession : ''
    const seen = new Set([id])
    for (let depth = 0; depth < 8 && cursor !== '' && !seen.has(cursor); depth += 1) {
      seen.add(cursor)
      const entry = catalogEntriesOf(cursor).get(id)
      if (entry !== undefined) return entry
      cursor = typeof headers[cursor]?.parentSession === 'string' ? headers[cursor].parentSession : ''
    }
    return undefined
  }

  /** The optional `subagent` projection of one live Session, or null. */
  function identityOf(id) {
    const session = live.get(id)
    if (session === undefined || projections === undefined || typeof projections.stateOf !== 'function') return null
    try {
      return identityOfState(projections.stateOf(session, 'subagent'))
    } catch {
      return null
    }
  }

  /**
   * The display name of one node.
   *
   * Order is deliberate and is what the panel promises: the `label` its
   * dispatcher recorded (catalog, then its own `subagent` projection), then the
   * caller's fallback (a member id, for a member), then a real Session title,
   * then the id. A native member must never fall back to its Session title — for
   * dsh-xw-agents members that title is the preamble's first line
   * (「[agent-org] You are a FIRST-LEVEL…」), which says nothing about the role.
   * @param {string} id - Session id.
   * @param {string} [preferred] - a label already resolved by the caller.
   * @param {string} [fallback] - the value to use before any Session title.
   */
  function nameOf(id, preferred, fallback) {
    if (typeof preferred === 'string' && preferred !== '') return preferred
    const catalog = entryFromAncestors(id)?.label
    if (catalog !== undefined) return catalog
    const identity = identityOf(id)
    if (identity !== null && identity.label !== undefined) return identity.label
    if (typeof fallback === 'string' && fallback !== '') return fallback
    const title = sessionTitleOf(ctx, live.get(id)) ?? summaries.get(id)?.title
    if (typeof title === 'string' && title.trim() !== '') return title.trim()
    return shortId(id)
  }

  /** Trim one display string, appending an ellipsis only when it was cut. */
  function clip(text, max) {
    if (typeof text !== 'string') return ''
    const value = text.trim()
    return value.length > max ? `${value.slice(0, max)}…` : value
  }

  /**
   * A second-level agent's row name.
   *
   * The row must stay short and role-ish, so the order is: the label or name its
   * dispatcher recorded when it created the child (`subagentCatalog`:
   * `label` → `name`, e.g. `reviewer` / `agent-1`), then the child's own
   * `subagent` projection label, then the **short Session id** — never a Session
   * title (that is the dispatch prompt's first line, e.g. 「You are a READ…」).
   * Everything is cut to 14 characters, ellipsis included.
   * @param {string} id - child Session id.
   * @param {{ label?: string, name?: string } | undefined} entry - catalog entry.
   * @returns {string} the row name.
   */
  function shortChildNameOf(id, entry) {
    const candidates = [entry?.label, entry?.name, identityOf(id)?.label]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return clip(candidate, 14)
    }
    return id.length > 8 ? `${id.slice(0, 8)}…` : id
  }

  /** The untruncated name of a second-level agent, for its tooltip only. */
  function childFullNameOf(id, entry) {
    const candidates = [entry?.label, entry?.name, identityOf(id)?.label]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
    }
    return id
  }

  function nodeOf(id, role, extra) {
    const session = live.get(id)
    const summary = summaries.get(id) ?? summarizeEvents([])
    const header = headers[id] ?? { id }
    const pressure = session === undefined ? undefined : contextPressureOf(ctx, session)
    const identity = identityOf(id)
    const used = pressure !== undefined && Number.isFinite(pressure.used)
      ? pressure.used
      : (Number.isFinite(summary.promptTokens) ? summary.promptTokens : null)
    const window = pressure !== undefined && Number.isFinite(pressure.window)
      ? pressure.window
      : (Number.isFinite(summary.contextWindow) ? summary.contextWindow : null)
    return {
      id,
      role,
      name: nameOf(id, extra?.label, extra?.fallback),
      ...(typeof extra?.nameFull === 'string' && extra.nameFull !== '' ? { nameFull: extra.nameFull } : {}),
      ...(typeof header.agentPreset === 'string' && header.agentPreset !== '' ? { agentPreset: header.agentPreset } : {}),
      ...(typeof header.parentSession === 'string' && header.parentSession !== '' ? { parentId: header.parentSession } : {}),
      ...(extra?.memberId !== undefined ? { memberId: extra.memberId } : {}),
      ...(extra?.route !== undefined ? { route: extra.route } : {}),
      ...(identity?.mode !== undefined ? { mode: identity.mode } : {}),
      status: session === undefined ? 'offline' : (summary.openTurn ? 'running' : 'idle'),
      ...(typeof summary.model === 'string' && summary.model !== '' ? { model: summary.model } : {}),
      ...(typeof summary.reasoningEffort === 'string' && summary.reasoningEffort !== '' ? { effort: summary.reasoningEffort } : {}),
      used,
      window,
      children: [],
    }
  }

  /** Depth-first order of the descendants of one member, nesting by `parentId`. */
  function childrenOfMember(memberId) {
    const found = descendants.get(memberId) ?? []
    const nodes = found.map((id) => {
      const entry = entryFromAncestors(id)
      return nodeOf(id, 'sub', {
        label: shortChildNameOf(id, entry),
        nameFull: childFullNameOf(id, entry),
      })
    })
    const byId = new Map(nodes.map((node) => [node.id, node]))
    const top = []
    for (const node of nodes) {
      const parent = node.parentId !== undefined ? byId.get(node.parentId) : undefined
      if (parent !== undefined) parent.children.push(node)
      else top.push(node)
    }
    const sort = (list) => {
      list.sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) || a.name.localeCompare(b.name))
      for (const node of list) sort(node.children)
    }
    sort(top)
    return top
  }

  const roster = rooms.map((room) => {
    const leader = nodeOf(room.leader ?? '', 'leader')
    // The lead row keeps the real Session title, only clipped for the row.
    leader.nameFull = leader.name
    leader.name = clip(leader.name, 18)
    const memberLabels = typeof room.leader === 'string' ? catalogEntriesOf(room.leader) : new Map()
    // Registry order is the room's own order (插件一 → 插件二 → 编队界面);
    // re-sorting by name would put 编队界面 before 插件一 at some locales.
    const members = room.members.map((member) => {
      const entry = memberLabels.get(member.sessionId)
      const node = nodeOf(member.sessionId, 'member', {
        memberId: member.id,
        route: member.route,
        label: entry?.label,
        fallback: member.id,
      })
      node.memberId = member.id
      node.nameFull = entry?.label ?? entry?.name ?? member.id
      node.children = childrenOfMember(member.sessionId)
      return node
    })
    return {
      roomId: room.roomId,
      ...(room.root !== undefined ? { root: room.root } : {}),
      leader,
      members,
    }
  })

  return {
    ok: true,
    scope: 'rooms',
    generatedAt: Date.now(),
    rooms: roster,
    warnings,
  }
}

// -------------------------------------------------------------------- route

/** One request on `/api/fleet-ui/graph`. */
async function handleRequest(ctx, request) {
  try {
    if (request.method !== 'POST') {
      return json(405, { ok: false, error: { code: 'fleet-ui/method', message: '只支持 POST' } })
    }
    const parsed = await readJsonBody(request)
    if (parsed.problem !== undefined) {
      const status = parsed.problem === 'too-large' ? 413 : 400
      return json(status, { ok: false, error: { code: `fleet-ui/${parsed.problem}`, message: '请求体必须是不超过 64KB 的 JSON 对象' } })
    }
    if (parsed.body?.scope === 'rooms') {
      const roster = await buildRoomsPayload(ctx)
      return json(roster.ok === true ? 200 : 400, roster)
    }
    const payload = await buildGraph(ctx, parsed.body ?? {})
    return json(payload.ok === true ? 200 : 400, payload)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-xw-fleet] 路由失败：${messageOf(error)}`)
    return json(500, { ok: false, error: { code: 'fleet-ui/internal', message: messageOf(error) } })
  }
}

/** One request on `/api/fleet-ui/reports` — a read-only view of the report inbox. */
async function handleReports(ctx, request) {
  try {
    if (request.method !== 'GET' && request.method !== 'POST') {
      return json(405, { ok: false, error: { code: 'fleet-ui/method', message: '只支持 GET 与 POST' } })
    }
    let full = false
    if (request.method === 'GET') {
      const url = new URL(request.url, 'http://dsh.invalid')
      full = url.searchParams.get('full') === '1'
    } else {
      const parsed = await readJsonBody(request)
      if (parsed.problem !== undefined) {
        return json(parsed.problem === 'too-large' ? 413 : 400, { ok: false, error: { code: `fleet-ui/${parsed.problem}`, message: '请求体必须是 JSON 对象' } })
      }
      full = parsed.body?.full === true
    }
    const loaded = await loadReports()
    const reports = loaded.entries.map((entry) => ({
      key: entry.key,
      leaderId: entry.leaderId,
      at: entry.at,
      kind: entry.kind,
      room: entry.room,
      from: entry.from,
      session: entry.session,
      files: entry.files,
      text: full ? entry.text : entry.preview,
      textTruncated: entry.textTruncated,
      chars: entry.chars,
    }))
    return json(200, {
      ok: true,
      generatedAt: Date.now(),
      total: reports.length,
      reports,
      summary: loaded.summary,
      warnings: loaded.warnings,
    })
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-xw-fleet] 回报路由失败：${messageOf(error)}`)
    return json(500, { ok: false, error: { code: 'fleet-ui/reports', message: messageOf(error) } })
  }
}

/** One request on `/api/fleet-ui/action` — the plugin's only write. */
async function handleAction(ctx, request) {
  try {
    if (request.method !== 'POST') {
      return json(405, { ok: false, error: { code: 'fleet-ui/method', message: '只支持 POST' } })
    }
    const parsed = await readJsonBody(request)
    if (parsed.problem !== undefined) {
      const status = parsed.problem === 'too-large' ? 413 : 400
      return json(status, { ok: false, error: { code: `fleet-ui/${parsed.problem}`, message: '请求体必须是不超过 64KB 的 JSON 对象' } })
    }
    const body = parsed.body ?? {}
    const action = optionalString(body.action)
    if (action !== 'set-permission') {
      return json(400, { ok: false, error: { code: 'fleet-ui/action', message: `未知操作：${action ?? '(空)'}` } })
    }
    const sessionId = optionalString(body.sessionId)
    const preset = optionalString(body.preset)
    if (sessionId === undefined || preset === undefined) {
      return json(400, { ok: false, error: { code: 'fleet-ui/params', message: 'set-permission 需要 sessionId 与 preset' } })
    }
    const presets = safeGet(ctx, 'permissionPresets')
    if (presets === undefined || typeof presets.set !== 'function') {
      return json(503, { ok: false, error: { code: 'fleet-ui/unavailable', message: '这一层没有 permissionPresets' } })
    }
    const catalog = readPermissionCatalog(ctx, [])
    const known = normalizePresetName(preset, catalog.options)
    if (known === undefined || known === 'custom') {
      return json(400, { ok: false, error: { code: 'fleet-ui/preset', message: `未知权限档：${preset}` } })
    }
    const agents = safeGet(ctx, 'agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (agent === undefined || agent.session === undefined) {
      // Flipping a switch never justifies resuming somebody else's session.
      return json(409, {
        ok: false,
        error: { code: 'fleet-ui/agent-offline', message: `会话 ${shortId(sessionId)} 不在线，切不了权限档（不会替你 resume）` },
      })
    }
    try {
      presets.set(agent.session, known)
    } catch (error) {
      return json(400, { ok: false, error: { code: 'fleet-ui/preset-set', message: messageOf(error) } })
    }
    return json(200, { ok: true, sessionId, preset: known, current: currentPresetOf(ctx, agent.session) ?? known })
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-xw-fleet] 动作路由失败：${messageOf(error)}`)
    return json(500, { ok: false, error: { code: 'fleet-ui/action', message: messageOf(error) } })
  }
}

/**
 * Mount the Fetch routes.
 *
 * `connection` is an optional injection: without it there is no browser face, and
 * that must not take the plugin down or disturb the profiles that composed it.
 * @param {object} ctx - Host plugin context.
 */
export function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    try {
      const registerOne = (path, methods, handler) => {
        const dispose = scope.connection.fetch.register({
          path,
          methods,
          requestBody: 'buffered',
          fetch: (request) => handler(scope, request),
        })
        return () => {
          try {
            const settled = dispose?.()
            if (settled !== null && typeof settled?.catch === 'function') settled.catch(() => {})
          } catch (error) {
            scope.logger?.warn?.(`[dsh-xw-fleet] 路由卸载失败：${messageOf(error)}`)
          }
        }
      }
      const register = () => [
        registerOne(ROUTE_PATH, ['POST'], handleRequest),
        registerOne(REPORTS_ROUTE, ['GET', 'POST'], handleReports),
        registerOne(ACTION_ROUTE, ['POST'], handleAction),
      ]
      if (typeof scope.effect === 'function') scope.effect(register, 'dsh-xw-fleet: Fetch routes')
      else register()
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-xw-fleet] 路由挂载失败：${messageOf(error)}`)
    }
  })
}
