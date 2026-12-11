/**
 * dsh-fleet-ui — pure cockpit logic: the report inbox and the permission presets.
 *
 * Both features read data the Host owns and the browser must not invent:
 *
 *   1. the report inbox (`agent-org-reports.json`, written by dsh-agent-org and
 *      drained by the leader's `collect_reports` tool) — read-only here, because
 *      clearing is the leader's business, not a viewer's;
 *   2. the deployment's permission presets (`permissionPresets.catalog()`), which
 *      a detail panel offers and `permissionPresets.set()` applies.
 *
 * Everything in this file is deterministic and free of filesystem access, so the
 * badge counts, the previews and the preset normalization are exercised by
 * `node test/cockpit.test.mjs` without booting a Harness.
 *
 * @module dsh-fleet-ui/lib/cockpit
 */

/** File name of the report inbox inside the DSH home directory. */
export const REPORTS_FILE = 'agent-org-reports.json'

/** Character budget of one report preview. */
export const PREVIEW_LIMIT = 160

/** Report kinds the fleet UI colours; anything else falls back to neutral. */
export const REPORT_KINDS = ['done', 'blocked', 'ask']

/** The preset name the permission service returns when no preset matches. */
export const CUSTOM_PRESET = 'custom'

/** Session ids are opaque strings; this is only a sanity bound. */
const ID_PATTERN = /^[\w.:-]{1,300}$/

/** Collapse whitespace and cut to `limit` characters. */
export function truncatePreview(value, limit = PREVIEW_LIMIT) {
  if (typeof value !== 'string') return { text: '', truncated: false }
  const flat = value.replace(/\s+/g, ' ').trim()
  if (!Number.isFinite(limit) || limit <= 0 || flat.length <= limit) return { text: flat, truncated: false }
  return { text: flat.slice(0, limit), truncated: true }
}

/** Longest full text kept per report; the drawer's "展开全文" reads it. */
export const FULL_TEXT_LIMIT = 4000

/** A normalized report entry. */
function normalizeEntry(leaderId, raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const at = Number.isFinite(raw.at) ? raw.at : 0
  const kind = typeof raw.kind === 'string' && raw.kind !== '' ? raw.kind : 'done'
  const room = typeof raw.room === 'string' ? raw.room : ''
  const from = typeof raw.from === 'string' ? raw.from : ''
  const session = typeof raw.session === 'string' && ID_PATTERN.test(raw.session) ? raw.session : ''
  const files = Array.isArray(raw.files) ? raw.files.filter((item) => typeof item === 'string' && item !== '') : []
  const full = truncatePreview(raw.text, FULL_TEXT_LIMIT)
  const preview = truncatePreview(raw.text, PREVIEW_LIMIT)
  if (room === '' && from === '' && session === '') return undefined
  return {
    leaderId,
    at,
    kind,
    room,
    from,
    session,
    files,
    // `text` keeps the whole (bounded) message for the drawer; `preview` is what a
    // badge tooltip or the aggregate shows.
    text: full.text,
    preview: preview.text,
    textTruncated: full.truncated,
    chars: typeof raw.text === 'string' ? raw.text.length : 0,
    // One stable key for the drawer list, independent of array position.
    key: `${leaderId}\u0000${String(at)}\u0000${room}\u0000${from}\u0000${String(raw.text ?? '').length}`,
  }
}

/**
 * Normalize the whole inbox document.
 *
 * A missing, corrupt, or partly malformed document yields whatever survived —
 * the viewer must never break the panel because another plugin is mid-write.
 * @param {unknown} doc - parsed `agent-org-reports.json`.
 * @returns {{ entries: object[], warnings: string[], leaders: number }} entries
 * newest-first, human-readable warnings, and how many leader buckets were read.
 */
export function normalizeReports(doc) {
  const entries = []
  const warnings = []
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { entries, warnings: ['回报收件箱格式无效'], leaders: 0 }
  }
  let leaders = 0
  for (const [leaderId, bucket] of Object.entries(doc)) {
    if (!ID_PATTERN.test(leaderId)) {
      warnings.push(`收件箱里有非法会话键：${leaderId.slice(0, 40)}`)
      continue
    }
    if (!Array.isArray(bucket)) {
      warnings.push(`收件箱里 ${leaderId.slice(0, 24)}… 下不是数组，已跳过`)
      continue
    }
    leaders += 1
    for (const raw of bucket) {
      const entry = normalizeEntry(leaderId, raw)
      if (entry === undefined) continue
      entries.push(entry)
    }
  }
  entries.sort((a, b) => b.at - a.at)
  return { entries, warnings, leaders }
}

/**
 * Aggregate entries per agent.
 *
 * The fleet draws two kinds of node key: a Session id (every node has one) and a
 * `room + from` pair (what the report itself carries). Both indexes are returned
 * so the browser can match whichever it has.
 * @param {object[]} entries - normalized entries.
 * @returns {{ total: number, bySession: Record<string, object>, byMember: Record<string, object> }}
 * per-key `{ count, kind, at, textPreview, textTruncated, room, from, session }`.
 */
export function aggregateReports(entries) {
  const bySession = Object.create(null)
  const byMember = Object.create(null)
  const bump = (index, key, entry) => {
    let row = index[key]
    if (row === undefined) {
      row = {
        count: 0,
        kind: entry.kind,
        at: entry.at,
        textPreview: entry.preview,
        textTruncated: entry.textTruncated,
        room: entry.room,
        from: entry.from,
        session: entry.session,
      }
      index[key] = row
    }
    row.count += 1
    // Entries arrive newest-first, so the first one seen is the newest.
    if (entry.at > row.at) {
      row.kind = entry.kind
      row.at = entry.at
      row.textPreview = entry.preview
      row.textTruncated = entry.textTruncated
    }
  }
  for (const entry of entries ?? []) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.session === 'string' && entry.session !== '') bump(bySession, entry.session, entry)
    if (typeof entry.room === 'string' && entry.room !== '') {
      bump(byMember, `${entry.room}\u0000${String(entry.from ?? '')}`, entry)
    }
  }
  return { total: Array.isArray(entries) ? entries.length : 0, bySession, byMember }
}

/** The count/kind a node card should show, from either index. */
export function badgeFor(summary, sessionId, roomId, memberId) {
  const bySession = summary?.bySession ?? {}
  const byMember = summary?.byMember ?? {}
  const direct = typeof sessionId === 'string' ? bySession[sessionId] : undefined
  if (direct !== undefined) return { count: direct.count, kind: direct.kind, at: direct.at }
  if (typeof roomId === 'string' && roomId !== '') {
    const key = `${roomId}\u0000${String(memberId ?? '')}`
    const byRoom = byMember[key]
    if (byRoom !== undefined) return { count: byRoom.count, kind: byRoom.kind, at: byRoom.at }
    // A report whose `from` did not match the registry id still belongs to the room.
    for (const [composite, row] of Object.entries(byMember)) {
      if (!composite.startsWith(`${roomId}\u0000`)) continue
      if (memberId !== undefined && row.from !== memberId) continue
      return { count: row.count, kind: row.kind, at: row.at }
    }
  }
  return { count: 0, kind: undefined, at: 0 }
}

/**
 * The preset names a detail panel may offer.
 * @param {unknown} catalog - `permissionPresets.catalog()`.
 * @returns {{ options: Array<{ value: string, name: string, description?: string }>, defaultPreset: string }}
 * options in contribution order; `custom` is deliberately not selectable.
 */
export function normalizeCatalog(catalog) {
  const options = []
  const seen = new Set()
  for (const option of Array.isArray(catalog?.options) ? catalog.options : []) {
    if (option === null || typeof option !== 'object') continue
    const value = typeof option.value === 'string' ? option.value : ''
    if (value === '' || value === CUSTOM_PRESET || seen.has(value)) continue
    seen.add(value)
    const row = { value, name: typeof option.name === 'string' && option.name !== '' ? option.name : value }
    if (typeof option.description === 'string' && option.description !== '') row.description = option.description
    options.push(row)
  }
  const defaultPreset = typeof catalog?.defaultPreset === 'string' ? catalog.defaultPreset : ''
  return { options, defaultPreset }
}

/**
 * Normalize one preset name against the catalog.
 *
 * The permission service reports `custom` when no preset matches the current
 * knob bundle, and `undefined` for an agent that is not live — both have to stay
 * distinguishable from a real preset name.
 * @param {unknown} value - a name coming from the Host.
 * @param {object[]} options - normalized catalog options.
 * @returns {string|undefined} the value when it is a known preset or `custom`.
 */
export function normalizePresetName(value, options) {
  if (typeof value !== 'string' || value === '') return undefined
  if (value === CUSTOM_PRESET) return CUSTOM_PRESET
  return options.some((option) => option.value === value) ? value : undefined
}

/** Human label for a preset name, falling back to the raw value. */
export function presetLabel(name, options) {
  if (name === CUSTOM_PRESET) return '自定义'
  const option = (options ?? []).find((candidate) => candidate.value === name)
  return option?.name ?? name ?? ''
}

/** Split a report list into "everything" and per-room groups for display. */
export function groupReports(entries) {
  const groups = new Map()
  for (const entry of entries ?? []) {
    const key = entry.room === '' ? '(无房间)' : entry.room
    const list = groups.get(key)
    if (list === undefined) groups.set(key, [entry])
    else list.push(entry)
  }
  return [...groups.entries()].map(([room, items]) => ({ room, items }))
}
