/**
 * Room model for dsh-agent-org.
 *
 * A ROOM is one project or one task. Its MEMBERS are peers, not subagents: each
 * member is an ordinary top-level DSH Session with its own working directory and
 * its own model, listed in the sidebar and openable by the user at any time. A
 * coordinator is not a layer above them — it is simply one more member (or the
 * room has none and one of the members carries that job).
 *
 * That shape is what the kernel already supports: `ctx.agents.create()` honours
 * `meta.cwd` verbatim instead of deriving it from a parent, and a session with no
 * `origin`, no `parentSession` and no `parentAgent` is a runtime root — visible in
 * `session.list` and promptable by the UI. The in-process SUBAGENT transport is the
 * one place where a working directory cannot be chosen, so members must not be
 * created through it.
 *
 * Everything here is pure: parsing and resolution, no kernel calls. Keeping it that
 * way is what lets the offline suite cover every rejection message a hand-written
 * room table can produce.
 *
 * @module dsh-agent-org/rooms
 */

/** Fields a room may carry. */
const ROOM_FIELDS = ['id', 'name', 'description', 'root', 'coordinator', 'host', 'preset']

/** Fields a room member may carry. */
const MEMBER_FIELDS = ['id', 'name', 'description', 'dir', 'provider', 'model', 'reasoningEffort', 'maxTokens', 'approval', 'permission', 'preset', 'providerName', 'persona', 'brief']

/** Upper bound on discussion rounds one room may configure. */
export const MAX_ROOM_ROUNDS = 20

/** Upper bound on members per room, mirroring the Agent Teams roster ceiling. */
export const MAX_ROOM_MEMBERS = 16

/**
 * A member of a room.
 * @typedef {object} RoomMember
 * @property {string} id - stable member id, unique inside the room.
 * @property {string} [name] - display label.
 * @property {string} [description] - one line stating what this member owns.
 * @property {string} [dir] - working directory relative to the room root; defaults to `id`.
 * @property {string} [provider] - LLM provider route for this member.
 * @property {string} [model] - model id for this member.
 * @property {string} [reasoningEffort] - adapter-owned effort id.
 * @property {number} [maxTokens] - output-token cap.
 * @property {string} [approval] - approval policy for this member's session: `ask` (default) or `never`.
 * @property {string} [permission] - permission preset applied through `permissionPresets.set`:
 *   `auto` (Full access + per-call model review), `read-only`, `workspace-write`, `danger-full-access`,
 *   or any other preset the deployment configures.
 * @property {string} [providerName] - reserved for forward compatibility; members are always sessions.
 * @property {string} [preset] - agent preset (mode) this member runs under: `standard`, `ptc`, `minimal`,
 *   `cordis` or any preset the deployment declares. Omitted = inherit the dispatcher's mode. A member's
 *   own subagents inherit THIS mode automatically.
 * @property {string} [persona] - reserved; a session's persona comes from its preset.
 * @property {string} [brief] - the first message delivered to this member's session.
 */

/**
 * One room.
 * @typedef {object} Room
 * @property {string} id - stable room id.
 * @property {string} [name] - display label.
 * @property {string} [description] - one line stating what this room is for.
 * @property {string} [root] - absolute room root directory, or a path relative to the workspace.
 * @property {string} [coordinator] - member id that aggregates; must name a member.
 * @property {string} [host] - who speaks last in every round and wraps the discussion up: a member id,
 *   or `"leader"` for the session that created the room (the default when absent).
 * @property {number} [rounds] - maximum discussion rounds (1..MAX_ROOM_ROUNDS); absent means one round.
 * @property {string} [preset] - default agent preset (mode) for members that name none.
 * @property {RoomMember[]} members - the peers in this room.
 */

/**
 * Reject a value that cannot be used as an identifier.
 * @param value - candidate id.
 * @returns whether it is usable.
 */
function isUsableId(value) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
}

/**
 * Read an optional non-empty string.
 * @param entry - source object.
 * @param field - field name.
 * @param at - diagnostic prefix.
 * @returns the trimmed value, or undefined.
 */
function optionalString(entry, field, at) {
  const value = entry[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${at}: \`${field}\` must be a string`)
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * Read an optional positive whole number.
 * @param entry - source object.
 * @param field - field name.
 * @param at - diagnostic prefix.
 * @returns the number, or undefined.
 */
function optionalPositiveInteger(entry, field, at) {
  const value = entry[field]
  if (value === undefined || value === null || value === '') return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${at}: \`${field}\` must be a positive whole number`)
  }
  return parsed
}

/**
 * Parse one room member.
 * @param entry - raw member entry.
 * @param index - its position, for diagnostics.
 * @param roomId - owning room id, for diagnostics.
 * @returns the parsed member.
 */
function parseMember(entry, index, roomId) {
  const at = `room "${roomId}" member[${String(index)}]`
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error(`${at}: each member must be a JSON object`)
  }
  const id = optionalString(entry, 'id', at)
  if (id === undefined) throw new Error(`${at}: \`id\` is required`)
  if (!isUsableId(id)) {
    throw new Error(`${at} ("${id}"): \`id\` may use only letters, digits, dot, underscore and dash, and must start with a letter or digit`)
  }
  const member = { id }
  for (const field of MEMBER_FIELDS) {
    if (field === 'id') continue
    if (field === 'maxTokens') {
      const value = optionalPositiveInteger(entry, field, at)
      if (value !== undefined) member[field] = value
      continue
    }
    const value = optionalString(entry, field, at)
    if (value !== undefined) member[field] = value
  }
  if ((member.provider === undefined) !== (member.model === undefined)) {
    throw new Error(`${at}: \`provider\` and \`model\` must be supplied together`)
  }
  if (member.approval !== undefined && member.approval !== 'ask' && member.approval !== 'never') {
    throw new Error(`${at}: \`approval\` must be "ask" or "never"`)
  }
  if (member.dir !== undefined && (member.dir.startsWith('/') || /^[A-Za-z]:/.test(member.dir) || member.dir.includes('..'))) {
    throw new Error(`${at}: \`dir\` must be a relative path inside the room root (no leading separator, no drive letter, no "..")`)
  }
  return member
}

/**
 * Parse one room.
 * @param entry - raw room entry.
 * @param index - its position, for diagnostics.
 * @returns the parsed room.
 */
function parseRoom(entry, index) {
  const at = `room[${String(index)}]`
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error(`${at}: each room must be a JSON object`)
  }
  const id = optionalString(entry, 'id', at)
  if (id === undefined) throw new Error(`${at}: \`id\` is required`)
  if (!isUsableId(id)) {
    throw new Error(`${at} ("${id}"): \`id\` may use only letters, digits, dot, underscore and dash, and must start with a letter or digit`)
  }
  const room = { id }
  for (const field of ROOM_FIELDS) {
    if (field === 'id') continue
    const value = optionalString(entry, field, at)
    if (value !== undefined) room[field] = value
  }

  const rawMembers = entry.members
  if (rawMembers === undefined || rawMembers === null) {
    throw new Error(`${at} ("${id}"): \`members\` is required — a room with no members cannot run anything`)
  }
  if (!Array.isArray(rawMembers)) throw new Error(`${at} ("${id}"): \`members\` must be an array`)
  if (rawMembers.length === 0) throw new Error(`${at} ("${id}"): \`members\` must name at least one member`)
  if (rawMembers.length > MAX_ROOM_MEMBERS) {
    throw new Error(`${at} ("${id}"): a room holds at most ${String(MAX_ROOM_MEMBERS)} members, got ${String(rawMembers.length)}`)
  }
  room.members = rawMembers.map((raw, memberIndex) => parseMember(raw, memberIndex, id))

  const seen = new Set()
  for (const member of room.members) {
    const key = member.id.toLowerCase()
    if (seen.has(key)) throw new Error(`${at} ("${id}"): declares member "${member.id}" more than once`)
    seen.add(key)
  }

  if (room.coordinator !== undefined) {
    const coordinators = room.members.filter((member) => member.id.toLowerCase() === room.coordinator.toLowerCase())
    if (coordinators.length !== 1) {
      throw new Error(`${at} ("${id}"): \`coordinator\` must name exactly one member; "${room.coordinator}" matches ${String(coordinators.length)}`)
    }
  }

  // How many discussion rounds the room runs before the host wraps up. Absent means
  // one round: a single pass through the members is the least surprising default.
  const rounds = optionalPositiveInteger(entry, 'rounds', at)
  if (rounds !== undefined) {
    if (rounds > MAX_ROOM_ROUNDS) {
      throw new Error(`${at} ("${id}"): \`rounds\` must be at most ${String(MAX_ROOM_ROUNDS)}`)
    }
    room.rounds = rounds
  }

  // Who speaks last and wraps the room up. `leader` (or an absent value) means the
  // session that created the room — the model the user talks to at the end; naming a
  // member makes that member the host and keeps it last in every round.
  if (room.host !== undefined) {
    if (room.host.toLowerCase() === 'leader') {
      room.host = 'leader'
    } else {
      const hosts = room.members.filter((member) => member.id.toLowerCase() === room.host.toLowerCase()
        || (member.name !== undefined && member.name.toLowerCase() === room.host.toLowerCase()))
      if (hosts.length !== 1) {
        throw new Error(`${at} ("${id}"): \`host\` must name exactly one member (or "leader"); `
          + `"${room.host}" matches ${String(hosts.length)}`)
      }
      room.host = hosts[0].id
    }
  }

  return room
}

/**
 * Parse the configured room table.
 *
 * An absent or empty table is not an error: a deployment may use roles only.
 * @param raw - the configured `rooms` value.
 * @returns the rooms, in table order.
 * @throws when the text is not JSON or a room violates the shape.
 */
export function parseRooms(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`agent-org: the room table is not valid JSON (${error instanceof Error ? error.message : String(error)})`)
  }
  if (!Array.isArray(parsed)) throw new Error('agent-org: the room table must be a JSON array of room objects')
  const rooms = parsed.map((entry, index) => parseRoom(entry, index))
  const seen = new Set()
  for (const room of rooms) {
    const key = room.id.toLowerCase()
    if (seen.has(key)) throw new Error(`agent-org: the room table declares "${room.id}" more than once`)
    seen.add(key)
  }
  return rooms
}

/** Serialize rooms back into the configured shape. */
export function serializeRooms(rooms) {
  return JSON.stringify(rooms, null, 2)
}

/**
 * Resolve a room by id or display name, case-insensitively.
 * @param rooms - the parsed table.
 * @param requested - the name supplied by a caller.
 * @returns the room, or undefined.
 */
export function resolveRoom(rooms, requested) {
  const wanted = requested.trim().toLowerCase()
  const byId = rooms.filter((room) => room.id.toLowerCase() === wanted)
  if (byId.length === 1) return byId[0]
  const byName = rooms.filter((room) => room.name !== undefined && room.name.toLowerCase() === wanted)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) {
    throw new Error(`agent-org: room name "${requested}" is ambiguous — it matches ids ${byName.map((room) => `"${room.id}"`).join(', ')}`)
  }
  return undefined
}

/**
 * The working directory a member runs in.
 *
 * `dir` names a folder inside the room root; a member that names no `dir` owns the
 * folder named after itself. The result is expected to be joined onto the resolved
 * root by the caller, so this stays a pure string operation.
 * @param member - the member.
 * @returns the relative directory, using forward slashes.
 */
export function memberDirectory(member) {
  return (member.dir ?? member.id).replace(/\\/g, '/')
}

/**
 * The stable session id for a room member.
 *
 * Deterministic so that re-running `create_room` adopts the same sessions instead
 * of spawning a second set. The kernel refuses to adopt a session under a different
 * cwd, which is exactly the guard that keeps a stale room table from silently
 * relocating existing work.
 * @param room - owning room.
 * @param member - the member.
 * @returns the session id.
 */
export function memberSessionId(room, member) {
  return `session-org-${room.id}-${member.id}`
}

/** One-line rendering of a member, used by the room listing tool. */
export function describeMember(member) {
  const route = member.provider !== undefined && member.model !== undefined
    ? `${member.provider}/${member.model}`
    : 'inherits the deployment route'
  const label = member.name !== undefined ? `${member.id} (${member.name})` : member.id
  const dir = memberDirectory(member)
  const brief = member.brief === undefined ? '' : '; has brief'
  return `${label} → ${dir}/ — ${route}${brief}`
}
