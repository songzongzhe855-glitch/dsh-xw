/**
 * dsh-agent-org — rooms of peer agent SESSIONS for DeepSeek Harness.
 *
 * What this does NOT do: give a subagent a different model. DSH already offers
 * that (Settings -> Plugins -> Subagent -> "Allow agents to choose models for
 * Subagents"), so this plugin does not duplicate it.
 *
 * What the kernel has no concept of is a project made of PEERS: several
 * independent sessions, each owning its own folder and its own model, all visible
 * in the sidebar and enterable by the user at any time, with no hierarchy between
 * them. A coordinator is not a layer above them — it is one more member.
 *
 * Why members are SESSIONS and not subagents, the single most important fact in
 * this file: the in-process subagent transports copy the parent session's `cwd`
 * verbatim (`childSessionMeta()`), so a SUBAGENT can never own another folder. A
 * top-level SESSION can — `ctx.agents.create()` honours `meta.cwd` and does not
 * derive it from a parent. Folder scoping therefore belongs to sessions.
 *
 * PEER MESSAGING: current DSH builds authorize `send_message` by subagent TREE,
 * not by parent/child adjacency: any resident member delivers to any other member
 * of the same tree by the name `list_agents` shows. Native room members therefore
 * talk to each other directly, with no dispatcher relay, and the member brief says
 * so. The legacy `sessions` mode predates that: its members are separate ROOT
 * trees, the kernel refuses cross-tree delivery, so those members can only report
 * through the dispatcher.
 *
 * @module dsh-agent-org
 */

import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path'
import { ModelLeaseBusyError, ModelLeaseRegistry, nestedLeaseDecision, parseProviderList, providerLeaseScope } from './model-lease.js'
import {
  MAX_ROOM_ROUNDS,
  memberDirectory,
  memberSessionId,
  parseRooms,
  resolveRoom,
  serializeRooms,
} from './rooms.js'

export { memberDirectory, memberSessionId, parseRooms, resolveRoom, serializeRooms }

export const name = 'agent-org'

/**
 * Services this plugin needs. `agents` is the Agent factory that creates member
 * sessions; `tools` is the model-facing registry. Nothing here touches
 * `ctx.subagents` — that is the official delegation surface's job.
 */
export const inject = ['agents', 'tools']

/**
 * Whether the resolved schemastery can mark a Config field live-editable.
 *
 * `dsh-settings` projects volatile fields and nothing else, so a field that is not
 * volatile never appears in the settings form. The copy the kernel loads has
 * `.volatile()`; an older copy resolved beside a workspace checkout does not, and
 * calling it would throw while this module is evaluated. Probe once, degrade to a
 * plain (restart-to-apply) field, and warn from `apply`.
 */
const LIVE_CAPABLE = typeof z.boolean().volatile === 'function'

/** Mark one Config field live-editable, where the schema library allows it. */
function live(schema) {
  return LIVE_CAPABLE ? schema.volatile() : schema
}

/**
 * The well-known key cosmokit puts on a live config reference.
 *
 * `.volatile()` puts a stable reference in the applied config rather than the
 * value; the reference answers the current snapshot through `get()`.
 */
const VOLATILE_REF = Symbol.for('cosmokit.volatile.write')

/** Whether a config value is a live reference rather than a plain snapshot. */
function isLive(value) {
  return typeof value === 'object' && value !== null && VOLATILE_REF in value
}

/**
 * Read one applied-config field.
 *
 * The field is a live reference when `Config` declared it volatile, and a plain
 * value when the config arrived without schema resolution. Reading a live
 * reference directly would hand every type guard an object and silently fall
 * through to the defaults, so both shapes funnel through here.
 */
function readField(config, key) {
  const value = config?.[key]
  return isLive(value) && typeof value.get === 'function' ? value.get() : value
}

/** One error message from an unknown catch value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Where resolved room identities persist across process restarts.
 *
 * The inline member list a model supplies is deliberately never written into the
 * plugin config, so without this sidecar every room's member-id resolution dies with
 * the process: after a restart `send_task("theta")` could no longer find the session
 * that `create_room` had handed out, and the caller would have to remember raw
 * session ids. `DSH_PROFILE_DIR` scopes the file to this profile.
 */
function registryPath() {
  const profile = process.env.DSH_PROFILE_DIR
  const base = typeof profile === 'string' && profile.length > 0 ? profile : join(homedir(), '.dsh')
  return join(base, 'agent-org-rooms.json')
}

/**
 * The room table, as a JSON string.
 *
 * A string rather than a nested schema because the settings form renders one
 * control per field: a string becomes a textarea a user can paste a whole table
 * into. `parseRooms` owns validation and names every offending entry and field.
 */
export const Config = z.object({
  rooms: live(z.string().default('[]')).description(
    'Room table as a JSON array. A room is a project whose members are peer SESSIONS, each with its own '
    + 'folder and model. Each entry: id (required), name, description, root, coordinator, host (member id or '
    + '"leader"; default leader), rounds (max discussion rounds, default 1), members[] '
    + '(member: id required, name, dir, provider, model, reasoningEffort, maxTokens, approval, permission, brief).',
  ),
  groupRooms: live(z.boolean().default(false)).description(
    'Create one Workspace per room and attach its members. Default OFF: the sidebar workspace navigation '
    + 'does not list sessions created by a plugin, so a group row renders empty and only adds clutter. With it '
    + 'off, room membership is carried by the session title prefix, the room colour mark and list_rooms instead.',
  ),
  leaseEnabled: live(z.boolean().default(true)).description(
    'Serialize explicit subagent dispatches per model-provider KEY: while one leader\'s subagent runs, another '
    + 'leader dispatching on the same key waits in FIFO order instead of starting a second conversation that would '
    + 'throw away the first one\'s context cache. The lease is released when the child reaches idle.',
  ),
  leaseScope: live(z.string().default('provider')).description(
    'Lease key granularity: "provider" (one API key serves one provider, default) or "route" (provider/model).',
  ),
  leaseWaitTimeoutMs: live(z.number().min(0).default(600000)).description(
    'How long one waiting leader may queue for a busy model key before the dispatch fails (default 10 minutes).',
  ),
  leaseInheritProviders: live(z.string().default('[]')).description(
    'Providers whose key a DESCENDANT session may reuse while an ancestor holds it, as a JSON array '
    + '(e.g. ["workbuddy"]) or a comma-separated list; "*" allows every provider. Empty (default) keeps strict '
    + 'serialization: a nested dispatch on a key its ancestor holds is refused immediately instead of queueing '
    + 'into a two-layer deadlock. Inheritance raises concurrency on that one key, so cache hits can drop and '
    + 'rate limits bite harder; enable it per provider on purpose.',
  ),
  leaseConcurrentProviders: live(z.string().default('[]')).description(
    'Providers the user explicitly opts into DIFFERENT-MODEL concurrency, as a JSON array or comma list '
    + '(["workbuddy"]; "*" allows every provider). For a listed provider the lease becomes provider/model: '
    + 'different models of that provider may run at once, while the SAME model still queues. Every other '
    + 'provider stays locked at provider level. Default [] locks all subagent dispatch to one key at a time.',
  ),
  leaseExemptProviders: live(z.string().default('["deepseek-account"]')).description(
    'Providers that need no lease at all, as a JSON array or comma list. deepseek-account is exempt by default: '
    + 'its models are accounted separately, so several of them may run at the same time without throwing away the '
    + 'official account context. "*" exempts every provider.',
  ),
  leaseExemptModels: live(z.string().default('[]')).description(
    'Provider/model pairs that may run CONCURRENTLY even though their provider is leased, as a JSON array of '
    + '"provider/model" entries or a comma list (e.g. ["workbuddy/hy4flash-free"]). Use this for a free model whose '
    + 'context cache does not matter: the same model may then run several tasks at once. "*" exempts every model.',
  ),
  followOfficialSubagentModels: live(z.boolean().default(true)).description(
    'Keep every Session\'s subagent model allowlist in sync with the official Settings -> Subagent -> model '
    + 'selection. Before each subagent dispatch (and when a top-level Session starts) a stale session allowlist '
    + 'is replaced with the current official selection, so models added or removed in Settings apply to running '
    + 'Sessions without restarting them. Turn this off to manage the list by hand with subagent_policy.',
  ),
})

/**
 * The harness's supported JSON Schema subset, checked before registration.
 *
 * A faithful re-implementation of `assertSupportedJsonSchema`
 * (`@deepseek-ai/dsh-tools/lib/types/json-schema.js`) over the shape this plugin
 * emits. It exists because the offline suite cannot reach the real registry, and a
 * violation here is not cosmetic: a schema the provider cannot compile fails EVERY
 * model request in EVERY session with `INVALID_REQUEST`, not just the calls that
 * would have used the tool.
 *
 * Two mistakes motivated it, both rejected below:
 *   - `required: true` on a scalar property (it must be an object-level array);
 *   - `additionalProperties` carrying a sub-schema instead of a boolean. The
 *     latter is the one that reached a live profile: it compiles to
 *     `type: null` for the provider, which then rejects every request.
 *
 * @param schema - candidate schema.
 * @param at - diagnostic path.
 * @returns the first violation, or undefined when the subset accepts it.
 */
export function schemaViolation(schema, at = 'schema') {
  const SUPPORTED_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
  const CONSTRAINT_KEYWORDS = ['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']
  const ANNOTATION_KEYWORDS = ['description', 'title', 'default', 'examples']
  const OBJECT_ONLY = ['properties', 'required', 'additionalProperties']

  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return `${at} must be a schema object`

  for (const key of Object.keys(schema)) {
    if (CONSTRAINT_KEYWORDS.includes(key) || ANNOTATION_KEYWORDS.includes(key)) continue
    return `${at}.${key} is not a supported keyword`
  }
  if (schema.description !== undefined && typeof schema.description !== 'string') return `${at}.description must be a string`

  const hasType = Object.hasOwn(schema, 'type')
  const hasOneOf = Object.hasOwn(schema, 'oneOf')
  if (hasType && hasOneOf) return `${at} cannot declare both type and oneOf`
  if (!hasType && !hasOneOf) return `${at} must declare type or oneOf`

  if (hasOneOf) {
    for (const key of [...OBJECT_ONLY, 'items', 'enum', 'const']) {
      if (Object.hasOwn(schema, key)) return `${at}.${key} is not supported beside oneOf`
    }
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length < 2) return `${at}.oneOf must hold at least two schemas`
    for (const [index, child] of schema.oneOf.entries()) {
      const violation = schemaViolation(child, `${at}.oneOf[${String(index)}]`)
      if (violation !== undefined) return violation
    }
    return undefined
  }

  if (typeof schema.type !== 'string' || !SUPPORTED_TYPES.includes(schema.type)) {
    return Array.isArray(schema.type)
      ? `${at}.type must be a single type string`
      : `${at}.type must be one of ${SUPPORTED_TYPES.join('/')} (got ${JSON.stringify(schema.type)})`
  }
  const type = schema.type

  for (const key of OBJECT_ONLY) {
    if (Object.hasOwn(schema, key) && type !== 'object') return `${at}.${key} is not supported on type "${type}"`
  }
  if (Object.hasOwn(schema, 'items') && type !== 'array') return `${at}.items is not supported on type "${type}"`
  if (Object.hasOwn(schema, 'enum') && type === 'object') return `${at}.enum is not supported on type "object"`
  if (Object.hasOwn(schema, 'const') && type === 'object') return `${at}.const is not supported on type "object"`

  if (type === 'object') {
    if (Object.hasOwn(schema, 'required')) {
      if (!Array.isArray(schema.required) || schema.required.some((entry) => typeof entry !== 'string')) {
        return `${at}.required must be an array of strings (a scalar \`required: true\` is not supported)`
      }
    }
    if (Object.hasOwn(schema, 'additionalProperties') && typeof schema.additionalProperties !== 'boolean') {
      return `${at}.additionalProperties must be a boolean — a sub-schema here breaks provider compilation`
    }
    if (Object.hasOwn(schema, 'properties')) {
      if (schema.properties === null || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
        return `${at}.properties must be an object of schemas`
      }
      for (const [key, child] of Object.entries(schema.properties)) {
        const violation = schemaViolation(child, `${at}.properties.${key}`)
        if (violation !== undefined) return violation
      }
    }
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(schema.properties ?? {}, key)) return `${at}.required names "${key}" which is not in properties`
    }
  }

  if (type === 'array' && Object.hasOwn(schema, 'items')) {
    const violation = schemaViolation(schema.items, `${at}.items`)
    if (violation !== undefined) return violation
  }

  return undefined
}

/**
 * Throw when a schema the harness will reject is about to be registered.
 *
 * Failing here is the loud outcome: a bad schema that reaches the registry turns
 * into a provider-side `INVALID_REQUEST` on every request, which reads as "the
 * whole assistant stopped working" rather than as a plugin defect.
 */
function assertSchema(schema, at) {
  const violation = schemaViolation(schema, at)
  if (violation !== undefined) throw new Error(`agent-org: unsupported tool schema: ${violation}`)
}

/**
 * Parse per-member overrides written as delimited pairs.
 *
 * The harness schema subset has no way to declare an object with arbitrary keys
 * (`additionalProperties` must be a boolean), so an override MAP cannot be a tool
 * parameter at all. A delimited string keeps the capability inside the subset.
 * @param raw - the raw argument.
 * @param field - argument name, for diagnostics.
 * @param splitOn - delimiter between the member key and the value.
 * @param separator - delimiter between entries.
 * @returns entries in declaration order.
 */
export function parseOverridePairs(raw, field, splitOn, separator) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) return []
  const pairs = []
  for (const chunk of text.split(separator)) {
    const entry = chunk.trim()
    if (entry.length === 0) continue
    const index = entry.indexOf(splitOn)
    if (index <= 0) {
      throw new Error(`agent-org: \`${field}\` entry ${JSON.stringify(entry)} must read "<member>${splitOn}<value>"`)
    }
    const key = entry.slice(0, index).trim()
    const value = entry.slice(index + splitOn.length).trim()
    if (key.length === 0 || value.length === 0) {
      throw new Error(`agent-org: \`${field}\` entry ${JSON.stringify(entry)} has an empty half`)
    }
    pairs.push([key, value])
  }
  return pairs
}

/** The `create_room` parameter schema. */
const CREATE_ROOM_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['room'],
  properties: {
    room: {
      type: 'string',
      description: 'Room id (or display name). Used as the room identity and as the sidebar title prefix. '
        + 'May be omitted only when the room table defines exactly one room.',
    },
    members: {
      type: 'string',
      description: 'Inline room definition as a JSON array of member objects, e.g. '
        + '\'[{"id":"planner","name":"策划","brief":"..."},{"id":"backend"}]\'. '
        + 'Supplying this defines the room on the spot, so the room table does not have to be filled in first. '
        + 'Member fields: id (required), name, description, dir, provider, model, reasoningEffort, maxTokens, '
        + 'approval (ask|never — never keeps a headless member from stalling on an approval nobody answers), '
        + 'permission (the permission preset handed to permissionPresets.set before the first turn: `auto` = Full '
        + 'access with a per-call model review, or read-only / workspace-write / danger-full-access), '
        + 'preset (the agent mode, e.g. standard / ptc / minimal / cordis; omitted = inherit the leader), brief.',
    },
    mode: {
      type: 'string',
      enum: ['native', 'sessions'],
      description: 'How members are created. "native" (default) starts each member as a kernel CONTINUABLE SUBAGENT '
        + 'of the calling session: dsh-context 的「编队」页会自动把它画进家族树，用户可从会话头部的子代理目录打开、'
        + '续聊、停止它，它每一轮的最终回答自动回到调用者。 "sessions" is the legacy mode that creates standalone root '
        + 'sessions (only for adopting rooms created before this switch).',
    },
    coordinator: {
      type: 'string',
      description: 'Member id that acts as the room coordinator. It gets the room-level sidebar title '
        + 'and is marked as the lead; membership itself stays flat.',
    },
    host: {
      type: 'string',
      description: 'Who speaks LAST in every discussion round and wraps the room up: a member id (or its display '
        + 'name), or "leader" for the calling session. Defaults to "leader" — the creating model is the host, '
        + 'because the user talks to it at the end. A host member is moved to the end of the speaking order.',
    },
    rounds: {
      type: 'integer',
      description: 'Maximum discussion rounds this room may run (default 1, at most ' + String(MAX_ROOM_ROUNDS) + '). '
        + 'One round = every non-host member speaks in order, then the host speaks last. Room members are driven by '
        + 'the `room_round` tool; after the last round the host wraps up for the user.',
    },
    root: {
      type: 'string',
      description: 'Absolute room root directory, overriding the room table. Every member folder is created under it.',
    },
    briefs: {
      type: 'string',
      description: 'Optional per-member first message as "<member>=<text>" entries separated by newlines. '
        + 'Overrides the room table\'s `brief` for the members named.',
    },
    models: {
      type: 'string',
      description: 'Optional per-member model override as "<member>=<provider>/<model>" entries separated by commas.',
    },
    presets: {
      type: 'string',
      description: 'Optional per-member agent preset (mode) override as "<member>=<preset>" entries separated by commas, '
        + 'e.g. "planner=minimal,backend=cordis". A member with no override uses its room-table `preset`, else inherits '
        + 'the leader\'s mode. A member\'s own subagents inherit the member\'s mode automatically.',
    },
  },
}

/** The `create_room` output schema. */
const CREATE_ROOM_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['roomId', 'root', 'members'],
  properties: {
    roomId: { type: 'string' },
    root: { type: 'string' },
    host: { type: 'string', description: 'Who speaks last each round: a member id, or "leader".' },
    rounds: { type: 'integer', description: 'Maximum discussion rounds this room may run.' },
    members: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'sessionId', 'dir', 'created', 'briefDelivered'],
        properties: {
          id: { type: 'string' },
          sessionId: { type: 'string' },
          dir: { type: 'string' },
          route: { type: 'string' },
          created: { type: 'boolean' },
          briefDelivered: { type: 'boolean' },
          briefStatus: { type: 'string' },
          preset: { type: 'string' },
          workdir: { type: 'string', description: 'Tool working directory applied to the member (its own folder).' },
          titleState: { type: 'string' },
          approval: {
            type: 'string',
            description: 'Approval policy now in force for the member: default, ask, never, or a failure note.',
          },
          permission: {
            type: 'string',
            description: 'Permission preset now in force (auto / read-only / workspace-write / danger-full-access), or a failure note.',
          },
        },
      },
    },
  },
}

/** The `list_rooms` parameter schema. */
const LIST_ROOMS_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {},
}

/**
 * The `list_rooms` output schema.
 *
 * A room can come from two places and both must be listed, because a model asking
 * "what rooms exist" has no way to tell which storage answered: the plugin config
 * (`source: "config"`, durable but only filled in by hand) and the process registry
 * (`source: "live"`, written by `create_room`, including inline rooms that are never
 * written back into the config). Reporting only the config made a member see "No
 * rooms are configured" while sitting inside a room it had just been dispatched to.
 */
const LIST_ROOMS_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['rooms', 'count'],
  properties: {
    rooms: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'source', 'members'],
        properties: {
          id: { type: 'string' },
          source: { type: 'string', description: 'config or live.' },
          name: { type: 'string' },
          description: { type: 'string' },
          root: { type: 'string' },
          coordinator: { type: 'string' },
          host: { type: 'string', description: 'Who speaks last each round: a member id, or "leader".' },
          rounds: { type: 'integer', description: 'Maximum discussion rounds.' },
          leader: { type: 'string', description: 'Session that dispatched this room, when recorded.' },
          workspaceSessions: {
            type: 'integer',
            description: 'Sessions the room workspace reports it owns. Diagnostic: the sidebar groups by cwd, so this '
              + 'number decides whether member sessions can ever appear under the room.',
          },
          members: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'dir', 'hasBrief', 'live', 'status'],
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                dir: { type: 'string' },
                provider: { type: 'string' },
                model: { type: 'string' },
                hasBrief: { type: 'boolean' },
                sessionId: { type: 'string', description: 'Pass this to read_reply / send_task.' },                live: { type: 'boolean', description: 'Whether this process still holds the member agent.' },
                status: { type: 'string', description: 'running / idle while live, otherwise detached.' },
              },
            },
          },
        },
      },
    },
    count: { type: 'integer' },
  },
}

/**
 * Install the room tools.
 * @param ctx - the plugin's context.
 * @param config - the applied config.
 */
function apply(ctx, config) {
  /** Current room table, parsed fresh so an edit and a syntax error are both visible immediately. */
  const currentRooms = () => parseRooms(readField(config, 'rooms'))

  /**
   * Sessions this process created, keyed by room and member id.
   *
   * `create_room` accepts an INLINE member list, and an inline room is deliberately
   * never written back into the plugin config — so the durable room table cannot
   * resolve those member names afterwards. This map is what lets `send_task` and
   * `read_reply` accept a member id for the current process lifetime; passing the
   * session id returned by `create_room` always works, including after a reload.
   */
  const liveRooms = new Map()

  /**
   * Agent-preset (mode) requests for member sessions that are still being created.
   *
   * `agentPresets.select` refuses a session whose first turn already started, and a
   * native subagent is created and prompted in one call. `agent/created` is the one
   * moment the child exists but is still blank, so the request parks here and the
   * listener below applies it there.
   */
  const pendingPresets = new Map()

  /** Apply one parked preset request to a freshly created child before its first turn. */
  async function applyRequestedPreset(agent) {
    const request = pendingPresets.get(agent.id)
    if (request === undefined) return
    const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
    if (presets === undefined || typeof presets.select !== 'function') {
      request.state = 'agentPresets unavailable'
      return
    }
    try {
      const selected = await presets.select(agent, request.preset)
      request.state = `selected ${String(selected)}`
    } catch (error) {
      request.state = `failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', async (payload) => {
      const agent = payload?.agent
      if (agent === undefined || typeof agent.id !== 'string') return
      try {
        await applyRequestedPreset(agent)
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-agent-org] preset selection failed: ${String(error)}`)
      }
    })
  }

  /** Load the persisted room index. A missing or corrupt file is the normal first run. */
  async function loadRegistry() {
    let text
    try {
      text = await readFile(registryPath(), 'utf8')
    } catch {
      return
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
    for (const [roomId, room] of Object.entries(parsed)) {
      if (room === null || typeof room !== 'object' || !Array.isArray(room.members)) continue
      liveRooms.set(roomId, {
        root: typeof room.root === 'string' ? room.root : undefined,
        leader: typeof room.leader === 'string' ? room.leader : undefined,
        ...typeof room.host === 'string' && room.host !== '' ? { host: room.host } : {},
        ...Number.isInteger(room.rounds) && room.rounds > 0 ? { rounds: room.rounds } : {},
        native: room.native === true,
        ...typeof room.previousLeader === 'string' ? { previousLeader: room.previousLeader } : {},
        ...typeof room.roleNote === 'string' ? { roleNote: room.roleNote } : {},
        members: room.members
          .filter((member) => member !== null && typeof member === 'object'
            && typeof member.id === 'string' && typeof member.sessionId === 'string')
          .map((member) => ({
            id: member.id,
            sessionId: member.sessionId,
            ...typeof member.name === 'string' && member.name !== '' ? { name: member.name } : {},
            ...typeof member.route === 'string' ? { route: member.route } : {},
            ...typeof member.dir === 'string' ? { dir: member.dir } : {},
            ...member.forked === true ? { forked: true } : {},
            ...member.retired === true ? { retired: true } : {},
          })),
      })
    }
  }

  /** Persist the room index; a failure must not invalidate sessions that already exist. */
  async function saveRegistry() {
    try {
      const path = registryPath()
      await mkdir(dirname(path), { recursive: true })
      const plain = {}
      for (const [roomId, room] of liveRooms) plain[roomId] = room
      await writeFile(path, `${JSON.stringify(plain, null, 2)}\n`, 'utf8')
      return path
    } catch {
      return undefined
    }
  }

  // Tools await this before resolving a member id, so a call that arrives while the
  // index is still loading never fails just because it was early.
  const registryReady = loadRegistry()

  /**
   * The report inbox: what first-level members push, keyed by dispatcher session.
   *
   * A report is not something the USER said. Delivering one as a user message made it
   * (a) look like the user had typed it, (b) queue behind the dispatcher's running turn
   * as steering input, and (c) disappear when the dispatcher was not live. The inbox
   * keeps every report durable instead: `report` appends here and wakes the dispatcher
   * with ONE short line only while that dispatcher is idle (a busy dispatcher collects
   * at its next step, so nothing queues), and `collect_reports` hands the bodies over as
   * an ordinary tool result inside the dispatcher's own turn.
   */
  const REPORT_KEEP = 50
  const reportInbox = new Map()

  /** Persisted sidecar beside the room index; same profile scoping, same tolerance. */
  function inboxPath() {
    return join(dirname(registryPath()), 'agent-org-reports.json')
  }

  /** Load the persisted inbox. A missing or corrupt file is the normal first run. */
  async function loadInbox() {
    let text
    try {
      text = await readFile(inboxPath(), 'utf8')
    } catch {
      return
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
    for (const [leaderId, rows] of Object.entries(parsed)) {
      if (!Array.isArray(rows)) continue
      const kept = rows.filter((row) => row !== null && typeof row === 'object'
        && typeof row.text === 'string' && typeof row.kind === 'string'
        && typeof row.at === 'number')
      if (kept.length > 0) reportInbox.set(leaderId, kept.slice(-REPORT_KEEP))
    }
  }

  /** Persist the inbox; the in-memory copy stays authoritative for this process. */
  async function saveInbox() {
    try {
      const path = inboxPath()
      await mkdir(dirname(path), { recursive: true })
      const plain = {}
      for (const [leaderId, rows] of reportInbox) if (rows.length > 0) plain[leaderId] = rows
      await writeFile(path, `${JSON.stringify(plain, null, 2)}\n`, 'utf8')
    } catch {
      // A sidecar that cannot be written must not invalidate the report just accepted.
    }
  }

  const inboxReady = loadInbox()

  /**
   * The fixed part of every first-level brief.
   *
   * Routing is the one thing that must never depend on the model's judgement: a
   * member that reports to the wrong session is worse than one that reports to
   * nobody. So the dispatcher's identity is stated in the brief AND the `report`
   * tool derives its target from the registry rather than accepting one — there is
   * no parameter a model could fill in wrongly.
   * @param roomId - room identity.
   * @param memberId - member identity inside the room.
   * @param sessionId - the member's own session.
   * @param dir - the member's folder.
   * @param leaderId - the dispatching session, or undefined when unknown.
   * @returns the contract text prepended to a brief.
   */
  function memberPreamble({ roomId, memberId, sessionId, dir, leaderId, host, rounds, native }) {
    return [
      '[agent-org] You are a FIRST-LEVEL member agent.',
      // The kernel classifies every unreparented session as a ROOT session, so the runtime
      // reminder calls a member "the root agent" named "lead". That describes the SESSION
      // GRAPH, not the org chart — without this line a member can believe it is the leader
      // and start issuing work of its own.
      native === true
        ? 'You run as a kernel subagent of the leader session named below. Ignore any runtime reminder that calls '
          + 'you "the root agent" or "lead": you are a first-level MEMBER and the leader is your dispatcher. '
          + 'Never take over the leader role.'
        : 'Your session is a ROOT session only in the kernel sense, so a runtime reminder may call you "the root agent" '
          + 'and "lead". Ignore that wording: you are a first-level MEMBER, and your dispatcher is the leader session '
          + 'named below. Never take over the leader role.',
      `room=${roomId}; member=${memberId}; your session=${sessionId}; folder=${dir}`,
      `Your dispatcher is the leader session ${leaderId ?? '(unknown)'}. The report tool always reaches that dispatcher.`,
      `Room discussion: at most ${String(rounds ?? 1)} round(s). The host `
        + `${host === undefined || host === 'leader' ? 'is the leader session' : `is member "${host}"`}, which speaks `
        + 'last in every round and wraps the discussion up for the user.',
      'A message starting with "[房间讨论" is one round of that discussion. Answer it with your own substantive '
        + 'contribution (view, conclusion, next step) in at most 200 Chinese characters; do not restate what others '
        + 'said, and do not relay it — the dispatcher collects every member\'s answer and carries it into the next round.',
      'If a task message starts with a 工作项 id (for example "[工作项 task-3]"), claim it first with team_task_update '
        + '(action="claim", task_id=<id>), do the work, then mark it complete (action="complete") before you report. '
        + 'That shared board is what the fleet view shows as work items; skipping it hides your work from the org.',
      native === true
        ? 'Because you are a kernel subagent, the last assistant message of each turn is delivered to the dispatcher '
          + 'automatically: do NOT report a finished delivery, that would deliver it twice. Call report ONLY to (a) raise '
          + 'a blocker, or (b) ask the dispatcher for a decision or an action only it can take. Never send '
          + 'acknowledgements, plans, or progress notes. Fix what you can by yourself, then answer once, in at most 15 lines.'
        : 'Call report ONLY to (a) hand over a finished delivery, (b) raise a blocker, or (c) ask the dispatcher for a decision or '
          + 'an action only it can take. Never send acknowledgements, plans, or progress notes: each report costs a full turn on '
          + 'both sides and delivers nothing. Fix what you can by yourself, then report once, in at most 15 lines.',
      native === true
        ? 'Your teammates run in the SAME subagent tree as you. Call list_agents to see their names, then message any '
          + 'of them DIRECTLY with send_message({agent:"<name>", message:"..."}): a peer message reaches a working '
          + 'teammate at its next step and wakes an idle one. Do not route peer coordination through the dispatcher — '
          + 'reserve report for the handover, a blocker, or a decision only the dispatcher can take.'
        : 'Peer members are separate root sessions in this room, so the kernel cannot deliver a message from you to '
          + 'another member. If coordination with a peer is needed, report it and let your dispatcher route it.',
      'Work only inside your folder. The user may open your session and speak to you at any time.',
      'You CAN verify the running UI yourself with the official Computer Use tools: cua_driver_native__get_window_state '
        + '(accessibility tree plus screenshot), cua_driver_native__click and cua_driver_native__type_text. Chromium content '
        + 'usually ignores a background click: if a click changes nothing, re-issue the same click with '
        + 'delivery_mode:"foreground" once, then take a fresh snapshot to verify. Installing, enabling, disabling or '
        + 'removing a plugin and reloading the page belong to the dispatcher — ask for that in a report, then verify again.',
    ].join('\n')
  }

  /**
   * The briefing of a team agent created from the GUI as an INDEPENDENT session.
   *
   * It is a root session, exactly like a conversation the user opened themselves:
   * the user writes the first task directly in it, and no completion notice leaves
   * it. Reporting to the room leader is opt-in per agent (`report`), and the body
   * says plainly which choice was made; a session that was never told to report
   * must not call the report tool.
   * @param roomId - room identity, or undefined for an agent created without a room.
   * @param memberId - member identity inside the room.
   * @param leaderId - the room leader session.
   * @param dir - the agent's working folder.
   * @param report - whether this agent was created with active reporting enabled.
   * @returns the contract text prepended to the first task (or sent alone).
   */
  function independentPreamble({ roomId, memberId, leaderId, dir, report }) {
    const lines = [
      '[agent-org] 你是用户新建的一个独立会话（root session），不是任何会话的子代理。',
      `你的工作目录：${dir}`,
    ]
    if (roomId === undefined) {
      lines.push('用户会直接在这个会话里给你任务；完成后正常回答用户即可，不要派生其他代理。')
      return lines.join('\n')
    }
    lines.push(`房间「${roomId}」把你列为一级成员（member=${memberId}），组长会话是 ${leaderId ?? '(未知)'}。`)
    lines.push('用户会像打开一个新对话一样打开你，把任务直接写进这个会话；完成后正常回答用户即可。')
    if (report === true) {
      lines.push('这个代理开启了「主动回报」：每完成用户交给的一项任务，调用 report 工具（kind="done"）把结果摘要交给组长。'
        + '卡住用 kind="blocked"，需要组长拍板用 kind="ask"；每项任务最多一条，不要发确认、计划或进度。')
    } else {
      lines.push('这个代理没有开启「主动回报」：不要调用 report，也不要用 send_message 联系组长或其他代理；'
        + '结果留在本会话里，用户会自己来看。')
    }
    lines.push('如果收到以 "[房间讨论" 开头的消息，那是房间的一轮讨论：用不超过 200 字给出你自己的实质观点，'
      + '不要复述别人的话，也不要把别人的回答转述给用户。')
    lines.push('不要接管组长角色；用户或组长会把工作直接交给你。')
    return lines.join('\n')
  }

  /**
   * The briefing of an agent created from the GUI as a KERNEL SUBAGENT of the
   * session whose 「管理」 button was clicked.
   *
   * This is what makes the new agent appear UNDER its parent in every tree the
   * user looks at (the team panel, dsh-context's 编队 page, the session-header
   * subagent catalog) instead of sitting beside the main conversation with a
   * 「主」 tag in front of it. Because it is a kernel subagent, the last
   * assistant message of each turn is delivered to its parent automatically —
   * so the brief must say "do NOT report a finished delivery", exactly like a
   * native room member's.
   * @param roomId - room identity, or undefined when the parent owns no room.
   * @param memberId - member identity inside the room.
   * @param sessionId - the child's own session.
   * @param dir - the child's working folder.
   * @param parentId - the session that created it (its direct dispatcher).
   * @param leaderId - the room leader session, when the parent is not the leader.
   * @param report - whether the user asked for active reporting anyway.
   * @returns the contract text prepended to the first task.
   */
  function spawnedChildPreamble({ roomId, memberId, sessionId, dir, parentId, leaderId, report }) {
    const lines = [
      '[agent-org] 你是用户从一个会话的「管理」里新建的代理，运行在创建者会话的子代理树里。',
      // The kernel calls every session's own agent "the root agent" / "lead" in its
      // runtime reminder; for a subagent that describes the SESSION GRAPH, not the org
      // chart. Without this line the child believes it is the leader and starts
      // issuing work of its own.
      '如果运行时提醒把你称作 "the root agent" 或 "lead"，忽略这个说法：那是会话图的描述，不是组织关系。'
        + '你是一个下属代理，创建者会话是你的直接上级；不要接管上级角色。',
      `你的工作目录：${dir}`,
      `你的会话：${sessionId}；创建你的会话：${parentId}。`,
    ]
    if (roomId === undefined) {
      lines.push('每完成一项任务，直接在回答里交付结果即可；不要派生其他代理。')
      return lines.join('\n')
    }
    lines.push(`房间「${roomId}」把你列为成员（member=${memberId}）。`)
    if (typeof leaderId === 'string' && leaderId !== '' && leaderId !== parentId) {
      lines.push(`房间的组长会话是 ${leaderId}；你的直接上级是创建你的会话 ${parentId}。`)
    }
    lines.push('你是内核子代理：每一轮的最后一条回答会自动送达创建者会话。'
      + '因此不要为「已完成的交付」再调用 report，那会重复投递。')
    lines.push('只有这两种情况才调用 report：(a) 卡住了（kind="blocked"）；'
      + '(b) 需要上级拍板或只有上级能做的动作（kind="ask"）。'
      + '不要发确认、计划或进度。能自己修的先自己修，然后回答一次，最多 15 行。')
    if (report === true) {
      lines.push('用户额外开启了「主动回报」：每完成用户明确交给你的一项任务，调用 report（kind="done"）把结果摘要交给上级。')
    }
    lines.push('你的同伴和上级在同一棵子代理树里：先 list_agents 看名字，再用 send_message({agent:"<名字>", message:"..."}) 直接联系，'
      + '不要绕道上级转发同伴之间的协调。')
    lines.push('只在你的工作目录里干活。用户随时可能打开你的会话直接跟你说话。')
    return lines.join('\n')
  }

  /**
   * Resolve the room and member a session belongs to.
   * @param sessionId - any session id.
   * @returns the owning room record, its leader, and the member row.
   */
  function roomOf(sessionId) {
    for (const [roomId, room] of liveRooms) {
      const member = room.members.find((entry) => entry.sessionId === sessionId)
      if (member !== undefined) return { roomId, room, member }
    }
    return undefined
  }

  /**
   * Resolve a model-supplied target to a session id.
   * @param target - member id or a `session-…` id.
   * @param roomId - optional room id to disambiguate a repeated member id.
   * @returns the resolved identity, or undefined when nothing matches.
   */
  function resolveMember(target, roomId) {
    const value = String(target ?? '').trim()
    if (value.startsWith('session-')) return { sessionId: value }
    const wanted = value.toLowerCase()
    const candidates = []
    for (const [id, room] of liveRooms) {
      if (roomId !== undefined && id.toLowerCase() !== roomId.toLowerCase()) continue
      candidates.push({ roomId: id, members: room.members })
    }
    for (const room of currentRooms()) {
      if (roomId !== undefined && room.id.toLowerCase() !== roomId.toLowerCase()) continue
      candidates.push({
        roomId: room.id,
        members: room.members.map((member) => ({ id: member.id, sessionId: memberSessionId(room, member) })),
      })
    }
    for (const room of candidates) {
      const hit = room.members.find((member) => String(member.id).toLowerCase() === wanted)
      if (hit !== undefined) return { sessionId: hit.sessionId, roomId: room.roomId }
    }
    return undefined
  }

  /**
   * Build the `setup` callback that binds a preset composition onto a member.
   *
   * The model-facing tool set comes from the preset COMPOSITION, and only this
   * callback can mount it: `agentPresets.mount(agentCtx, id)` attaches the preset's
   * rows to the unpublished Agent's own scope. A session whose header merely names a
   * preset comes up with only the profile-level tools — a member like that cannot
   * read, write or run anything, which is what "I have no write tool" meant.
   * @param presets - the agent-presets service.
   * @param explicit - preset the caller chose, or undefined to reuse the recorded one.
   * @returns the setup callback.
   */
  function presetSetup(presets, explicit) {
    return async (agentCtx, agent) => {
      const id = explicit ?? (typeof presets.presetForSession === 'function'
        ? presets.presetForSession(agent.session)
        : null)
      if (id === null || id === undefined) return
      await presets.mount(agentCtx, id)
    }
  }

  /**
   * The kernel subagent service, when this deployment actually provides it.
   *
   * A missing service is not silently downgraded: `mode: "native"` is the default, and
   * a member that quietly came up as a standalone session would look correct in
   * `list_rooms` yet stay invisible to the family tree the whole org is built around.
   * @returns the service, or undefined.
   */
  function subagentService() {
    return typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
  }

  /** Wait briefly for a freshly started child's Agent to be published. */
  async function waitForAgent(sessionId, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const agent = ctx.agents.get(sessionId)
      if (agent !== undefined) return agent
      if (Date.now() >= deadline) return undefined
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  /**
   * Start one room member as a kernel CONTINUABLE SUBAGENT of the calling session.
   *
   * This is the point of native mode: the runtime records the child in the leader's
   * catalog, so dsh-context's fleet view, the session-header subagent catalog,
   * `subagents.sendMessage`, and the automatic completion notice all work without our
   * own UI or inbox machinery. `label` is the human description shown in that catalog,
   * `name` is the sibling-unique model-facing name; both come from the room table.
   * @param options - resolved member description plus the calling context.
   * @returns the member row reported by `create_room`.
   */
  async function activateNativeMember({ room, member, dir, sessionId, route, agentOptions, preset, brief, parent, exec }) {
    const subagents = subagentService()
    if (subagents === undefined || typeof subagents.startActivation !== 'function') {
      throw new Error('agent-org: mode "native" needs the subagent service (dsh-subagent plus an in-process '
        + 'provider). Pass mode: "sessions" to fall back to standalone member sessions.')
    }
    const providerName = ['spawn', 'fork'].find((name) => typeof subagents.getProvider === 'function'
      && subagents.getProvider(name) !== undefined)
    if (providerName === undefined) {
      throw new Error('agent-org: no in-process subagent provider is registered (expected "spawn" or "fork")')
    }
    const preamble = memberPreamble({
      roomId: room.id,
      memberId: member.id,
      sessionId,
      dir,
      leaderId: parent.id,
      host: room.host,
      rounds: room.rounds,
      native: true,
    })
    const task = brief === undefined
      ? 'There is no task yet. Reply with one short line and do not call any tool until the dispatcher sends work.'
      : brief
    const content = [{ type: 'text', text: `${preamble}\n\n${task}` }]
    const name = member.id.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    const activationOptions = {
      provider: providerName,
      label: member.name ?? member.id,
      name,
      childId: sessionId,
      cwd: dir,
      prompt: content,
      parent,
      signal: exec.signal,
      delivery: 'parent',
      ...preset === undefined ? {} : { agentPreset: preset },
      ...agentOptions === undefined ? {} : { agentOptions },
    }
    let created = true
    // Park the mode request before creation: `agent/created` fires while the child is
    // still blank, and `select` is refused once the activation's prompt starts a turn.
    if (preset !== undefined) pendingPresets.set(sessionId, { preset, state: 'pending' })
    try {
      await subagents.startActivation(activationOptions)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/already exists|duplicate|reserved/i.test(message)) {
        pendingPresets.delete(sessionId)
        throw new Error(`agent-org: could not start native member "${member.id}": ${message}`)
      }
      // Adoption: the child is durable and outlived the process that created it. Sending
      // into its inbox resumes it under this tree without creating a second session; its
      // recorded mode is already in the log and cannot be changed by a later selection.
      created = false
      pendingPresets.delete(sessionId)
      await subagents.sendMessage(parent, sessionId, content, { signal: exec.signal })
    }
    // Policy must be in force before the member's first tool call. The runtime may already
    // be running the opening brief, so this is best-effort and reported back.
    const child = await waitForAgent(sessionId, 3000)
    let permissionState = member.permission === undefined ? 'default' : 'pending'
    if (member.permission !== undefined && child !== undefined) {
      const presets = typeof ctx.get === 'function' ? ctx.get('permissionPresets') : undefined
      if (presets === undefined || typeof presets.set !== 'function') {
        permissionState = `${member.permission} (permissionPresets unavailable)`
      } else {
        try {
          presets.set(child.session, member.permission)
          permissionState = member.permission
        } catch (error) {
          permissionState = `${member.permission} (failed: ${error instanceof Error ? error.message : String(error)})`
        }
      }
    } else if (member.permission !== undefined) {
      permissionState = `${member.permission} (child not live yet)`
    }
    let approvalState = member.approval === undefined ? 'default' : 'pending'
    if (member.approval !== undefined && child !== undefined) {
      const approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined
      if (approval === undefined || typeof approval.setPolicy !== 'function') {
        approvalState = `${member.approval} (service unavailable)`
      } else {
        try {
          approval.setPolicy(child, member.approval)
          approvalState = member.approval
        } catch (error) {
          approvalState = `${member.approval} (failed: ${error instanceof Error ? error.message : String(error)})`
        }
      }
    } else if (member.approval !== undefined) {
      approvalState = `${member.approval} (child not live yet)`
    }
    // Publish before the member's brief settles, so `send_task` can already resolve it.
    const roomRecord = liveRooms.get(room.id)
    if (roomRecord !== undefined && !roomRecord.members.some((entry) => entry.sessionId === sessionId)) {
      roomRecord.members.push({
        id: member.id,
        sessionId,
        dir: memberDirectory(member),
        name: member.name ?? member.id,
        ...route === undefined ? {} : { route: `${route.provider}/${route.model}` },
      })
    }
    // Report what actually happened to the requested mode, not just what was asked:
    // an adopted session keeps its recorded preset and a failed selection must stay visible.
    let presetState = 'inherited from leader'
    if (preset !== undefined) {
      const request = pendingPresets.get(sessionId)
      presetState = `${preset} (${request?.state ?? (created ? 'pending' : 'existing session keeps its recorded mode')})`
      pendingPresets.delete(sessionId)
    }
    return {
      id: member.id,
      sessionId,
      dir,
      ...route === undefined ? {} : { route: `${route.provider}/${route.model}` },
      created,
      briefDelivered: true,
      briefStatus: created ? 'native activation' : 'native adoption',
      preset: presetState,
      workdir: dir,
      titleState: 'native label',
      approval: approvalState,
      permission: permissionState,
    }
  }

  /**
   * Deliver one message to a member and report what the turn actually did.
   *
   * `followup()` is a silent no-op when the wake cannot be served, and the driver
   * swallows turn failures, so "the call returned" is never evidence. The only
   * honest signals are the session log (in-memory `seq` grows as the turn appends)
   * and `turn/end` with its reason.
   * @param agent - live member agent.
   * @param text - model-visible message text.
   * @param waitMs - how long to watch before reporting `running`.
   * @returns the settled status string and how many events were appended.
   */
  async function deliverAndObserve(agent, text, waitMs) {
    const turnErrors = []
    const offError = typeof agent.ctx?.on === 'function'
      ? agent.ctx.on('agent/error', (payload) => {
        const error = payload?.error
        turnErrors.push(error instanceof Error ? error.message : String(error ?? 'unknown'))
      })
      : undefined
    const startSeq = agent.session.seq
    let deliverFailure
    try {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    } catch (error) {
      deliverFailure = error instanceof Error ? error.message : String(error)
    }
    // `waitMs: 0` is the fire-and-forget form the event-driven round protocol needs:
    // hand the task over and return, so a leader can dispatch to several first-level
    // agents without serializing on each one. Collection happens later through
    // `read_reply`, or through `wait_agent` on the leader's own side.
    if (deliverFailure === undefined && !(waitMs > 0)) {
      return { status: 'delivered (not observed)', appended: 0 }
    }
    const deadline = Date.now() + Math.max(1000, Math.min(Number.isFinite(waitMs) ? waitMs : 10000, 120000))
    let grew = false
    let ended
    while (deliverFailure === undefined && Date.now() < deadline) {
      if (agent.session.seq > startSeq) {
        grew = true
        ended = agent.session
          .snapshotEvents(startSeq, agent.session.seq)
          .find((event) => event.type === 'turn/end')
        if (ended !== undefined || turnErrors.length > 0) break
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
    }
    if (typeof offError === 'function') offError()
    const appended = agent.session.seq - startSeq
    const reason = ended?.data?.reason
    const status = deliverFailure !== undefined
      ? `deliver failed: ${deliverFailure}`
      : reason !== undefined
        ? (reason.kind === 'completed'
          ? `done (+${appended} events)`
          : reason.kind === 'error'
            ? `failed: ${String(reason.error?.message ?? 'model error').slice(0, 300)}`
            : `ended: ${String(reason.kind)}`)
        : grew
          ? `running (+${appended} events)`
          : turnErrors.length > 0
            ? `failed: ${turnErrors[0]}`
            : `not-started (status ${typeof agent.status === 'string' ? agent.status : 'unknown'}, +${appended} events)`
    return { status, appended }
  }

  /**
   * Read one member's committed log through persistence, for a member that is no
   * longer live (an earlier process created it, or this plugin was reloaded).
   * @param sessionId - member session id.
   * @returns the events, or undefined when persistence is unavailable.
   */
  async function readEventsFromDisk(sessionId) {
    const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined
    if (persistence === undefined || typeof persistence.open !== 'function') return undefined
    let handle
    try {
      handle = await persistence.open(sessionId, 'read')
      const loaded = await handle.read(0)
      return loaded?.events
    } catch {
      return undefined
    } finally {
      try {
        await handle?.close?.()
      } catch {
        // A read handle that fails to close must not hide the events we already read.
      }
    }
  }

  assertSchema(CREATE_ROOM_PARAMETERS, 'create_room.parameters')
  assertSchema(CREATE_ROOM_OUTPUT, 'create_room.output')
  assertSchema(LIST_ROOMS_PARAMETERS, 'list_rooms.parameters')
  assertSchema(LIST_ROOMS_OUTPUT, 'list_rooms.output')

  ctx.tools.register({
    name: 'create_room',
    description: 'Create a room: one project whose members are first-level agents. By default (mode "native") every '
      + 'member is started as a kernel CONTINUABLE SUBAGENT of the calling session, so dsh-context 的「编队」页自动把它'
      + '画进家族树，用户可以随时从会话头部的子代理目录打开、续聊、停止它，它每一轮的最终回答自动回到调用者。 Each '
      + 'member has its own working folder and its own model route. The legacy mode "sessions" creates standalone root '
      + 'sessions instead (only for adopting rooms created before the switch). Call this once per project; calling it '
      + 'again adopts the same children instead of creating duplicates. The room table must already describe the room.',
    parameters: CREATE_ROOM_PARAMETERS,
    output: {
      schema: CREATE_ROOM_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: [
          `Room ${value.roomId} at ${value.root}:`,
          ...value.members.map((member) => `- ${member.id} -> ${member.sessionId} in ${member.dir}`
            + ` (${member.route ?? 'inherited route'}${member.created ? ', created' : ', adopted'}`
            + `${member.briefDelivered ? `, brief delivered (status ${member.briefStatus ?? 'unknown'})` : ''}`
            + `${member.preset === undefined ? '' : `, preset: ${member.preset}`}`
            + `${member.workdir === undefined ? '' : `, cwd: ${member.workdir}`}`
            + `${member.approval === undefined ? '' : `, approval: ${member.approval}`}`
            + `${member.permission === undefined ? '' : `, permission: ${member.permission}`}`
            + `${member.titleState === undefined ? '' : `, title: ${member.titleState}`})`),
          '',
          `Discussion: host=${value.host ?? 'leader'} (speaks last each round), rounds=${String(value.rounds ?? 1)}.`,
          (value.host ?? 'leader') === 'leader'
            ? 'When the user sends a message, drive a round with room_round(room, message): it delivers to every member '
              + 'in order (host last), waits for each turn to finish, and returns their answers. Call it once per round; '
              + 'after the final round you are the host: wrap up for the user instead of calling it again.'
            : `When the user sends a message, drive a round with room_round(room, message): it delivers to every member `
              + `in order, and the host member "${String(value.host)}" speaks last and wraps up. Call it once per round; `
              + 'after the final round relay the host member\'s closing answer to the user instead of calling it again.',
        ].join('\n'),
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('create_room requires a calling agent')

      const requestedMode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : 'native'
      if (requestedMode !== 'native' && requestedMode !== 'sessions') {
        throw new Error(`agent-org: unknown mode "${String(args.mode)}" (expected "native" or "sessions")`)
      }
      const subagents = requestedMode === 'native' ? subagentService() : undefined
      const nativeReady = requestedMode === 'native'
        && subagents !== undefined
        && typeof subagents.startActivation === 'function'

      const rooms = currentRooms()
      const requestedRoom = typeof args.room === 'string' ? args.room.trim() : ''
      // An inline `members` definition makes the room self-contained: without it the
      // room table must already describe the room, which is the single biggest
      // usability obstacle for a one-off test.
      const inlineMembers = typeof args.members === 'string' ? args.members.trim() : ''
      let room
      if (inlineMembers.length > 0) {
        if (requestedRoom.length === 0) throw new Error('agent-org: `members` requires `room` to name the room')
        let parsed
        try {
          parsed = JSON.parse(inlineMembers)
        } catch (error) {
          throw new Error(`agent-org: \`members\` is not valid JSON (${error instanceof Error ? error.message : String(error)})`)
        }
        const inlineRoom = {
          id: requestedRoom,
          members: parsed,
          ...typeof args.coordinator === 'string' && args.coordinator.trim().length > 0
            ? { coordinator: args.coordinator.trim() }
            : {},
        }
        // Reuse the table parser so an inline definition is validated exactly like a
        // configured one — same diagnostics, same rules.
        room = parseRooms(JSON.stringify([inlineRoom]))[0]
      } else {
        // One room is the common case and naming it adds nothing, so an empty `room`
        // selects it. More than one room and the caller must say which.
        const fromTable = requestedRoom.length === 0
          ? (rooms.length === 1 ? rooms[0] : undefined)
          : resolveRoom(rooms, requestedRoom)
        if (fromTable === undefined) {
          const known = rooms.length === 0
            ? '(the room table is empty — pass `members` to define one inline, or fill Settings → Plugins → Agent Org)'
            : rooms.map((entry) => `"${entry.id}"`).join(', ')
          const why = requestedRoom.length === 0
            ? `this deployment defines ${String(rooms.length)} rooms, so \`room\` is required`
            : `unknown room "${requestedRoom}"`
          throw new Error(`agent-org: ${why}. Known rooms: ${known}`)
        }
        room = fromTable
        // A coordinator may be supplied per call even when the table omits it.
        if (room.coordinator === undefined
          && typeof args.coordinator === 'string' && args.coordinator.trim().length > 0) {
          room = { ...room, coordinator: args.coordinator.trim() }
        }
      }

      // `host` and `rounds` may be supplied per call, exactly like `coordinator`.
      // Re-parsing the whole room through the table parser keeps one validation path:
      // a host that names nobody and a round count out of range fail here, not later.
      const hostArg = typeof args.host === 'string' ? args.host.trim() : ''
      const roundsArg = Number.isInteger(args.rounds) ? args.rounds : undefined
      if (hostArg.length > 0 || roundsArg !== undefined) {
        room = parseRooms(JSON.stringify([{
          ...room,
          ...hostArg.length > 0 ? { host: hostArg } : {},
          ...roundsArg === undefined ? {} : { rounds: roundsArg },
        }]))[0]
      }

      // A live PEER-SESSIONS room must never be re-created from the static table: the
      // table still names the original member ids, while the live room may have been
      // converted by a promotion (forks have new session ids) and the old native tree
      // is dormant. Re-running the table would resurrect the old tree.
      const liveBeforeCreate = liveRooms.get(room.id)
      if (liveBeforeCreate !== undefined && liveBeforeCreate.native === false && liveBeforeCreate.members.length > 0) {
        return {
          roomId: room.id,
          root: liveBeforeCreate.root ?? parent.session.header.cwd ?? process.cwd(),
          host: liveBeforeCreate.host ?? 'leader',
          rounds: liveBeforeCreate.rounds ?? 1,
          members: liveBeforeCreate.members.map((entry) => ({
            id: entry.id,
            sessionId: entry.sessionId,
            dir: entry.dir ?? entry.id,
            created: false,
            briefDelivered: false,
            briefStatus: 'room already live (peer sessions)',
            ...entry.route === undefined ? {} : { route: entry.route },
            ...entry.retired === true ? { retired: true } : {},
          })),
        }
      }

      const modelOverrides = new Map()
      for (const [memberKey, spec] of parseOverridePairs(args.models, 'models', '=', ',')) {
        const slash = spec.indexOf('/')
        if (slash <= 0 || slash === spec.length - 1) {
          throw new Error(`agent-org: \`models\` entry "${memberKey}" must name "provider/model"`)
        }
        modelOverrides.set(memberKey.toLowerCase(), {
          provider: spec.slice(0, slash).trim(),
          model: spec.slice(slash + 1).trim(),
        })
      }
      const briefOverrides = new Map()
      for (const [memberKey, text] of parseOverridePairs(args.briefs, 'briefs', '=', '\n')) {
        briefOverrides.set(memberKey.toLowerCase(), text)
      }
      const presetOverrides = new Map()
      for (const [memberKey, spec] of parseOverridePairs(args.presets, 'presets', '=', ',')) {
        presetOverrides.set(memberKey.toLowerCase(), spec)
      }

      // Override keys may be a member id or its display name; normalise both to the
      // lowercase id so every later lookup is by one key.
      const canonicalMemberId = new Map()
      for (const member of room.members) {
        canonicalMemberId.set(member.id.toLowerCase(), member.id.toLowerCase())
        if (member.name !== undefined) canonicalMemberId.set(member.name.toLowerCase(), member.id.toLowerCase())
      }
      const normaliseKeys = (overrides, field) => {
        const normalised = new Map()
        for (const [key, value] of overrides) {
          const id = canonicalMemberId.get(key)
          if (id === undefined) {
            const known = room.members.map((member) => `"${member.id}"`).join(', ')
            throw new Error(`agent-org: \`${field}\` names "${key}", but room "${room.id}" has no such member. Members: ${known}`)
          }
          normalised.set(id, value)
        }
        return normalised
      }
      const resolvedModels = normaliseKeys(modelOverrides, 'models')
      const resolvedBriefs = normaliseKeys(briefOverrides, 'briefs')
      const resolvedPresets = normaliseKeys(presetOverrides, 'presets')

      // A requested mode must name a preset this deployment actually declares: silently
      // creating a member whose preset does not exist would fall back to the deployment
      // default and look like the request worked.
      const requestedPresets = new Set([
        ...resolvedPresets.values(),
        ...room.members.flatMap((member) => member.preset === undefined ? [] : [member.preset]),
        ...room.preset === undefined ? [] : [room.preset],
      ])
      if (requestedPresets.size > 0) {
        const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
        if (presets === undefined || typeof presets.list !== 'function') {
          throw new Error('agent-org: `presets` needs the agentPresets service, which this deployment does not mount')
        }
        const declared = await presets.list()
        const known = new Map((Array.isArray(declared) ? declared : []).map((row) => [String(row?.id), row]))
        for (const wanted of requestedPresets) {
          if (!known.has(wanted)) {
            const ids = [...known.keys()].map((id) => `"${id}"`).join(', ') || '(none declared)'
            throw new Error(`agent-org: unknown agent preset "${wanted}". Declared modes: ${ids}`)
          }
        }
      }

      // The room root: an explicit argument, else the table's `root`, else the
      // calling session's workspace. Absolute, because the kernel refuses a
      // relative session cwd.
      const rootCandidate = typeof args.root === 'string' && args.root.trim().length > 0
        ? args.root.trim()
        : room.root
      const base = parent.session.header.cwd ?? process.cwd()
      const root = rootCandidate === undefined ? base : resolvePath(base, rootCandidate)

      // A child needs the `agent-preset/selected` EVENT, not just a header field:
      // the model-facing tool set is composed from that event, so a session whose
      // header merely names a preset comes up with almost no tools. That is why a
      // member could see only room/board/screenshot tools and correctly reported it
      // had no `write`. The official subagent manager appends the same event on its
      // child for the same reason.
      const leaderPreset = parent.session.header.agentPreset
      const members = []
      // One observation budget for the whole room, not one per member: creating five
      // members must not take five waits. Each brief gets whatever is left of the
      // shared window, so the last member still returns promptly even when the first
      // one's turn is long.
      const observeDeadline = Date.now() + 15000
      // Register the room BEFORE any brief is delivered.
      //
      // A brief can make its member call `report` within a second, and `report` resolves
      // its dispatcher from this registry — registering the room after the loop made the
      // very first report come back as "this session is not a first-level member of any
      // room". Members are appended one by one as their sessions exist.
      liveRooms.set(room.id, {
        root,
        leader: parent.id,
        ...room.host === undefined ? {} : { host: room.host },
        ...room.rounds === undefined ? {} : { rounds: room.rounds },
        members: [],
        native: nativeReady,
      })
      // A member's model is ITS OWN choice, not the leader's.
      //
      // Falling back to the parent's live selection would make "术业有专攻" vanish:
      // every member would just mirror the leader and this would be no different
      // from the official one-model-per-tree behaviour. The room therefore names
      // each member's route (`provider`/`model` in the room table, or the `models`
      // override), and a member with no named route simply keeps the deployment
      // default instead of silently inheriting.
      for (const member of room.members) {
        const override = resolvedModels.get(member.id.toLowerCase())
        const route = override ?? (member.provider !== undefined && member.model !== undefined
          ? { provider: member.provider, model: member.model }
          : undefined)
        const extra = {
          ...member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort },
          ...member.maxTokens === undefined ? {} : { maxTokens: member.maxTokens },
        }
        const agentOptions = route === undefined
          ? (Object.keys(extra).length === 0 ? undefined : extra)
          : { provider: route.provider, model: route.model, ...extra }

        // The member's mode. Undefined means "inherit the leader" for a native member;
        // a standalone (legacy) session has no inheritance, so it falls back explicitly.
        const memberPreset = resolvedPresets.get(member.id.toLowerCase()) ?? member.preset ?? room.preset

        const dir = resolvePath(root, memberDirectory(member))
        await mkdir(dir, { recursive: true })

        const sessionId = memberSessionId(room, member)
        if (nativeReady) {
          // The native path owns its own reporting (completion notice), policy application,
          // registry publication and worker-directory handling, so every legacy branch
          // below — root-session creation, preset mounting, followup delivery — is skipped.
          members.push(await activateNativeMember({
            room,
            member,
            dir,
            sessionId,
            route,
            agentOptions,
            preset: memberPreset,
            brief: resolvedBriefs.get(member.id.toLowerCase()) ?? member.brief,
            parent,
            exec,
          }))
          continue
        }
        // A standalone member session has no parent to inherit from, so an unset mode
        // keeps the historical behaviour: the leader's mode is mounted explicitly.
        const preset = memberPreset ?? leaderPreset
        const live = ctx.agents.get(sessionId)
        let created = live === undefined
        /** How the preset composition was bound; reported back so a tool-less member is visible. */
        let setupState = 'none'

        if (created) {
          // A MEMBER IS A ROOT SESSION: no `origin`, no `parentSession`, no
          // `parentAgent`. Any one of those makes the kernel classify the session
          // as subagent-owned, and the UI's own prompt delivery is then refused
          // with `session/agent-busy` — the member would exist but be unreachable.
          // The tool set comes from the PRESET COMPOSITION, which only the setup
          // callback can bind: `agentPresets.mount(agentCtx, id)` attaches the preset's
          // rows to the unpublished Agent's own scope. Creating a session with a preset
          // NAME in its header is not enough — that member comes up with only the
          // profile-level tools (observed: 11 tools, no read/write/edit/shell, so it
          // correctly refused to write a file). The official subagent path binds the
          // child the same way.
          const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
          const bindPreset = preset !== undefined && presets !== undefined
            && typeof presets.mount === 'function'
          if (!bindPreset && preset !== undefined) setupState = 'unbound (no agentPresets.mount)'
          const mountPreset = bindPreset
            ? async (agentCtx) => {
              try {
                await presets.mount(agentCtx, preset)
                setupState = 'mounted'
              } catch (error) {
                setupState = `failed: ${error instanceof Error ? error.message : String(error)}`
                throw error
              }
            }
            : undefined
          try {
            await ctx.agents.create({
              sessionId,
              meta: {
                // HEADER cwd is the ROOM ROOT, not the member folder.
                //
                // The sidebar groups sessions by canonical header cwd, and the workspace's
                // `sessionIds` getter filters by that same index — so a member whose header
                // cwd is `root/member` can never appear under the room workspace no matter
                // how often `attachSession` is called (measured: ws=0 for every room). The
                // member's own folder is applied as the TOOL working directory right after
                // creation, which is how the official subagent path gives a child its cwd.
                cwd: root,
                ...preset === undefined ? {} : { agentPreset: preset },
              },
              ...agentOptions === undefined ? {} : { agentOptions },
              ...mountPreset === undefined ? {} : { setup: mountPreset },
              // NO `signal: exec.signal`. The factory keeps the caller signal's abort
              // listener attached for the agent's WHOLE lifetime, not just creation
              // (`agent-loop` initializeAgent: `callerSignal.addEventListener('abort',
              // onCallerAbort)` and the abort controller feeds `ReactLoopAgent`). A
              // tool-call signal therefore turns a long-lived member session into a
              // corpse the moment this tool call settles: the brief's wake becomes a
              // silent no-op (`wakeDriver` returns immediately on an aborted lifetime
              // signal) and the member's log never gets past its header event. That is
              // exactly what "brief delivered" but a one-event session log means.
            })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (!/already exists/i.test(message)) throw error
            // A member's session is DURABLE and outlives this plugin process. After any
            // reload nothing is live, so `create` collides with the stored session id —
            // adopt the member by RESUMING it, or the room could never be re-dispatched
            // (observed: `session "…" already exists`, and every later brief/setting is
            // unreachable). A resume keeps the header, the folder and the history; the
            // preset is re-mounted through the same setup callback, and neither the
            // title nor the preset-selection event is re-applied below.
            if (setupState === 'none' && preset !== undefined) setupState = 'resuming'
            await ctx.agents.resume({
              resumeSessionId: sessionId,
              ...agentOptions === undefined ? {} : { agentOptions },
              ...mountPreset === undefined ? {} : { setup: mountPreset },
            })
            created = false
          }
        }

        const agent = ctx.agents.get(sessionId)
        if (agent === undefined) {
          throw new Error(`agent-org: member "${member.id}" session ${sessionId} was created but is not registered`)
        }

        // Apply the preset as a DURABLE EVENT on first creation. Appending before the
        // brief matters: tools resolve at step preparation, so the event has to be in
        // the log before the first turn opens.
        let presetState = preset === undefined ? 'none' : `${preset} (${setupState})`
        if (created && preset !== undefined) {
          try {
            agent.session.append('agent-preset/selected', { agentPreset: preset })
          } catch (error) {
            presetState = `${presetState}; selection failed: ${error instanceof Error ? error.message : String(error)}`
          }
        }

        // Give the session a room-scoped title so the SIDEBAR shows who is under
        // whom. This is presentation only: the hierarchy lives in the title string,
        // not in the session graph, so nothing else in the app changes and another
        // session's view is untouched.
        //
        // Only on the creation pass: a title the user renamed by hand must survive a
        // later `create_room` that merely adopts the same session.
        //
        // The outcome is reported rather than swallowed — a silently missing title is
        // exactly the kind of "it looks like it did nothing" failure that is hard to
        // diagnose from the UI.
        let titleState = 'not-created'
        if (created) {
          const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
          if (titles === undefined || typeof titles.rename !== 'function') {
            titleState = 'service-unavailable'
          } else {
            const isCoordinator = room.coordinator !== undefined
              && room.coordinator.toLowerCase() === member.id.toLowerCase()
            const label = member.name ?? member.id
            try {
              titles.rename(agent.session, `[${room.id}] ${isCoordinator ? '★ ' : ''}${label}`)
              titleState = 'set'
            } catch (error) {
              titleState = `failed: ${error instanceof Error ? error.message : String(error)}`
            }
          }
        }

        // Scope the tools to the member's OWN folder. The session header keeps the room
        // root so the sidebar can group the whole team; this call is what keeps writes
        // inside `root/member`, so two members still cannot trample each other.
        let workdirState = 'room-root'
        if (created && dir !== root) {
          const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
          if (workingDirectory === undefined || typeof workingDirectory.set !== 'function') {
            workdirState = 'room-root (workingDirectory service unavailable)'
          } else {
            try {
              await workingDirectory.set(agent, dir, exec.signal)
              workdirState = dir
            } catch (error) {
              workdirState = `room-root (set failed: ${error instanceof Error ? error.message : String(error)})`
            }
          }
        }

        // Sandbox mode is NOT settable from here.
        //
        // Measured: appending a `permission/preset` event changes the log but NOT the
        // live agent's policy, and a resumed agent still reads the deployment default
        // — `sandboxPolicy` exposes only a reader, so the three-way control in the
        // composer is the only writer. A member therefore keeps the deployment sandbox
        // (`workspace-write` by default) and a dispatcher cannot widen it.

        // Permission preset: the sandbox + approval bundle the composer's selector writes.
        //
        // `permissionPresets.set(session, name)` is the SAME write path the UI uses, and it is
        // what makes `auto` reachable from a dispatch: Auto's fixed bundle is Full access plus
        // the `ask` approval policy, and every tool call is then reviewed by the member's own
        // model before it runs. That is the difference between "a member that cannot write
        // outside its folder" and "a member that can, with a per-call risk gate". Must run
        // BEFORE the brief: the preset has to be recorded before the first turn opens.
        let permissionState = member.permission === undefined ? 'default' : 'pending'
        if (member.permission !== undefined) {
          const presets = typeof ctx.get === 'function' ? ctx.get('permissionPresets') : undefined
          if (presets === undefined || typeof presets.set !== 'function') {
            permissionState = `${member.permission} (permissionPresets unavailable)`
          } else {
            try {
              presets.set(agent.session, member.permission)
              permissionState = member.permission
            } catch (error) {
              permissionState = `${member.permission} (failed: ${error instanceof Error ? error.message : String(error)})`
            }
          }
        }

        // Per-member approval policy.
        //
        // A member runs HEADLESS: an `ask` request waits for a human who may never look
        // at that session, which is the most common way a dispatched member stalls. A
        // room can therefore declare `approval: "never"` per member. The policy is a
        // durable session transition (`approval.setPolicy`), not a creation flag, so it
        // also applies to an adopted member that was created earlier.
        let approvalState = member.approval === undefined ? 'default' : 'pending'
        if (member.approval !== undefined) {
          const approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined
          if (approval === undefined || typeof approval.setPolicy !== 'function') {
            approvalState = `${member.approval} (service unavailable)`
          } else {
            try {
              approval.setPolicy(agent, member.approval)
              approvalState = member.approval
            } catch (error) {
              approvalState = `${member.approval} (failed: ${error instanceof Error ? error.message : String(error)})`
            }
          }
        }

        // Publish this member before its brief runs, for the same reason the room is
        // published before the loop: `report` must already resolve it.
        const roomRecord = liveRooms.get(room.id)
        if (roomRecord !== undefined && !roomRecord.members.some((entry) => entry.sessionId === sessionId)) {
          roomRecord.members.push({
            id: member.id,
            sessionId,
            dir: memberDirectory(member),
        name: member.name ?? member.id,
            // Record the route here, not just in the tool result: `list_rooms` reads this
            // registry, and a live room that reported "deployment default route" for a
            // member that was explicitly put on another provider was simply lying.
            ...route === undefined ? {} : { route: `${route.provider}/${route.model}` },
          })
        }

        const brief = resolvedBriefs.get(member.id.toLowerCase()) ?? member.brief
        let briefDelivered = false
        // One delivery path for the opening brief and for later `send_task` calls, so
        // "delivered" always means the same thing: the turn was observed, not merely
        // requested. See deliverAndObserve for why returning from `followup` proves
        // nothing.
        let briefStatus = 'not-sent'
        if (brief !== undefined && created) {
          const outcome = await deliverAndObserve(
            agent,
            `${memberPreamble({
              roomId: room.id,
              memberId: member.id,
              sessionId,
              dir,
              leaderId: parent.id,
              host: room.host,
              rounds: room.rounds,
            })}\n\n${brief}`,
            Math.max(1000, observeDeadline - Date.now()),
          )
          briefDelivered = true
          briefStatus = outcome.status
        }

        members.push({
          id: member.id,
          sessionId,
          dir,
          ...route === undefined ? {} : { route: `${route.provider}/${route.model}` },
          created,
          briefDelivered,
          briefStatus,
          preset: presetState,
          workdir: workdirState,
          titleState,
          approval: approvalState,
          permission: permissionState,
        })
      }

      // Remember the resolved identities for this process: `send_task` and
      // `read_reply` must be able to take the member id the model just used.
      liveRooms.set(room.id, {
        root,
        // The dispatching session. Recorded so `report` never has to guess a target
        // and so the record survives a restart.
        leader: parent.id,
        ...room.host === undefined ? {} : { host: room.host },
        ...room.rounds === undefined ? {} : { rounds: room.rounds },
        native: nativeReady,
        members: members.map((entry) => ({
          id: entry.id,
          sessionId: entry.sessionId,
          dir: relativeMemberDir(root, entry.dir, entry.id),
          ...entry.route === undefined ? {} : { route: entry.route },
        })),
      })
      await saveRegistry()

      // Optional: group the room as one DSH workspace.
      //
      // OFF by default. Measured: the Host registry accounts the members correctly
      // (`workspace.sessionIds.length === 2`, and it survives a restart), the client's
      // own workspace snapshot carries the same ids, and the sessions are present in its
      // session list — yet the sidebar's workspace navigation renders the group empty and
      // selecting it reveals nothing. Nothing on the plugin side can fix that layer, so a
      // group row would only be a permanently empty folder. Room membership is carried by
      // the `[room]` title prefix, the per-room colour mark in the sidebar and list_rooms.
      const groupRooms = readField(config, 'groupRooms') === true
      const registry = groupRooms && typeof ctx.get === 'function'
        ? ctx.get('workspaceRegistry')
        : undefined
      if (registry !== undefined && typeof registry.create === 'function') {
        try {
          // A room workspace has to READ as a team, not as another project folder.
          // The room id is the identity, so it leads; the coordinator (when the room
          // names one) sits right after it, because that is the session the user will
          // look for first.
          const coordinatorMember = room.coordinator === undefined
            ? undefined
            : members.find((entry) => entry.id.toLowerCase() === room.coordinator.toLowerCase())
          const label = `房间 ${room.id}`
            + (room.name !== undefined && room.name !== room.id ? ` · ${room.name}` : '')
            + (coordinatorMember === undefined ? '' : ` · ${coordinatorMember.id}`)
          let workspace = typeof registry.resolveByPath === 'function'
            ? await registry.resolveByPath(root)
            : undefined
          if (workspace === undefined || workspace === null) {
            workspace = await registry.create(root, label)
          } else if (typeof workspace.rename === 'function') {
            // An adopted room keeps its sessions but takes the current label, so the
            // grouping rule can improve without recreating anything.
            try {
              await workspace.rename(label)
            } catch {
              // A workspace that already carries a user-chosen name must win.
            }
          }
          // Coordinator first, then declaration order: expanding the room shows the
          // person in charge at the top.
          const ordered = [
            ...members.filter((entry) => coordinatorMember !== undefined && entry.id === coordinatorMember.id),
            ...members.filter((entry) => coordinatorMember === undefined || entry.id !== coordinatorMember.id),
          ]
          for (const entry of ordered) {
            if (typeof workspace?.attachSession === 'function') await workspace.attachSession(entry.sessionId)
          }
        } catch (error) {
          // Grouping is presentation: a workspace that cannot be created must not
          // invalidate sessions that already exist and are already usable.
          ctx.logger?.warn?.(`agent-org: could not group room "${room.id}" into a workspace: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      return {
        roomId: room.id,
        root,
        host: room.host ?? 'leader',
        rounds: room.rounds ?? 1,
        members,
      }
    },
  })

  /** Split a recorded `provider/model` route into the two schema fields. */
  function splitRoute(route) {
    if (typeof route !== 'string') return {}
    const slash = route.indexOf('/')
    if (slash <= 0 || slash === route.length - 1) return {}
    return { provider: route.slice(0, slash), model: route.slice(slash + 1) }
  }

  /**
   * Describe one member for both storage kinds, always with live truth.
   */
  const describeMember = (entry) => {
    const agent = entry.sessionId === undefined ? undefined : ctx.agents.get(entry.sessionId)
    return {
      id: entry.id,
      dir: entry.dir,
      hasBrief: entry.hasBrief === true,
      ...entry.name === undefined ? {} : { name: entry.name },
      ...entry.provider === undefined ? {} : { provider: entry.provider },
      ...entry.model === undefined ? {} : { model: entry.model },
      ...entry.sessionId === undefined ? {} : { sessionId: entry.sessionId },
      live: agent !== undefined,
      status: agent === undefined
        ? 'detached'
        : (typeof agent.status === 'string' ? agent.status : 'unknown'),
    }
  }

  ctx.tools.register({
    name: 'list_rooms',
    description: 'List the rooms this deployment defines and, for each member, the folder and model it owns. '
      + 'Read this before calling `create_room`.',
    parameters: LIST_ROOMS_PARAMETERS,
    output: {
      schema: LIST_ROOMS_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: value.count === 0
          ? 'No rooms exist yet. Call create_room with an inline `members` list to create one.'
          : value.rooms.map((room) => {
              const head = `${room.id}${room.name === undefined ? '' : ` (${room.name})`}`
                + ` [${room.source}]`
                + `${room.workspaceSessions === undefined ? '' : ` ws=${String(room.workspaceSessions)}`}`
                + `${room.root === undefined ? '' : ` @ ${room.root}`}`
                + `${room.leader === undefined ? '' : ` — dispatched by ${room.leader}`}`
                + `${room.coordinator === undefined ? '' : ` — coordinator ${room.coordinator}`}`
                + `${room.host === undefined ? '' : ` — host ${room.host}`}`
                + `${room.rounds === undefined ? '' : ` — rounds ${String(room.rounds)}`}`
              const body = room.members.map((member) => `  - ${member.id} (${member.status})`
                + `${member.sessionId === undefined ? '' : ` -> ${member.sessionId}`}`
                + `${member.provider !== undefined && member.model !== undefined
                  ? ` — ${member.provider}/${member.model}`
                  : ' — deployment default route'}`
                + `${member.hasBrief ? '; has brief' : ''}`)
              return [head, ...body].join('\n')
            }).join('\n\n'),
      }],
    },
    isConcurrencySafe: () => true,
    execute() {
      const rooms = []
      const seen = new Set()
      // Read the workspace registry once: the diagnostic below needs it per room.
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      const owned = (rootPath) => {
        if (registry === undefined || typeof registry.list !== 'function' || rootPath === undefined) return undefined
        try {
          const match = registry.list().find((workspace) => workspace.path === resolvePath(rootPath))
          return match === undefined ? undefined : match.sessionIds.length
        } catch {
          return undefined
        }
      }
      for (const room of currentRooms()) {
        seen.add(room.id.toLowerCase())
        const workspaceSessions = owned(room.root)
        rooms.push({
          id: room.id,
          source: 'config',
          ...workspaceSessions === undefined ? {} : { workspaceSessions },
          ...room.name === undefined ? {} : { name: room.name },
          ...room.description === undefined ? {} : { description: room.description },
          ...room.root === undefined ? {} : { root: room.root },
          ...room.coordinator === undefined ? {} : { coordinator: room.coordinator },
          ...room.host === undefined ? {} : { host: room.host },
          ...room.rounds === undefined ? {} : { rounds: room.rounds },
          members: room.members.map((member) => describeMember({
            id: member.id,
            name: member.name,
            dir: memberDirectory(member),
            provider: member.provider,
            model: member.model,
            hasBrief: member.brief !== undefined,
            sessionId: memberSessionId(room, member),
          })),
        })
      }
      for (const [roomId, record] of liveRooms) {
        if (seen.has(roomId.toLowerCase())) continue
        const workspaceSessions = owned(record.root)
        rooms.push({
          id: roomId,
          source: 'live',
          ...workspaceSessions === undefined ? {} : { workspaceSessions },
          ...record.root === undefined ? {} : { root: record.root },
          ...record.leader === undefined ? {} : { leader: record.leader },
          ...record.host === undefined ? {} : { host: record.host },
          ...record.rounds === undefined ? {} : { rounds: record.rounds },
          members: record.members.map((member) => describeMember({
            id: member.id,
            dir: record.root === undefined ? '' : join(record.root, member.id),
            hasBrief: false,
            sessionId: member.sessionId,
            ...splitRoute(member.route),
          })),
        })
      }
      return Promise.resolve({ rooms, count: rooms.length })
    },
  })

  /**
   * Send one more task to an existing member.
   *
   * This is the second half of the dispatch loop: `create_room` hands out the first
   * brief, this hands out every later one. It accepts the member id used with
   * `create_room` or the raw session id, and it revives a member created by an
   * earlier process through `agents.resume` (binding the recorded preset again, or
   * the revived member would come back tool-less).
   */
  const SEND_TASK_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    required: ['to', 'text'],
    properties: {
      to: { type: 'string', description: 'Member id from the room, or the member session id returned by create_room.' },
      text: { type: 'string', description: 'The task itself, as the member should read it.' },
      room: { type: 'string', description: 'Room id, when a member id exists in more than one room.' },
      waitMs: {
        type: 'integer',
        description: 'How long to watch the turn before reporting it as running. Default 10000, max 120000. '
          + 'Use 0 to deliver and return immediately (fire-and-forget); collect with read_reply afterwards.',
      },
      writeScopes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional workspace-relative files or directories the member will touch. Registered on the shared '
          + 'Team task board so overlapping work shows a native write-scope warning; advisory only.',
      },
    },
  }

  const SEND_TASK_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['sessionId', 'resumed', 'status', 'appendedEvents'],
    properties: {
      sessionId: { type: 'string' },
      resumed: { type: 'boolean', description: 'True when the member had to be resumed from disk before delivery.' },
      status: { type: 'string', description: 'done / running / failed: … — the observed outcome, not the delivery call.' },
      appendedEvents: { type: 'integer' },
      taskId: {
        type: 'string',
        description: 'Shared Team task created for this dispatch (what the fleet page shows as a work item), when the '
          + 'calling Session has Team mode enabled.',
      },
    },
  }

  /**
   * Read a member's latest replies.
   *
   * The leader cannot see another Session's conversation, so without this tool the
   * dispatch loop has no return path: the leader would have to ask the user to open
   * the member and paste its answer back.
   */
  const READ_REPLY_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    required: ['from'],
    properties: {
      from: { type: 'string', description: 'Member id from the room, or the member session id.' },
      room: { type: 'string', description: 'Room id, when a member id exists in more than one room.' },
      messages: { type: 'integer', description: 'How many trailing assistant replies to return. Default 3, max 20.' },
    },
  }

  const READ_REPLY_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['sessionId', 'live', 'status', 'lastTurnEnd', 'replies'],
    properties: {
      sessionId: { type: 'string' },
      live: { type: 'boolean', description: 'True when this process still holds the member live.' },
      status: { type: 'string', description: 'Agent status while live, otherwise detached.' },
      lastTurnEnd: { type: 'string', description: 'Kind of the last turn ending: completed, error, aborted, …' },
      lastError: {
        type: 'string',
        description: 'The failure message of the last turn, when it ended with an error. Present so a leader can see '
          + 'WHY a member failed without reading its session log.',
      },
      replies: {
        type: 'array',
        description: 'Trailing assistant text replies, oldest first.',
        items: { type: 'string' },
      },
    },
  }

  assertSchema(SEND_TASK_PARAMETERS, 'send_task.parameters')
  assertSchema(SEND_TASK_OUTPUT, 'send_task.output')
  assertSchema(READ_REPLY_PARAMETERS, 'read_reply.parameters')
  assertSchema(READ_REPLY_OUTPUT, 'read_reply.output')

  ctx.tools.register({
    name: 'send_task',
    description: 'Send one more task to an existing first-level member and report how the delivery went. '
      + 'Accepts the member id used with create_room, or its session id. A native member (the default mode) receives '
      + 'the task through the kernel subagent inbox, so its next answer comes back to this session as an automatic '
      + 'completion notice; a legacy standalone member is resumed and its turn is observed here instead. '
      + 'When the calling Session has Team mode enabled, the dispatch is ALSO registered on the official shared task '
      + 'board and the member is told to claim and complete it — that board is what the fleet page renders as work items.',
    parameters: SEND_TASK_PARAMETERS,
    output: {
      schema: SEND_TASK_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: `${value.sessionId}${value.resumed ? ' (resumed)' : ''}: ${value.status}`
          + `, +${value.appendedEvents} events`
          + (value.taskId === undefined ? '' : `, 工作项 ${value.taskId}`),
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const roomId = typeof args.room === 'string' && args.room.trim().length > 0 ? args.room.trim() : undefined
      await registryReady
      const resolved = resolveMember(args.to, roomId)
      if (resolved === undefined) {
        throw new Error(`agent-org: no member matches "${String(args.to)}". Pass the member session id from create_room, `
          + 'or call create_room first in this process so member ids resolve.')
      }
      const text = String(args.text ?? '')
      const writeScopes = Array.isArray(args.writeScopes)
        ? args.writeScopes.filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
        : []
      // Every dispatch is registered on the OFFICIAL shared Team task board. That board is
      // what dsh-context's fleet page reads for its work items, so without this a dispatch
      // shows up only as a private message and the page invents its own "work item" rows.
      // The board is best-effort: Team mode off, or a model without the team packages, must
      // still receive the task.
      let taskId
      let taskNote = ''
      const teams = typeof ctx.get === 'function' ? ctx.get('agentTeams') : undefined
      if (teams !== undefined
        && typeof teams.createTask === 'function'
        && typeof teams.isEnabled === 'function'
        && exec !== undefined
        && exec.agent !== undefined) {
        try {
          if (teams.isEnabled(exec.agent)) {
            const subject = text.split('\n').find((line) => line.trim().length > 0) ?? '派发任务'
            const task = await teams.createTask(exec.agent, {
              subject: `给 ${String(args.to)}：${subject.trim().slice(0, 80)}`,
              description: text,
              writeScopes,
            }, exec.signal)
            taskId = String(task.id)
          }
        } catch (error) {
          taskNote = ` (shared task not created: ${error instanceof Error ? error.message : String(error)})`
        }
      }
      const deliveredText = taskId === undefined
        ? text
        : [
          `[工作项 ${taskId}] 这条任务已登记在共享任务板上：先用 team_task_update（task_id="${taskId}", action="claim"）`
            + '认领，做完 action="complete"，再用 report 回报结果。',
          '',
          text,
        ].join('\n')
      // Native members first: the kernel owns delivery and the completion notice. A legacy
      // root session is outside the tree, which is exactly the error that falls through.
      const subagents = subagentService()
      let nativeFailure
      if (subagents !== undefined
        && typeof subagents.sendMessage === 'function'
        && exec !== undefined
        && exec.agent !== undefined) {
        try {
          const messageId = await subagents.sendMessage(exec.agent, resolved.sessionId,
            [{ type: 'text', text: deliveredText }], { signal: exec.signal })
          return {
            sessionId: resolved.sessionId,
            resumed: false,
            status: `native subagent message ${String(messageId)} accepted (its answer arrives as a completion notice)`
              + taskNote,
            appendedEvents: 0,
            ...taskId === undefined ? {} : { taskId },
          }
        } catch (error) {
          nativeFailure = error instanceof Error ? error.message : String(error)
        }
      }
      let agent = ctx.agents.get(resolved.sessionId)
      let resumed = false
      if (agent === undefined) {
        const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
        const handle = await ctx.agents.resume({
          resumeSessionId: resolved.sessionId,
          ...presets === undefined || typeof presets.mount !== 'function'
            ? {}
            : { setup: presetSetup(presets, undefined) },
        })
        agent = handle.agent
        resumed = true
      }
      const waitMs = typeof args.waitMs === 'number' ? args.waitMs : 10000
      const outcome = await deliverAndObserve(agent, deliveredText, waitMs)
      return {
        sessionId: resolved.sessionId,
        resumed,
        status: (nativeFailure === undefined
          ? outcome.status
          : `${outcome.status} (native routing unavailable: ${nativeFailure})`) + taskNote,
        appendedEvents: outcome.appended,
        ...taskId === undefined ? {} : { taskId },
      }
    },
  })

  ctx.tools.register({
    name: 'read_reply',
    description: 'Read the latest assistant replies of one member session, so the leader can collect results it '
      + 'dispatched. Works for a live member and, through session persistence, for one created by an earlier process.',
    parameters: READ_REPLY_PARAMETERS,
    output: {
      schema: READ_REPLY_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: [
          `${value.sessionId} — live=${String(value.live)} status=${value.status} lastTurnEnd=${value.lastTurnEnd}`,
          ...value.lastError === undefined ? [] : [`lastError: ${value.lastError}`],
          ...value.replies.length === 0
            ? ['(no assistant reply yet)']
            : value.replies.map((reply, index) => `[${String(index + 1)}] ${reply}`),
        ].join('\n'),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const roomId = typeof args.room === 'string' && args.room.trim().length > 0 ? args.room.trim() : undefined
      await registryReady
      const resolved = resolveMember(args.from, roomId)
      if (resolved === undefined) {
        throw new Error(`agent-org: no member matches "${String(args.from)}". Pass the member session id from create_room.`)
      }
      const limit = typeof args.messages === 'number' && args.messages > 0
        ? Math.min(Math.floor(args.messages), 20)
        : 3
      const agent = ctx.agents.get(resolved.sessionId)
      const events = agent !== undefined
        ? agent.session.snapshotEvents(0, agent.session.seq)
        : await readEventsFromDisk(resolved.sessionId)
      if (events === undefined) {
        throw new Error(`agent-org: member ${resolved.sessionId} is not live and its session log could not be read. `
          + 'Open the session once in the UI, or use send_task to revive it.')
      }
      const replies = []
      let lastTurnEnd = 'none'
      let lastError
      for (const event of events) {
        if (event.type === 'assistant/message') {
          const text = (event.data?.message?.content ?? [])
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('')
            .trim()
          // An assistant step that only calls tools has no text; it is not a reply.
          if (text.length > 0) replies.push(text)
        }
        if (event.type === 'turn/end') {
          const reason = event.data?.reason
          lastTurnEnd = String(reason?.kind ?? 'unknown')
          // Keep the reason of the LATEST failing turn: "error" alone tells a leader
          // nothing actionable, and the message is the whole point of asking.
          lastError = reason?.kind === 'error'
            ? String(reason.error?.message ?? 'unknown model error')
            : undefined
        }
      }
      return {
        sessionId: resolved.sessionId,
        live: agent !== undefined,
        status: agent !== undefined && typeof agent.status === 'string' ? agent.status : 'detached',
        lastTurnEnd,
        ...lastError === undefined ? {} : { lastError },
        replies: replies.slice(Math.max(0, replies.length - limit)),
      }
    },
  })

  /**
   * Report to the dispatcher — the push half of the loop.
   *
   * Deliberately has NO target parameter. The recipient is derived from the room
   * registry (who dispatched this session), so "the report went to the wrong agent"
   * is not a failure mode a model can produce. A subagent does not need this: the
   * kernel's own `send_message` already connects it to its tree, and native room
   * members use that channel for peer coordination. `report` is the dispatcher
   * channel only.
   */
  const REPORT_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    required: ['text'],
    properties: {
      kind: {
        type: 'string',
        enum: ['done', 'blocked', 'ask'],
        description: 'Why you are reporting: a finished delivery (done), a blocker (blocked), or a decision/action only the '
          + 'dispatcher can take (ask). Never report "received", "started", a plan, or progress — that is pure cost.',
      },
      text: {
        type: 'string',
        description: 'What your dispatcher needs to know, in at most 15 lines: the result, the blocker, or the request. '
          + 'There is no target parameter on purpose — the dispatcher is derived from who dispatched you.',
      },
    },
  }

  /**
   * Files this turn wrote or edited, taken from the reporter's own tool calls.
   *
   * The point is evidence, not prose: a member that says "done" is unverifiable, but a
   * member whose report carries `write: <path>` can be checked by the leader without a
   * follow-up question. Only the CURRENT turn counts — an earlier turn's files are
   * already reported.
   * @param session - the reporting member's session.
   * @returns one `tool: path` line per distinct path, in call order.
   */
  function artifactSummary(session) {
    const events = session.snapshotEvents(0, session.seq)
    let turnStart = 0
    for (const event of events) if (event.type === 'turn/start') turnStart = event.seq
    const paths = new Map()
    for (const event of events) {
      if (event.seq <= turnStart || event.type !== 'tool/call') continue
      const name = event.data?.name
      if (name !== 'write' && name !== 'edit' && name !== 'apply_patch') continue
      let args
      try {
        args = JSON.parse(event.data.arguments)
      } catch {
        continue
      }
      const path = args?.file_path ?? args?.path
      if (typeof path === 'string' && path.length > 0) paths.set(path, name)
    }
    return [...paths.entries()].map(([path, tool]) => `${tool}: ${path}`)
  }

  const REPORT_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['delivered', 'leader', 'room', 'kind', 'files', 'pending', 'notified', 'wake'],
    properties: {
      delivered: { type: 'boolean', description: 'The report was stored in the dispatcher inbox.' },
      leader: { type: 'string', description: 'Session that owns the report.' },
      room: { type: 'string' },
      kind: { type: 'string', description: 'The kind recorded with the report: done, blocked, or ask.' },
      files: {
        type: 'array',
        description: 'Files this turn wrote or edited, attached to the report automatically.',
        items: { type: 'string' },
      },
      pending: { type: 'number', description: 'Reports now waiting in that dispatcher inbox.' },
      notified: { type: 'boolean', description: 'Whether the dispatcher was woken with one short notice.' },
      wake: {
        type: 'string',
        description: 'How the notice was delivered: steer (open turn, next step), followup (queued turn), or none.',
      },
    },
  }

  assertSchema(REPORT_PARAMETERS, 'report.parameters')
  assertSchema(REPORT_OUTPUT, 'report.output')

  ctx.tools.register({
    name: 'report',
    description: 'Report a finished delivery, a blocker, or a decision request to the agent that dispatched you. '
      + 'The recipient is derived from the room registry, so a report cannot be addressed to the wrong session. '
      + 'The body lands in that dispatcher inbox and is pulled with collect_reports — it never appears as a user '
      + 'message — and the dispatcher is woken with one short notice. Send at most one short report per handover '
      + 'and never an acknowledgement, plan, or progress note. This tool is not the peer chat channel: in a native '
      + 'room members message each other directly with send_message, and a subagent keeps using send_message to its '
      + 'parent.',
    parameters: REPORT_PARAMETERS,
    output: {
      schema: REPORT_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: `Stored in dispatcher ${value.leader} inbox as ${value.kind}`
          + `${value.files.length === 0 ? '' : ` with ${value.files.length} file artifact(s)`}`
          + ` (${value.pending} pending${value.notified ? ', dispatcher noticed' : ''}).`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      await registryReady
      const caller = exec.agent
      if (caller === undefined) throw new Error('agent-org: report requires a calling agent')
      const found = roomOf(caller.id)
      if (found === undefined) {
        throw new Error('agent-org: this session is not a first-level member of any room. A subagent reports to '
          + 'its own parent with send_message; only room members report through this tool.')
      }
      const leaderId = found.room.leader
      const kind = args.kind === 'blocked' || args.kind === 'ask' ? args.kind : 'done'
      const files = artifactSummary(caller.session)
      if (leaderId === undefined) {
        throw new Error(`agent-org: room "${found.roomId}" has no recorded dispatcher. Run create_room once more `
          + 'for this room so the leader session gets recorded.')
      }
      // The inbox is the receipt. It works whether or not the dispatcher is live, so a
      // report can no longer be lost by a closed session, and the dispatcher is woken
      // only while idle — a busy dispatcher pulls with `collect_reports` instead of
      // receiving user steering.
      await inboxReady
      const record = {
        at: Date.now(),
        kind,
        room: found.roomId,
        from: found.member.id,
        session: caller.id,
        files: files.map((entry) => String(entry)),
        text: String(args.text ?? '').slice(0, 8000),
      }
      const rows = reportInbox.get(leaderId) ?? []
      rows.push(record)
      reportInbox.set(leaderId, rows.slice(-REPORT_KEEP))
      await saveInbox()
      const pending = reportInbox.get(leaderId)?.length ?? 1
      let notified = false
      let wake = 'none'
      const leader = ctx.agents.get(leaderId)
      if (leader !== undefined) {
        // The notice must reach a RUNNING dispatcher at its NEXT STEP.
        //
        // `followup` only queues for a later turn: DSH renders that as a queued draft
        // ("Cmd/Ctrl+Enter 插话发送") that a human has to release, which is exactly the
        // reported symptom — the member finished, the leader kept waiting, and the
        // notice sat in the composer. `steer` is the primitive the UI's own 插话 button
        // uses, so an open turn gets the line at its next step; an idle dispatcher has
        // no step to steer and falls back to `followup`, which starts a turn.
        const notice = createUserMessage({
          content: [{
            type: 'text',
            text: `[agent-org inbox] ${pending} 条代理回报待取（最新：${record.room}/${record.from} · ${kind}）`
              + ' → 调 collect_reports 取正文',
          }],
          source: { kind: 'user' },
        })
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        let turnOpen = false
        try {
          turnOpen = agents !== undefined && typeof agents.turnBoundaryOf === 'function'
            && agents.turnBoundaryOf(leader.session).openTurnStartSeq !== null
        } catch {
          turnOpen = false
        }
        const steer = typeof leader.steer === 'function' ? leader.steer.bind(leader) : undefined
        try {
          if (turnOpen && steer !== undefined) {
            steer(notice)
            wake = 'steer'
          } else {
            leader.followup(notice)
            wake = 'followup'
          }
          notified = true
        } catch {
          try {
            leader.followup(notice)
            wake = 'followup (steer failed)'
            notified = true
          } catch {
            wake = 'none'
            notified = false
          }
        }
      }
      return { delivered: true, leader: leaderId, room: found.roomId, kind, files, pending, notified, wake }
    },
  })

  /**
   * The pull half of the report loop.
   *
   * A report body never enters the dispatcher's conversation as user input: it waits in
   * the inbox until the dispatcher asks for it, and arrives here as an ordinary tool
   * result. This is also what makes several members reporting at once cost exactly one
   * read instead of N interleaved turns.
   */
  const COLLECT_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    properties: {
      room: {
        type: 'string',
        description: 'Only drain the reports of this room id. Omit to drain every room.',
      },
    },
  }

  const COLLECT_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['count', 'reports'],
    properties: {
      count: { type: 'number' },
      reports: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['at', 'kind', 'room', 'from', 'session', 'files', 'text'],
          properties: {
            at: { type: 'number', description: 'Milliseconds since the epoch the report was accepted.' },
            kind: { type: 'string', description: 'done, blocked, or ask.' },
            room: { type: 'string' },
            from: { type: 'string', description: 'Member id that reported.' },
            session: { type: 'string', description: 'Reporting session id.' },
            files: { type: 'array', items: { type: 'string' } },
            text: { type: 'string', description: 'The report body, as the member wrote it.' },
          },
        },
      },
    },
  }

  assertSchema(COLLECT_PARAMETERS, 'collect_reports.parameters')
  assertSchema(COLLECT_OUTPUT, 'collect_reports.output')

  ctx.tools.register({
    name: 'collect_reports',
    description: 'Take every report first-level members pushed to THIS session and clear them from the inbox. '
      + 'They arrive as a tool result instead of as user messages, so a report never looks like the user said it. '
      + 'Call it when a short inbox notice arrives, and again before dispatching follow-ups. Reports survive restarts.',
    parameters: COLLECT_PARAMETERS,
    output: {
      schema: COLLECT_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: value.count === 0
          ? 'No pending reports.'
          : value.reports
            .map((row) => `[${row.kind}] room=${row.room} from=${row.from} session=${row.session} `
              + `at=${new Date(row.at).toISOString()}`
              + `${row.files.length === 0
                ? ''
                : `\nfiles:\n${row.files.map((entry) => `  - ${entry}`).join('\n')}`}`
              + `\n${row.text}`)
            .join('\n\n---\n\n'),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      await inboxReady
      const caller = exec.agent
      if (caller === undefined) throw new Error('agent-org: collect_reports requires a calling agent')
      const wanted = typeof args.room === 'string' ? args.room.trim().toLowerCase() : ''
      const rows = reportInbox.get(caller.id) ?? []
      const taken = wanted.length === 0
        ? rows
        : rows.filter((row) => row.room.toLowerCase() === wanted)
      if (taken.length > 0) {
        const left = rows.filter((row) => !taken.includes(row))
        if (left.length === 0) reportInbox.delete(caller.id)
        else reportInbox.set(caller.id, left)
        await saveInbox()
      }
      return { count: taken.length, reports: taken }
    },
  })

  /**
   * Delete one room and everything that only existed for it.
   *
   * A test room leaves four kinds of residue: the registry entry, the member session
   * logs, the per-room Workspace the sidebar lists, and the root folder. Doing this by
   * hand is how a "temporary" room becomes permanent clutter, so it is one guarded
   * call: the caller must type `delete <roomId>`, and a session that belongs to the
   * room may not delete it. Live member sessions are skipped rather than killed —
   * deleting an open session's log would corrupt a running agent.
   */
  const DELETE_ROOM_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    required: ['room', 'confirm'],
    properties: {
      room: { type: 'string', description: 'Room id to delete.' },
      confirm: {
        type: 'string',
        description: 'Type exactly "delete <roomId>" — the destructive step is deliberate and typed.',
      },
      removeFolder: {
        type: 'boolean',
        description: 'Also delete the room root folder. Default false (keep the files).',
      },
    },
  }

  const DELETE_ROOM_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['room', 'sessions', 'workspace', 'folder', 'warnings'],
    properties: {
      room: { type: 'string' },
      sessions: { type: 'array', items: { type: 'string' }, description: 'Member ids whose session log was removed.' },
      workspace: { type: 'string', description: 'Workspace title deleted, or "none".' },
      folder: { type: 'string', description: 'Folder removed, or "kept".' },
      warnings: { type: 'array', items: { type: 'string' } },
    },
  }

  assertSchema(DELETE_ROOM_PARAMETERS, 'delete_room.parameters')
  assertSchema(DELETE_ROOM_OUTPUT, 'delete_room.output')

  ctx.tools.register({
    name: 'delete_room',
    description: 'Delete one room: its registry entry, its member session logs, the Workspace the sidebar shows for '
      + 'it, and optionally its root folder. Guarded by a typed confirmation and refused for a session that belongs '
      + 'to the room. Live member sessions are skipped, never killed.',
    parameters: DELETE_ROOM_PARAMETERS,
    output: {
      schema: DELETE_ROOM_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: `Deleted room ${value.room}: ${String(value.sessions.length)} session log(s)`
          + `${value.workspace === 'none' ? '' : `, workspace "${value.workspace}"`}`
          + `, folder ${value.folder}`
          + `${value.warnings.length === 0 ? '' : `\nWarnings:\n${value.warnings.map((w) => `- ${w}`).join('\n')}`}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      await registryReady
      const roomId = String(args.room ?? '').trim()
      const record = liveRooms.get(roomId)
      if (record === undefined) throw new Error(`agent-org: unknown room "${roomId}" (list_rooms shows the live ones)`)
      if (String(args.confirm ?? '') !== `delete ${roomId}`) {
        throw new Error(`agent-org: pass confirm: "delete ${roomId}" to authorize deleting this room`)
      }
      const caller = exec.agent
      // Only membership blocks this: deleting a room whose LEADER is the caller is the
      // normal cleanup path (the leader session survives), while a member deleting its own
      // room would delete its own session log underneath itself.
      if (caller !== undefined && record.members.some((member) => member.sessionId === caller.id
        && member.retired !== true)) {
        throw new Error('agent-org: this session is a member of that room; another session must delete it')
      }
      const warnings = []
      const deleted = []

      // Session logs: one directory per session. The persistence service knows the exact
      // location, which beats re-deriving the JSONL backend's path encoding here.
      const locations = new Map()
      const headers = new Map()
      const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined
      if (persistence !== undefined && typeof persistence.list === 'function') {
        try {
          for (const snapshot of await persistence.list()) {
            const path = snapshot?.location?.path
            if (typeof path === 'string' && path.length > 0) locations.set(snapshot.header.id, path)
            if (snapshot?.header !== undefined) headers.set(snapshot.header.id, snapshot.header)
          }
        } catch (error) {
          warnings.push(`session locations unavailable: ${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        warnings.push('sessionPersistence unavailable: session logs kept')
      }
      for (const member of record.members) {
        if (ctx.agents.get(member.sessionId) !== undefined) {
          warnings.push(`${member.id}: session is live, log kept`)
          continue
        }
        const path = locations.get(member.sessionId)
        if (path === undefined) {
          warnings.push(`${member.id}: no stored location, log kept`)
          continue
        }
        try {
          await rm(path, { recursive: true, force: true })
          deleted.push(member.id)
        } catch (error) {
          warnings.push(`${member.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // A converted room's leader is a FORK made by a promotion (`isSeeded`), not the
      // user's original session: it belongs to the room and must go with it.
      const leaderId = record.leader
      if (typeof leaderId === 'string' && (caller === undefined || leaderId !== caller.id)
        && headers.get(leaderId)?.isSeeded === true) {
        if (ctx.agents.get(leaderId) !== undefined) {
          warnings.push('leader: session is live, log kept')
        } else {
          const path = locations.get(leaderId)
          if (path === undefined) {
            warnings.push('leader: no stored location, log kept')
          } else {
            try {
              await rm(path, { recursive: true, force: true })
              deleted.push(leaderId)
            } catch (error) {
              warnings.push(`leader: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
      }

      // The sidebar Workspace, when this room ever created one.
      let workspace = 'none'
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      if (registry !== undefined && typeof registry.resolveByPath === 'function' && typeof registry.delete === 'function'
        && typeof record.root === 'string') {
        try {
          const found = await registry.resolveByPath(record.root)
          if (found !== undefined && found !== null) {
            await registry.delete(found.id)
            workspace = typeof found.title === 'string' ? found.title : String(found.id)
          }
        } catch (error) {
          warnings.push(`workspace: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      liveRooms.delete(roomId)
      await saveRegistry()

      // The folder, only when asked and only when it is not an ancestor of the caller.
      let folder = 'kept'
      if (args.removeFolder === true && typeof record.root === 'string' && isAbsolute(record.root)) {
        const root = resolvePath(record.root)
        const cwd = caller?.session?.header?.cwd
        if (typeof cwd === 'string' && (root === resolvePath(cwd) || cwd.startsWith(root + sep))) {
          warnings.push('folder kept: it contains the calling session working directory')
        } else {
          try {
            await rm(root, { recursive: true, force: true })
            folder = root
          } catch (error) {
            warnings.push(`folder: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }

      return { room: roomId, sessions: deleted, workspace, folder, warnings }
    },
  })

  /**
   * Remove Workspaces that outlive their rooms.
   *
   * `delete_room` removes the Workspace a room still points at, but an experiment that
   * was cleaned up before this tool existed leaves only the sidebar row behind. This is
   * the one remaining destructive step, guarded by its own typed confirmation and by
   * exact-path matching (a path is deleted only when a Workspace is registered for it).
   */
  const PRUNE_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    required: ['paths', 'confirm'],
    properties: {
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Exact workspace root paths whose Workspace rows should be deleted.',
      },
      confirm: { type: 'string', description: 'Type exactly "prune workspaces".' },
    },
  }

  const PRUNE_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['deleted', 'warnings'],
    properties: {
      deleted: { type: 'array', items: { type: 'string' }, description: 'Deleted workspace titles.' },
      warnings: { type: 'array', items: { type: 'string' } },
    },
  }

  assertSchema(PRUNE_PARAMETERS, 'prune_workspaces.parameters')
  assertSchema(PRUNE_OUTPUT, 'prune_workspaces.output')
  ctx.tools.register({
    name: 'prune_workspaces',
    description: 'Delete the sidebar Workspace rows for the given exact root paths, for workspaces whose room is '
      + 'already gone. Guarded by a typed confirmation; a path with no registered Workspace is reported, not invented.',
    parameters: PRUNE_PARAMETERS,
    output: {
      schema: PRUNE_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: `Deleted ${String(value.deleted.length)} workspace(s)`
          + `${value.deleted.length === 0 ? '' : `: ${value.deleted.join(', ')}`}`
          + `${value.warnings.length === 0 ? '' : `\nWarnings:\n${value.warnings.map((w) => `- ${w}`).join('\n')}`}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      if (String(args.confirm ?? '') !== 'prune workspaces') {
        throw new Error('agent-org: pass confirm: "prune workspaces" to authorize this')
      }
      const paths = Array.isArray(args.paths) ? args.paths.filter((entry) => typeof entry === 'string') : []
      if (paths.length === 0) throw new Error('agent-org: `paths` must name at least one workspace root')
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      if (registry === undefined || typeof registry.resolveByPath !== 'function' || typeof registry.delete !== 'function') {
        throw new Error('agent-org: workspaceRegistry with resolveByPath/delete is unavailable')
      }
      const deleted = []
      const warnings = []
      for (const path of paths) {
        try {
          const found = await registry.resolveByPath(path)
          if (found === undefined || found === null) {
            warnings.push(`${path}: no workspace registered at that path`)
            continue
          }
          const title = typeof found.title === 'string' && found.title.length > 0 ? found.title : String(found.id)
          await registry.delete(found.id)
          deleted.push(title)
        } catch (error) {
          warnings.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return { deleted, warnings }
    },
  })

  // ---------------------------------------------------------- subagent policy

  /**
   * The durable per-Session allowlist the subagent tools check before they let a
   * model pick an explicit child route.
   *
   * The official settings row records this decision only for a Session's first
   * fresh moment (`agent/created`, `firstLiveSeq === 0`). A Session that was
   * already running when the setting was turned on — or one resumed from a log
   * that predates it — never gets the event, so the tool falls back to "only the
   * parent route" and rejects every explicit child model. `subagent_policy` appends
   * the missing decision to the calling Session, and the `agent/created` listener
   * below backfills future top-level Sessions; children still inherit their
   * parent's decision through the official settings package.
   */

  /** Read the allowlist already recorded on one Session, or undefined. */
  function recordedPolicy(session) {
    const events = typeof session?.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : typeof session?.ownEvents === 'function' ? session.ownEvents() : []
    for (const event of events) {
      if (event?.type === 'subagent/model-selection-policy') {
        const routes = event.data?.allowedModels
        return Array.isArray(routes) ? routes : undefined
      }
    }
    return undefined
  }

  /** The settings owner's current selection, when the official row is mounted. */
  function configuredPolicy() {
    const service = typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined
    if (service === undefined || typeof service.current !== 'function') return undefined
    try {
      const current = service.current()
      if (current === null || typeof current !== 'object') return undefined
      return {
        enabled: current.enabled === true,
        allowedModels: Array.isArray(current.allowedModels) ? current.allowedModels : [],
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-agent-org] subagentModelSelection.current failed: ${messageOf(error)}`)
      return undefined
    }
  }

  /** Validate a caller-supplied route list. */
  function normalizeRoutes(value) {
    if (!Array.isArray(value) || value.length === 0) throw new Error('routes 至少需要一条 {provider, model}')
    const seen = new Set()
    return value.map((route, index) => {
      if (route === null || typeof route !== 'object' || Array.isArray(route)) {
        throw new Error(`routes[${String(index)}] 必须是对象`)
      }
      const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
      const model = typeof route.model === 'string' ? route.model.trim() : ''
      if (provider === '' || model === '') throw new Error(`routes[${String(index)}] 需要非空 provider 和 model`)
      const key = `${provider}/${model}`
      if (seen.has(key)) throw new Error(`routes 重复：${key}`)
      seen.add(key)
      return { provider, model }
    })
  }

  /** Append the allowlist to a Session that has none; returns the applied routes. */
  function recordPolicy(session, routes) {
    if (routes.length === 0) throw new Error('没有可记录的模型路由')
    const event = session.append('subagent/model-selection-policy', { allowedModels: routes })
    if (event === undefined) throw new Error('Session 拒绝记录策略事件')
    return routes
  }

  /** Backfill future top-level Sessions that start without a decision. */
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent
      if (agent?.session?.header?.origin === 'subagent') return
      syncOfficialPolicy(agent?.session)
    })
  }

  /** Whether two allowlists name the same routes (order-insensitive). */
  function sameRouteList(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    const routeKey = (route) => `${String(route?.provider ?? '')}/${String(route?.model ?? '')}`
    const a = left.map(routeKey).sort()
    const b = right.map(routeKey).sort()
    return a.every((item, index) => item === b[index])
  }

  /** Follow the official subagent model selection on one Session. */
  const followOfficialSubagentModels = readField(config, 'followOfficialSubagentModels') !== false
  function syncOfficialPolicy(session) {
    if (!followOfficialSubagentModels) return
    if (session === undefined || typeof session.append !== 'function') return
    const configured = configuredPolicy()
    if (configured === undefined || !configured.enabled || configured.allowedModels.length === 0) return
    const routes = configured.allowedModels.map((route) => ({ provider: route.provider, model: route.model }))
    const recorded = recordedPolicy(session)
    if (recorded !== undefined && sameRouteList(recorded, routes)) return
    try {
      session.append('subagent/model-selection-policy', { allowedModels: routes })
      ctx.logger?.info?.(`[dsh-agent-org] 子代理模型白名单已跟随官方设置（${String(routes.length)} 条路由）`)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-agent-org] 跟随官方子代理模型设置失败：${messageOf(error)}`)
    }
  }

  const POLICY_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['status', 'apply'],
        description: 'status 查看本会话是否已有子代理模型白名单；apply 把设置里的白名单补写到本会话（或使用 routes）。',
      },
      routes: {
        type: 'array',
        description: '可选：显式路由列表；省略时用「设置 → 子代理 → 模型选择」里已授权的模型。',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['provider', 'model'],
          properties: {
            provider: { type: 'string' },
            model: { type: 'string' },
          },
        },
      },
    },
  }

  const POLICY_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['applied', 'routes', 'enabled', 'message'],
    properties: {
      applied: { type: 'boolean', description: '本会话现在是否有可用的子代理模型白名单。' },
      routes: { type: 'array', items: { type: 'string' }, description: '已记录/已应用的路由 "provider/model"。' },
      enabled: { type: 'boolean', description: '设置里的「允许 Agent 为子智能体选择模型」是否开启。' },
      message: { type: 'string' },
    },
  }

  assertSchema(POLICY_PARAMETERS, 'subagent_policy.parameters')
  assertSchema(POLICY_OUTPUT, 'subagent_policy.output')

  ctx.tools.register({
    name: 'subagent_policy',
    description: 'Fix or inspect the per-Session subagent model allowlist. The official settings row records this only '
      + 'when a Session starts; this tool appends the same durable decision to the CURRENT Session so an explicit '
      + 'child route (e.g. workbuddy/hy4flash-free) stops being rejected with "not allowed for this Session" without '
      + 'starting a new conversation. `action: "apply"` copies the models enabled under 设置 → 子代理 → 模型选择 '
      + '(or an explicit routes array); `action: "status"` only reports. It does not change the global setting.',
    parameters: POLICY_PARAMETERS,
    output: {
      schema: POLICY_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: value.message,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const session = exec?.agent?.session
      if (session === undefined) throw new Error('subagent_policy 需要在一个 agent 会话里调用')
      const action = typeof args.action === 'string' ? args.action.trim() : 'status'
      const configured = configuredPolicy()
      const enabled = configured?.enabled === true
      const existing = recordedPolicy(session)
      if (action === 'status') {
        const routes = existing ?? []
        return {
          applied: existing !== undefined,
          routes: routes.map((route) => `${route.provider}/${route.model}`),
          enabled,
          message: [
            existing === undefined
              ? '本会话还没有子代理模型白名单：显式选择子代理模型会被拒绝（只能继承父路由）。'
              : '本会话已有子代理模型白名单。',
            `设置里的开关：${enabled ? '已开启' : '未开启'}`
              + (enabled ? `，授权 ${String(configured.allowedModels.length)} 条路由` : ''),
            ...(existing === undefined ? ['用 action: "apply" 把设置里的白名单补写到本会话。'] : []),
          ].join('\n'),
        }
      }
      if (action !== 'apply') throw new Error(`agent-org: unknown action "${action}" (expected "status" or "apply")`)
      if (existing !== undefined) {
        return {
          applied: true,
          routes: existing.map((route) => `${route.provider}/${route.model}`),
          enabled,
          message: `本会话已有子代理模型白名单，未重复写入：\n${existing.map((route) => `- ${route.provider}/${route.model}`).join('\n')}`,
        }
      }
      const routes = args.routes !== undefined
        ? normalizeRoutes(args.routes)
        : configured !== undefined && configured.enabled ? configured.allowedModels : []
      if (routes.length === 0) {
        throw new Error(enabled
          ? '设置里没有授权任何模型：先在「设置 → 子代理 → 模型选择」勾选模型，或给 routes 传 {provider, model}。'
          : '设置里「允许 Agent 为子智能体选择模型」未开启：先打开它，或给 routes 传 {provider, model}。')
      }
      recordPolicy(session, routes)
      return {
        applied: true,
        routes: routes.map((route) => `${route.provider}/${route.model}`),
        enabled,
        message: `已把子代理模型白名单写入本会话（立即生效，无需新开会话）：\n${routes.map((route) => `- ${route.provider}/${route.model}`).join('\n')}`,
      }
    },
  })

  // ---------------------------------------------------------- room rounds

  /**
   * Per-room discussion state for `room_round`.
   *
   * Members only see their own conversation, so round N's prompt must carry round
   * N-1's answers; the leader's context does not need to. State is per process and
   * per room, and is reset when the user starts over.
   */
  const roomRuns = new Map()

  /** Latest assistant text one agent produced after `fromSeq` (empty when none). */
  function assistantTextSince(agent, fromSeq) {
    let text = ''
    try {
      for (const event of agent.session.snapshotEvents(fromSeq, agent.session.seq)) {
        if (event?.type !== 'assistant/message') continue
        const content = event.data?.message?.content
        if (!Array.isArray(content)) continue
        const parts = content
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text.trim())
          .filter((part) => part !== '')
        if (parts.length > 0) text = parts.join('\n')
      }
    } catch {
      // An unreadable snapshot must not hide the turn outcome already observed.
    }
    return text
  }

  /**
   * The event seq a member will append after: the live tail, or the persisted tail
   * when the member is detached.
   *
   * A detached native member has no in-memory Agent, so its seq baseline must come
   * from the session log; otherwise the round answer cannot be told apart from the
   * opening brief that is already in the log.
   */
  async function memberBaselineSeq(sessionId) {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined) return live.session.seq
    const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined
    if (persistence === undefined || typeof persistence.open !== 'function') return 0
    let handle
    try {
      handle = await persistence.open(sessionId, 'read')
      const whole = await handle.read(0)
      const events = Array.isArray(whole?.events) ? whole.events : []
      const last = events[events.length - 1]
      return Number.isFinite(last?.seq) ? last.seq : events.length
    } catch {
      return 0
    } finally {
      try {
        await handle?.close?.()
      } catch {
        // A read handle that fails to close must not hide the events already read.
      }
    }
  }

  /** The assistant text and turn/end produced after one delivered room message. */
  function roomTurnSnapshot(agent, baselineSeq, deliveredAt) {
    let text = ''
    let ended
    try {
      for (const event of agent.session.snapshotEvents(0, agent.session.seq)) {
        const seq = Number.isFinite(event?.seq) ? event.seq : 0
        const time = Number.isFinite(event?.time) ? event.time : 0
        if (seq <= baselineSeq && time < deliveredAt) continue
        if (event.type === 'assistant/message') {
          const content = event.data?.message?.content
          if (!Array.isArray(content)) continue
          const parts = content
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text.trim())
            .filter((part) => part !== '')
          if (parts.length > 0) text = parts.join('\n')
        } else if (event.type === 'turn/end') {
          ended = event
        }
      }
    } catch {
      // A snapshot that fails must not hide the turn outcome already observed.
    }
    return { text, ended }
  }

  /**
   * Deliver one round message to one member and wait for that turn's answer.
   *
   * Two failures this handles, both seen live: a member still answering its opening
   * brief (so it is not idle yet), and a member whose turn already ended and whose
   * Agent is therefore detached (so `agents.get` answers undefined). Delivery always
   * goes through the kernel transport first — it can resume a detached child; only a
   * legacy standalone member falls back to resume + followup.
   */
  async function runRoomTurn({ parent, member, text, waitMs, signal, nativeTree }) {
    const sessionId = member.sessionId
    const readyDeadline = Date.now() + 30000
    for (;;) {
      const live = ctx.agents.get(sessionId)
      if (live === undefined) break
      if (typeof live.status !== 'string' || live.status !== 'running') break
      if (Date.now() >= readyDeadline) break
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
    }
    const baselineSeq = await memberBaselineSeq(sessionId)
    const deliveredAt = Date.now()
    let deliveryFailure
    let agent = ctx.agents.get(sessionId)
    const subagents = subagentService()
    let delivered = false
    // Native members are reached through the kernel tree; sessions-mode members (and
    // every member of a converted room) are independent ROOT sessions, so they must
    // be resumed and prompted through the ordinary path.
    if (nativeTree === true && subagents !== undefined && typeof subagents.sendMessage === 'function') {
      try {
        await subagents.sendMessage(parent, sessionId, [{ type: 'text', text }], { signal })
        delivered = true
      } catch (error) {
        deliveryFailure = messageOf(error)
      }
    }
    if (!delivered) {
      try {
        if (agent === undefined) {
          const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
          const handle = await ctx.agents.resume({
            resumeSessionId: sessionId,
            ...presets === undefined || typeof presets.mount !== 'function'
              ? {}
              : { setup: presetSetup(presets, undefined) },
          })
          agent = handle.agent
        }
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        deliveryFailure = undefined
      } catch (error) {
        deliveryFailure = messageOf(error)
      }
    }
    if (deliveryFailure !== undefined) return { status: `failed: ${deliveryFailure}`, text: '' }
    // A detached child is resumed by the kernel: wait for its Agent to appear.
    agent = await waitForAgent(sessionId, 20000)
    if (agent === undefined) return { status: 'offline', text: '' }
    const deadline = Date.now() + waitMs
    let text2 = ''
    let ended
    while (Date.now() < deadline) {
      const snapshot = roomTurnSnapshot(agent, baselineSeq, deliveredAt)
      text2 = snapshot.text
      ended = snapshot.ended
      if (ended !== undefined) break
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
    }
    const reason = ended?.data?.reason
    const status = reason !== undefined
      ? (reason.kind === 'completed' ? 'done' : `ended: ${String(reason.kind)}`)
      : text2 !== ''
        ? 'done (turn not closed in time)'
        : 'running'
    return { status, text: text2 }
  }

  /** Resolve one live room by id or display name, defaulting to the only one. */
  async function liveRoomFor(requested) {
    await registryReady
    const entries = [...liveRooms.entries()].filter(([, record]) => Array.isArray(record.members) && record.members.length > 0)
    const wanted = typeof requested === 'string' ? requested.trim() : ''
    if (wanted === '') {
      if (entries.length === 1) return { roomId: entries[0][0], record: entries[0][1] }
      if (entries.length === 0) {
        throw new Error('agent-org: no live room in this process — call create_room first (a config-only room has no sessions yet).')
      }
      const known = entries.map(([id]) => `"${id}"`).join(', ')
      throw new Error(`agent-org: this process holds ${String(entries.length)} live rooms, so \`room\` is required. Known: ${known}`)
    }
    const byId = entries.find(([id]) => id.toLowerCase() === wanted.toLowerCase())
    if (byId !== undefined) return { roomId: byId[0], record: byId[1] }
    const configured = resolveRoom(currentRooms(), wanted)
    if (configured !== undefined) {
      const hit = entries.find(([id]) => id.toLowerCase() === configured.id.toLowerCase())
      if (hit !== undefined) return { roomId: hit[0], record: hit[1] }
    }
    const known = entries.length === 0 ? '(none)' : entries.map(([id]) => `"${id}"`).join(', ')
    throw new Error(`agent-org: unknown live room "${wanted}". Known live rooms: ${known}`)
  }

  /** Clip one member answer for the next round's prompt. */
  function clipRoundText(text, limit) {
    const value = typeof text === 'string' ? text.trim() : ''
    return value.length <= limit ? value : `${value.slice(0, limit)}…`
  }

  const ROOM_ROUND_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    properties: {
      room: {
        type: 'string',
        description: 'Room id (or display name). May be omitted when this process holds exactly one live room.',
      },
      message: {
        type: 'string',
        description: 'What you (the host) say to the room this round: the user\'s message on round 1, then your own '
          + 'contribution or steering for later rounds. Every member receives it together with the previous round\'s '
          + 'answers; the host itself is not prompted.',
      },
      round: {
        type: 'integer',
        description: 'Explicit round number. Omit to advance to the next round automatically (1-based).',
      },
      members: {
        type: 'string',
        description: 'Optional comma-separated member ids that speak this round, in order. The host is always moved '
          + 'to the end. Default: every member in room order.',
      },
      waitMs: {
        type: 'integer',
        description: 'How long to watch each member turn before reporting it as running. Default 120000, max 600000.',
      },
    },
  }

  const ROOM_ROUND_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['room', 'round', 'rounds', 'host', 'replies'],
    properties: {
      room: { type: 'string' },
      round: { type: 'integer', description: 'The round that just ran.' },
      rounds: { type: 'integer', description: 'Maximum rounds this room allows.' },
      host: { type: 'string', description: 'Who speaks last: a member id, or "leader".' },
      replies: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['memberId', 'status'],
          properties: {
            memberId: { type: 'string' },
            status: { type: 'string', description: 'done / running / failed / offline — the observed outcome.' },
            text: { type: 'string', description: 'The member\'s answer for this round.' },
          },
        },
      },
    },
  }

  assertSchema(ROOM_ROUND_PARAMETERS, 'room_round.parameters')
  assertSchema(ROOM_ROUND_OUTPUT, 'room_round.output')

  ctx.tools.register({
    name: 'room_round',
    description: 'Drive ONE round of a room discussion. Every non-host member speaks in room order and the host '
      + '(a member, or you — the creating session — by default) speaks last; each member receives your message plus '
      + 'the previous round\'s answers, and this tool WAITS for every turn to finish before returning their answers. '
      + 'Then you answer the room, and call it again for the next round until the room\'s round limit is reached. '
      + 'After the final round: if the host is you (the default), wrap the discussion up for the user yourself; if '
      + 'the host is a member, that member spoke last — relay its closing answer as the wrap-up.',
    parameters: ROOM_ROUND_PARAMETERS,
    output: {
      schema: ROOM_ROUND_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: [
          `Room ${value.room} — round ${String(value.round)}/${String(value.rounds)}, host=${value.host}`,
          ...value.replies.map((reply) => `- ${reply.memberId} (${reply.status}):`
            + `${reply.text === undefined || reply.text === '' ? ' (no text)' : `\n${reply.text}`}`),
          value.round < value.rounds
            ? ''
            : value.host === 'leader'
              ? 'This was the last allowed round: do not call room_round again — wrap up for the user now.'
              : `This was the last allowed round: host ${String(value.host)} spoke last — relay its closing answer as the wrap-up.`,
        ].filter((line) => line !== '').join('\n'),
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('room_round requires a calling agent')
      const { roomId, record } = await liveRoomFor(args.room)
      if (typeof record.leader === 'string' && record.leader !== parent.id) {
        throw new Error(`agent-org: room "${roomId}" belongs to leader ${record.leader}, not to ${parent.id}. `
          + 'Only the session that created the room can drive its rounds.')
      }
      const rounds = Number.isInteger(record.rounds) && record.rounds > 0 ? Math.min(record.rounds, MAX_ROOM_ROUNDS) : 1
      const state = roomRuns.get(roomId) ?? { round: 0, task: '', lastMessages: [] }
      const round = Number.isInteger(args.round) ? args.round : state.round + 1
      if (round < 1) throw new Error('agent-org: `round` must be 1 or greater')
      if (round > rounds) {
        throw new Error(`agent-org: room "${roomId}" allows at most ${String(rounds)} round(s); round ${String(round)} `
          + 'is not allowed. Do not call room_round again — wrap up for the user now.')
      }
      const message = typeof args.message === 'string' ? args.message.trim() : ''
      const task = message !== '' ? message : state.task
      if (task === '') {
        throw new Error('agent-org: `message` is required on the first round (the user\'s message or your brief).')
      }
      const hostId = record.host === undefined || record.host === 'leader' ? undefined : record.host
      const wanted = typeof args.members === 'string'
        ? args.members.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
        : []
      let order = record.members.map((member) => member.id)
      if (wanted.length > 0) {
        const known = new Set(order.map((id) => id.toLowerCase()))
        for (const entry of wanted) {
          if (!known.has(entry.toLowerCase())) {
            throw new Error(`agent-org: \`members\` names "${entry}", but room "${roomId}" has no such member. Members: ${order.join(', ')}`)
          }
        }
        order = order.filter((id) => wanted.some((entry) => entry.toLowerCase() === id.toLowerCase()))
      }
      // The host always speaks last, whether it is a member or the leader.
      if (hostId !== undefined) {
        order = [...order.filter((id) => id !== hostId), hostId]
      }
      // A promoted leader is also a member. It must not be prompted by its own
      // room_round: it is the caller, and its speech is the reply it writes after
      // this tool returns. Prompting it would start a second, nested turn and
      // deadlock the round on its own answer.
      if (hostId !== undefined) {
        const hostMember = record.members.find((member) => member.id === hostId)
        if (hostMember !== undefined && hostMember.sessionId === parent.id) {
          order = order.filter((id) => id !== hostId)
        }
      }
      const waitMs = Number.isInteger(args.waitMs) && args.waitMs > 0
        ? Math.min(args.waitMs, 600000)
        : 120000
      const replies = []
      for (const memberId of order) {
        const member = record.members.find((entry) => entry.id === memberId)
        if (member === undefined) continue
        const lines = [
          `[房间讨论 · ${roomId} · 第 ${String(round)}/${String(rounds)} 轮]`,
          task,
          round > 1 && state.lastMessages.length > 0
            ? `上一轮大家的发言：\n${state.lastMessages.map((row) => `- ${row.memberId}: ${clipRoundText(row.text, 800)}`).join('\n')}`
            : '',
          `现在轮到你（${memberId}）发言：直接回答这条消息，给出你这一轮的实质观点/结论/下一步，最多 200 字。`,
        ].filter((line) => line !== '')
        const outcome = await runRoomTurn({
          parent,
          member,
          text: lines.join('\n\n'),
          waitMs,
          signal: exec.signal,
          nativeTree: record.native === true,
        })
        replies.push({ memberId, status: outcome.status, text: outcome.text })
      }
      const spoken = replies.filter((reply) => reply.text !== '')
      if (spoken.length === 0) {
        // A round nobody answered must not burn the round budget: the usual cause is
        // members still running their opening brief or a detached child that could not
        // be woken, and both are fixable by retrying after the members are up.
        throw new Error(`agent-org: round ${String(round)} produced no member answer, so it was NOT counted. `
          + `Statuses: ${replies.map((reply) => `${reply.memberId}=${reply.status}`).join(', ')}. `
          + 'Wait for the members (or wake them with send_task), then call room_round again with the same `round`.')
      }
      const nextState = {
        round,
        task,
        lastMessages: spoken.map((reply) => ({ memberId: reply.memberId, text: reply.text })),
      }
      roomRuns.set(roomId, nextState)
      return {
        room: roomId,
        round,
        rounds,
        host: record.host ?? 'leader',
        replies,
      }
    },
  })

  // ------------------------------------------------------- model key leases

  /**
   * One provider API key is a shared resource: two leaders driving the same key
   * in parallel conversations throw away each other's context cache. The lease
   * wrapper below makes `subagent` / `subagent_fork` calls queue per key while a
   * child of the same key is running, and releases when that child reaches idle.
   *
   * Lease scope defaults to the provider, because one key serves one provider;
   * `leaseScope: "route"` narrows it to one provider/model pair.
   */
  const LEASE_DEFAULTS = { enabled: true, scope: 'provider', waitTimeoutMs: 600_000 }
  const leaseConfig = {
    enabled: readField(config, 'leaseEnabled') !== false,
    scope: readField(config, 'leaseScope') === 'route' ? 'route' : 'provider',
    waitTimeoutMs: (() => {
      const value = Number(readField(config, 'leaseWaitTimeoutMs'))
      return Number.isFinite(value) && value >= 0 ? value : LEASE_DEFAULTS.waitTimeoutMs
    })(),
    inheritProviders: parseProviderList(readField(config, 'leaseInheritProviders')),
    concurrentProviders: parseProviderList(readField(config, 'leaseConcurrentProviders')),
    exemptProviders: parseProviderList(readField(config, 'leaseExemptProviders')),
    exemptModels: parseProviderList(readField(config, 'leaseExemptModels')),
  }
  const modelLeases = new ModelLeaseRegistry({
    scope: leaseConfig.scope,
    waitTimeoutMs: leaseConfig.waitTimeoutMs,
  })
  /** Delegation calls waiting to learn which child they created, per parent session. */
  const pendingLeases = new Map()
  /** Child session id -> the lease it owns. */
  const childLeases = new Map()
  /** Child session id -> parent session id, for per-provider lease inheritance. */
  const sessionParents = new Map()
  /** One-shot notes for a leader's next tool result. */
  const leaseNotes = new Map()

  /** Append a queue note to the leader's next accepted tool result. */
  function noteLease(owner, text) {
    const notes = leaseNotes.get(owner) ?? []
    notes.push(text)
    leaseNotes.set(owner, notes)
  }

  /** A model-facing failure result for a queued-out dispatch. */
  function leaseBusyResult(error) {
    return {
      isError: true,
      error: {
        message: error.message,
        info: { name: 'model_lease_busy', code: 'MODEL_LEASE_BUSY', reason: error.message },
      },
      content: [{ type: 'text', text: error.message }],
    }
  }

  /** The route a delegation call will use: explicit args, else the parent's route. */
  function delegationRoute(exec) {
    const args = exec?.arguments ?? {}
    const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
    const model = typeof args.model === 'string' ? args.model.trim() : ''
    if (provider !== '' && model !== '') return { provider, model, explicit: true }
    if (provider !== '' || model !== '') return undefined
    const session = exec?.agent?.session
    const context = typeof session?.requestContext === 'function' ? session.requestContext() : undefined
    if (context?.provider === undefined || context?.model === undefined) return undefined
    return { provider: context.provider, model: context.model, explicit: false }
  }

  /** Take the lease of one child when it reaches idle (the context cache may drop). */
  function releaseChildLease(childId) {
    const lease = childLeases.get(childId)
    if (lease === undefined) return
    childLeases.delete(childId)
    modelLeases.release(lease.owner, lease.provider, lease.model, lease.scope)
  }

  if (leaseConfig.enabled && typeof ctx.on === 'function') {
    ctx.on('tools/execute', async (exec, next) => {
      if (exec?.name !== 'subagent' && exec?.name !== 'subagent_fork') return next()
      const owner = exec?.agent?.id
      if (typeof owner !== 'string' || owner === '') return next()
      // Keep the caller's allowlist in step with the official model selection
      // before the subagent tool checks it.
      syncOfficialPolicy(exec?.agent?.session)
      const route = delegationRoute(exec)
      if (route === undefined) return next()
      // Exemptions come first: a provider accounted separately (deepseek-account) or a
      // single free model whose cache does not matter may run concurrently at once.
      // Nothing is acquired, so nothing queues and nothing is released later.
      if (leaseConfig.exemptProviders.includes('*') || leaseConfig.exemptProviders.includes(route.provider)) {
        return next()
      }
      if (leaseConfig.exemptModels.includes('*')
        || leaseConfig.exemptModels.includes(`${route.provider}/${route.model}`)) {
        return next()
      }
      // Default policy: one key, one task — first come, first served. Only a
      // provider the user explicitly opted into gets different-model concurrency;
      // the SAME model is never dispatched twice at once.
      const scope = providerLeaseScope(route.provider, leaseConfig.concurrentProviders, leaseConfig.scope)
      const holder = modelLeases.holderOf(route.provider, route.model, scope)
      const nested = nestedLeaseDecision({
        owner,
        holderOwner: holder?.owner,
        holderModel: holder?.model,
        model: route.model,
        provider: route.provider,
        parents: sessionParents,
        inherited: leaseConfig.inheritProviders,
      })
      if (nested === 'refuse') {
        const sameModel = typeof holder?.model === 'string' && holder.model === route.model
        const message = sameModel
          ? `模型 ${route.provider}/${route.model} 正被另一个会话（${holder.owner}）使用；同一模型不允许同时跑两份。`
            + '本次派发已直接拒绝。可以：① 等那个任务全部结束再派（排队）；② 换一个模型再派；③ 向用户申请仲裁。'
          : `模型密钥 ${route.provider} 正被上级会话（${holder.owner}）持有，而该 provider 没有开启父子继承。`
            + '本次派发已直接拒绝。可以：① 换一个模型/等当前任务结束；② 由用户把该 provider 加进 '
            + 'leaseInheritProviders 后重试；③ 向用户申请仲裁。'
        ctx.logger?.warn?.(`[dsh-agent-org] ${message}`)
        return leaseBusyResult(new ModelLeaseBusyError(message, { key: holder.key, holder: { ...holder } }))
      }
      if (nested === 'inherit') {
        noteLease(
          owner,
          `[模型租约] ${route.provider}/${route.model} 的上游密钥由上级会话 ${holder.owner} 持有，`
            + '已按 leaseInheritProviders 直接继承（不同模型），本次派发不排队。',
        )
        return await next()
      }
      const startedAt = Date.now()
      let lease
      try {
        lease = await modelLeases.acquire({
          provider: route.provider,
          model: route.model,
          owner,
          scope,
          signal: exec.signal,
        })
      } catch (error) {
        if (error instanceof ModelLeaseBusyError) {
          ctx.logger?.warn?.(`[dsh-agent-org] 模型排队失败：${error.message}`)
          const advice = `${error.message}\n可以：① 继续排队等当前任务全部结束；② 换一个模型再派；③ 向用户申请仲裁。`
          return leaseBusyResult(new ModelLeaseBusyError(advice, { key: error.key, holder: error.holder }))
        }
        if (error !== null && typeof error === 'object' && error.name === 'AbortError') {
          return leaseBusyResult(new ModelLeaseBusyError('模型排队已取消。', { key: route.provider }))
        }
        throw error
      }
      const pending = { owner, provider: route.provider, model: route.model, key: lease.key, scope: lease.scope ?? scope, bound: false }
      const queue = pendingLeases.get(owner) ?? []
      queue.push(pending)
      pendingLeases.set(owner, queue)
      const dropPending = () => {
        const waiting = pendingLeases.get(owner)
        if (waiting === undefined) return
        const index = waiting.indexOf(pending)
        if (index >= 0) waiting.splice(index, 1)
        if (waiting.length === 0) pendingLeases.delete(owner)
      }
      try {
        const result = await next()
        const waitedMs = Date.now() - startedAt
        if (waitedMs >= 500) {
          noteLease(owner, `[模型排队] ${route.provider}/${route.model} 正被另一个会话使用，等了约 ${String(Math.round(waitedMs / 1000))} 秒后才轮到；先到的任务结束后会自动释放。`)
        }
        dropPending()
        if (!pending.bound) modelLeases.release(owner, route.provider, route.model, pending.scope)
        return result
      } catch (error) {
        dropPending()
        if (!pending.bound) modelLeases.release(owner, route.provider, route.model, pending.scope)
        throw error
      }
    })

    ctx.on('agent/created', (payload) => {
      const child = payload?.agent
      const parentId = child?.session?.header?.parentSession
      if (typeof parentId !== 'string' || parentId === '') return
      if (typeof child.id === 'string') sessionParents.set(child.id, parentId)
      const queue = pendingLeases.get(parentId)
      if (queue === undefined || queue.length === 0) return
      const pending = queue.shift()
      if (queue.length === 0) pendingLeases.delete(parentId)
      if (pending === undefined) return
      pending.bound = true
      childLeases.set(child.id, pending)
    })

    const releaseOnIdle = (payload) => {
      const id = payload?.agent?.id
      if (typeof id === 'string') releaseChildLease(id)
    }
    ctx.on('agent/status', (payload) => {
      if (payload?.status === 'idle') releaseOnIdle(payload)
    })
    ctx.on('agent/disposed', (payload) => {
      const id = payload?.agent?.id
      if (typeof id === 'string') sessionParents.delete(id)
      releaseOnIdle(payload)
    })

    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      const owner = exec?.agent?.id
      if (typeof owner !== 'string') return decision
      const notes = leaseNotes.get(owner)
      if (notes === undefined || notes.length === 0) return decision
      leaseNotes.delete(owner)
      if (decision?.kind !== 'accept') return decision
      const base = Array.isArray(decision.content)
        ? decision.content
        : Array.isArray(result?.content) ? result.content : undefined
      if (base === undefined) return decision
      return { ...decision, content: [...base, { type: 'text', text: `\n${notes.join('\n')}` }] }
    })
  }

  const LEASE_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['status', 'release'],
        description: 'status 查看当前模型密钥租约与排队；release 释放本会话持有的全部密钥租约（卡死时手动解绑）。',
      },
      provider: { type: 'string', description: '可选：只查/只释放这个 provider。' },
    },
  }
  const LEASE_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['message', 'leases'],
    properties: {
      message: { type: 'string' },
      leases: { type: 'array', items: { type: 'string' }, description: 'One human-readable line per lease.' },
    },
  }
  assertSchema(LEASE_PARAMETERS, 'model_lease.parameters')
  assertSchema(LEASE_OUTPUT, 'model_lease.output')

  ctx.tools.register({
    name: 'model_lease',
    description: 'Inspect or release the per-provider model-key leases. Default policy: one key, one subagent task at a '
      + 'time — first come, first served; a later dispatch queues until the current task fully ends, or switches to '
      + 'another model, or asks the user. Only providers listed in leaseConcurrentProviders may run DIFFERENT models '
      + 'at once; the SAME model never runs twice. `release` is the manual unblock for a stuck holder.',
    parameters: LEASE_PARAMETERS,
    output: {
      schema: LEASE_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const owner = exec?.agent?.id
      if (typeof owner !== 'string') throw new Error('model_lease 需要在一个 agent 会话里调用')
      const action = typeof args.action === 'string' ? args.action.trim() : 'status'
      if (action === 'release') {
        const released = modelLeases.releaseOwner(owner)
        for (const [childId, lease] of [...childLeases.entries()]) {
          if (lease.owner === owner) childLeases.delete(childId)
        }
        return {
          message: released.length === 0
            ? '本会话没有持有任何模型密钥租约。'
            : `已释放本会话持有的 ${String(released.length)} 个密钥租约：\n${released.map((key) => `- ${key}`).join('\n')}`,
          leases: released,
        }
      }
      if (action !== 'status') throw new Error(`agent-org: unknown action "${action}" (expected "status" or "release")`)
      const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
      const rows = modelLeases.snapshot().filter((row) => provider === '' || row.provider === provider)
      const mine = rows.filter((row) => row.holder === owner)
      const lines = rows.length === 0
        ? ['当前没有模型密钥被租用。']
        : rows.map((row) => {
          const queue = row.queue.length === 0
            ? ''
            : `；排队 ${String(row.queue.length)} 人（${row.queue.map((entry) => `${entry.owner} 等 ${String(Math.round(entry.waitingMs / 1000))}s`).join('、')}）`
          return `- ${row.key}：持有者 ${row.holder}（${row.model}，自 ${new Date(row.since).toLocaleTimeString()}）${queue}`
        })
      return {
        message: [
          ...lines,
          leaseConfig.concurrentProviders.length === 0
            ? `本会话持有 ${String(mine.length)} 个租约。共享粒度：${leaseConfig.scope === 'route' ? 'provider/model' : 'provider 密钥'}。`
            : `本会话持有 ${String(mine.length)} 个租约。共享粒度：默认 ${leaseConfig.scope === 'route' ? 'provider/model' : 'provider 密钥'}；${leaseConfig.concurrentProviders.join('、')} 按 provider/model。`,
          leaseConfig.concurrentProviders.length === 0
            ? '多模型并发：关闭（所有 provider 一把锁，先到先得，后来者排队；同一模型永不并发）'
            : `多模型并发：仅 ${leaseConfig.concurrentProviders.join('、')}（不同模型可并行，同一模型仍串行）`,
          leaseConfig.inheritProviders.length === 0
            ? '父子继承：关闭（严格串行；二级派发会被直接拒绝，不会排队死锁）'
            : `父子继承：允许 ${leaseConfig.inheritProviders.join('、')}（该 provider 的子代理直接复用上级租约）`,
          leaseConfig.exemptProviders.length === 0
            ? '免租约 provider：无'
            : `免租约 provider：${leaseConfig.exemptProviders.join('、')}（完全不做并发限制）`,
          leaseConfig.exemptModels.length === 0
            ? '免租约模型：无'
            : `免租约模型：${leaseConfig.exemptModels.join('、')}（同一模型也可无限并发）`,
          ...leaseConfig.enabled ? [] : ['提示：模型密钥租约当前是关闭的（leaseEnabled: false）。'],
        ].join('\n'),
        leases: rows.map((row) => `${row.key} <- ${row.holder}`),
      }
    },
  })

  // ---------------------------------------------- team control (user actions)

  /** Best-effort one-line note to a session; never throws. */
  async function noteToSession(sessionId, text) {
    const target = ctx.agents.get(sessionId)
    if (target === undefined) return 'offline (role is recorded in the room registry)'
    try {
      target.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      return 'delivered'
    } catch {
      return 'delivery failed'
    }
  }

  /** The live room a session belongs to, leader included. */
  function roomRecordOf(sessionId) {
    for (const [roomId, record] of liveRooms) {
      if (record.leader === sessionId) return { roomId, record }
      if (record.members.some((member) => member.sessionId === sessionId)) return { roomId, record }
    }
    return undefined
  }

  /** A member id that does not collide with the ones already in the room. */
  function uniqueMemberId(members, base) {
    let id = base
    for (let seq = 2; members.some((entry) => entry.id.toLowerCase() === id); seq += 1) {
      id = `${base}-${String(seq)}`
    }
    return id
  }

  /** The registry records a member folder relative to the room root. */
  function relativeMemberDir(root, dir, fallbackId) {
    if (typeof dir !== 'string' || dir === '') return fallbackId
    if (typeof root !== 'string' || root === '' || !isAbsolute(dir)) return dir
    try {
      const rootPath = resolvePath(root)
      const target = resolvePath(dir)
      if (target === rootPath) return fallbackId
      if (target.startsWith(rootPath + sep)) return target.slice(rootPath.length + 1)
      return dir
    } catch {
      return dir
    }
  }

  /** The persisted header of one session, live or cold. */
  async function sessionHeaderOf(sessionId) {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined && live.session?.header !== undefined) return live.session.header
    const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined
    if (persistence === undefined || typeof persistence.list !== 'function') return undefined
    try {
      const rows = await persistence.list()
      const found = (Array.isArray(rows) ? rows : []).find((snapshot) => snapshot?.header?.id === sessionId)
      return found?.header
    } catch {
      return undefined
    }
  }

  /** Whether a session was created as a kernel subagent (and therefore reports to a parent). */
  function isSubagentHeader(header) {
    return header?.origin === 'subagent' || (typeof header?.parentSession === 'string' && header.parentSession !== '')
  }

  /** Wait until a live agent is not inside a turn; true when idle or already detached. */
  async function waitIdle(sessionId, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const live = ctx.agents.get(sessionId)
      if (live === undefined || live.status !== 'running') return true
      if (Date.now() >= deadline) return false
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
    }
  }

  /** Make a live log durable before the kernel cuts a fork boundary from it. */
  async function flushSession(sessionId) {
    const live = ctx.agents.get(sessionId)
    if (live === undefined) return
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
    try {
      if (sessions !== undefined && typeof sessions.flush === 'function') await sessions.flush(live.session)
    } catch {
      // A fork read still reports whether it found a usable boundary.
    }
  }

  /** Rename a live session; false when the session is cold or the service is absent. */
  function renameLive(sessionId, title) {
    const live = ctx.agents.get(sessionId)
    if (live === undefined) return false
    const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
    if (titles === undefined || typeof titles.rename !== 'function') return false
    try {
      titles.rename(live.session, title)
      return true
    } catch {
      return false
    }
  }

  /**
   * Turn one member session into an INDEPENDENT ROOT session by forking it.
   *
   * The kernel cannot reparent a session, and every turn a native subagent finishes
   * is reported to its direct parent as a settlement notice. A room leader therefore
   * cannot be a subagent: after a promotion the demoted old leader kept receiving the
   * new leader's answers and commented on them before the user ever saw them. A fork
   * copies the exact conversation prefix and carries no `parentSession`/`origin`, so
   * the promoted agent keeps its context and reports to nobody.
   * @returns the fork's session id and live agent.
   */
  async function forkToRoot({ sourceSessionId, memberDir, title, route }) {
    const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
    if (controller === undefined || typeof controller.fork !== 'function') {
      throw new Error('agent-org: this deployment has no sessionController.fork; cannot detach a subagent member '
        + 'into a root session. Update the deployment, or create the room with mode "sessions".')
    }
    await waitIdle(sourceSessionId, 15000)
    await flushSession(sourceSessionId)
    const forked = await controller.fork({ sessionId: sourceSessionId })
    const sessionId = forked?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error(`agent-org: forking ${sourceSessionId} returned no session id`)
    }
    const agent = await waitForAgent(sessionId, 10000)
    if (agent === undefined) throw new Error(`agent-org: forked session ${sessionId} did not come live`)
    if (route !== undefined && route.provider !== undefined && route.model !== undefined) {
      try {
        agent.model.select({ provider: route.provider, model: route.model })
      } catch (error) {
        ctx.logger?.warn?.(`agent-org: could not restore route ${route.provider}/${route.model} on ${sessionId}: ${messageOf(error)}`)
      }
    }
    if (typeof memberDir === 'string' && memberDir !== '') {
      const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
      try {
        if (workingDirectory !== undefined && typeof workingDirectory.set === 'function') {
          await workingDirectory.set(agent, memberDir)
        }
      } catch (error) {
        ctx.logger?.warn?.(`agent-org: could not set the working directory of ${sessionId}: ${messageOf(error)}`)
      }
    }
    if (typeof title === 'string' && title !== '') renameLive(sessionId, title)
    return { sessionId, agent }
  }

  /** Hide one session from the sidebar folder without deleting its log. */
  async function hideSession(sessionId) {
    const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    if (registry !== undefined && typeof registry.archiveSession === 'function') {
      try {
        await registry.archiveSession(sessionId, { stopActivity: true })
        return 'archived'
      } catch {
        // Fall through to the Remote face below.
      }
    }
    const controller = typeof ctx.get === 'function' ? ctx.get('workspaceController') : undefined
    if (controller !== undefined && typeof controller.archiveSession === 'function') {
      try {
        await controller.archiveSession({ sessionId, stopActivity: true })
        return 'archived'
      } catch {
        // Archiving is presentation: a cold or unknown session must not fail the action.
      }
    }
    return 'not-archived'
  }

  /** Put one session at another session's place in the room folder. */
  async function orderSessionBefore(root, sessionId, beforeSessionId) {
    const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    const controller = typeof ctx.get === 'function' ? ctx.get('workspaceController') : undefined
    if (registry === undefined || controller === undefined || typeof controller.insertSessionBefore !== 'function') return false
    try {
      const workspace = typeof registry.resolveByPath === 'function' ? await registry.resolveByPath(root) : undefined
      if (workspace === undefined || workspace === null) return false
      const workspaceId = workspace.id ?? workspace.workspaceId
      if (typeof workspaceId !== 'string' || workspaceId === '') return false
      await controller.insertSessionBefore({ workspaceId, sessionId, ...beforeSessionId === undefined ? {} : { beforeSessionId } })
      return true
    } catch {
      return false
    }
  }

  /**
   * Deliver a human message to an ordinary ROOT session (a sessions-mode member or
   * a promoted leader), resuming it when it is cold. This is the path for sessions
   * that are not members of the caller's subagent tree: `subagents.sendMessage`
   * refuses cross-tree delivery, `agents.resume` + `followup` is the ordinary path.
   * @returns the live agent that accepted the message.
   */
  async function deliverToRoot(sessionId, text) {
    let agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
      const handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        ...presets === undefined || typeof presets.mount !== 'function'
          ? {}
          : { setup: presetSetup(presets, undefined) },
      })
      agent = handle.agent
    }
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    return agent
  }

  /**
   * User-level team control, shared by the tool below and dsh-fleet-ui's panel.
   *
   * These are actions the USER takes on the team without asking the leader's model
   * to plan them: replace the leader, add one more agent, dispatch a task straight
   * to a member, or stop a runaway turn. All of them go through the kernel and the
   * room registry, so the tree, completion notices, reports and the chat page stay
   * consistent with what the user just did.
   */
  const teamControl = {
    async promote({ room, member, keepOld = true }) {
      await registryReady
      const wantedMember = typeof member === 'string' ? member.trim().toLowerCase() : ''
      if (wantedMember === '') throw new Error('agent-org: promote needs a member id')
      const explicit = typeof room === 'string' && room.trim() !== '' ? await liveRoomFor(room) : undefined
      const candidates = explicit === undefined
        ? [...liveRooms.entries()].filter(([, record]) => record.members.some((entry) => entry.id.toLowerCase() === wantedMember || entry.sessionId === member))
        : [[explicit.roomId, explicit.record]]
      if (candidates.length === 0) throw new Error(`agent-org: no live room has a member "${member}"`)
      if (candidates.length > 1) throw new Error(`agent-org: member "${member}" exists in ${String(candidates.length)} rooms; pass \`room\``)
      const [roomId, record] = candidates[0]
      const target = record.members.find((entry) => entry.id.toLowerCase() === wantedMember || entry.sessionId === member)
      if (target === undefined) throw new Error(`agent-org: room "${roomId}" has no member "${member}"`)
      const keep = keepOld !== false
      const previousLeader = typeof record.leader === 'string' ? record.leader : undefined

      // A sessions-mode room already keeps every member in an independent ROOT
      // session, so promotion is a registry move: the new leader starts receiving
      // the user's messages, the old one becomes an ordinary member (or is cut off).
      if (record.native !== true) {
        if (previousLeader === target.sessionId) {
          return { room: roomId, leader: target.sessionId, host: record.host ?? 'leader', already: true }
        }
        const previousRow = previousLeader === undefined
          ? undefined
          : record.members.find((entry) => entry.sessionId === previousLeader)
        if (previousRow !== undefined) previousRow.retired = true
        else if (previousLeader !== undefined && keep) {
          record.members.push({ id: uniqueMemberId(record.members, 'ex-leader'), sessionId: previousLeader, retired: true })
        }
        if (previousLeader !== undefined && !keep) {
          const subagents = subagentService()
          try {
            if (subagents !== undefined && typeof subagents.interrupt === 'function') subagents.interrupt(previousLeader, { kind: 'user' })
          } catch {
            // An absent target is an accepted no-op.
          }
          await hideSession(previousLeader)
        }
        record.previousLeader = previousLeader
        record.leader = target.sessionId
        record.host = 'leader'
        roomRuns.delete(roomId)
        await saveRegistry()
        return {
          room: roomId,
          leader: target.sessionId,
          host: 'leader',
          previousLeader,
          converted: false,
          keptOldLeader: keep && previousLeader !== undefined,
          ...keep || previousLeader === undefined ? {} : { oldLeader: 'archived' },
          notified: 'none (sessions-mode promotion)',
        }
      }

      // NATIVE room: every member is a kernel subagent of the old leader. Promotion
      // must detach all of them into ROOT sessions; otherwise the promoted leader's
      // turns keep settling on the old leader as completion notices (measured: the
      // old leader commented on the new leader's answer before the user saw it).
      // A fork copies the conversation and drops the lineage, so context survives.
      const targetEntry = record.members.find((entry) => entry.sessionId === target.sessionId)
      if (targetEntry === undefined) {
        throw new Error(`agent-org: member "${target.id}" is not recorded as a first-level member of room "${roomId}"`)
      }
      const subagents = subagentService()
      const entries = record.members.map((entry) => ({ ...entry }))
      // Stop in-flight turns before cutting fork boundaries: an open turn has no
      // completed prefix to fork, and its settlement would hand the old leader one
      // more notice while the conversion runs.
      for (const entry of entries) {
        const live = ctx.agents.get(entry.sessionId)
        if (live === undefined || live.status !== 'running') continue
        try {
          if (subagents !== undefined && typeof subagents.interrupt === 'function') {
            subagents.interrupt(entry.sessionId, { kind: 'user' })
          }
        } catch {
          // Interrupt is best-effort; waitIdle decides below.
        }
        await waitIdle(entry.sessionId, 15000)
      }
      const forks = new Map()
      for (const entry of entries) {
        const header = await sessionHeaderOf(entry.sessionId)
        const subagent = header === undefined
          ? entry.sessionId.startsWith('session-org-')
          : isSubagentHeader(header)
        if (!subagent) {
          forks.set(entry.sessionId, entry.sessionId)
          continue
        }
        const relativeDir = typeof entry.dir === 'string' && entry.dir !== ''
          ? relativeMemberDir(record.root, entry.dir, entry.id)
          : entry.id
        const memberDir = record.root === undefined ? '' : join(record.root, relativeDir)
        const forked = await forkToRoot({
          sourceSessionId: entry.sessionId,
          memberDir,
          title: `[${roomId}] ${entry.id}`,
          route: splitRoute(entry.route),
        })
        forks.set(entry.sessionId, forked.sessionId)
      }
      const newLeader = forks.get(target.sessionId)
      if (typeof newLeader !== 'string') {
        throw new Error(`agent-org: promotion of "${target.id}" produced no leader session`)
      }
      renameLive(newLeader, `[${roomId}] ★ ${target.id}`)

      const nextMembers = []
      for (const entry of entries) {
        if (entry.sessionId === target.sessionId) continue
        nextMembers.push({
          id: entry.id,
          sessionId: forks.get(entry.sessionId) ?? entry.sessionId,
          ...entry.name === undefined ? {} : { name: entry.name },
          ...entry.dir === undefined ? {} : { dir: entry.dir },
          ...entry.route === undefined ? {} : { route: entry.route },
          // A forked member is an ordinary root session; the fleet view must use the
          // registry id/name, not the copied native-subagent identity label.
          forked: true,
          // A demoted leader keeps its old subagent children in the log, but they are
          // replaced by the promoted leader's peer sessions. `ex-leader` is exactly
          // that row; mark it retired so the fleet tree does not draw duplicates.
          ...entry.retired === true || entry.id.toLowerCase().startsWith('ex-leader') ? { retired: true } : {},
        })
      }
      // The old leader: a root session of the old tree is not one of `entries`, and
      // it is already an ordinary session. Demote it to a retired member (still in
      // the folder) or cut it off entirely (archived, receives nothing).
      const previousEntry = previousLeader === undefined
        ? undefined
        : entries.find((entry) => entry.sessionId === previousLeader)
      const previousRoot = previousEntry === undefined
        ? previousLeader
        : (forks.get(previousEntry.sessionId) ?? previousEntry.sessionId)
      if (previousRoot !== undefined && previousRoot !== newLeader) {
        const existing = nextMembers.find((entry) => entry.sessionId === previousRoot)
        if (existing !== undefined && keep) {
          existing.retired = true
        } else if (existing === undefined && keep) {
          nextMembers.push({ id: uniqueMemberId(nextMembers, 'ex-leader'), sessionId: previousRoot, retired: true })
        }
        if (!keep) {
          try {
            if (subagents !== undefined && typeof subagents.interrupt === 'function') {
              subagents.interrupt(previousRoot, { kind: 'user' })
            }
          } catch {
            // An absent target is an accepted no-op.
          }
          await hideSession(previousRoot)
        }
      }

      record.members = nextMembers
      record.leader = newLeader
      record.host = 'leader'
      record.native = false
      record.previousLeader = previousLeader
      roomRuns.delete(roomId)
      const activeMembers = nextMembers.filter((entry) => entry.retired !== true).map((entry) => entry.id)
      record.roleNote = `[agent-org] 用户已把房间 "${roomId}" 的组长换成你（${target.id}），之后用户会直接跟你对话。`
        + '你现在是这个房间的独立组长会话：需要成员发言时调用 room_round（你自己不会被重复 prompt）；'
        + `${activeMembers.length === 0 ? '成员（暂无）' : `成员 ${activeMembers.join('、')}`} 会依次回答；最后一次由你收尾。`
        + '旧组长已不再接收你的任何回报：你每轮的最终回答直接回到用户，不会发给任何代理。不要向旧组长请示。'
      await saveRegistry()
      // Put the new leader where the old one was in the room folder, so the sidebar
      // reads as a replacement instead of an appended duplicate.
      if (keep && previousRoot !== undefined && previousRoot !== newLeader && record.root !== undefined) {
        await orderSessionBefore(record.root, newLeader, previousRoot)
      }
      return {
        room: roomId,
        leader: newLeader,
        host: 'leader',
        previousLeader,
        converted: true,
        keptOldLeader: keep && previousRoot !== undefined,
        ...previousRoot === undefined ? {} : { oldLeader: keep ? 'demoted to member' : 'archived' },
        sessions: nextMembers.map((entry) => ({
          member: entry.id,
          sessionId: entry.sessionId,
          ...entry.retired === true ? { retired: true } : {},
        })),
        notified: 'stored in roleNote (carried by the next user message)',
      }
    },

    async spawn({ parent, label, task, model, report, signal }) {
      const parentId = typeof parent === 'string' ? parent.trim() : ''
      if (parentId === '') throw new Error('agent-org: spawn needs the parent session id')
      const parentAgent = ctx.agents.get(parentId)
      if (parentAgent === undefined) throw new Error(`agent-org: parent ${parentId} is not live; open that session first`)
      const wantedLabel = typeof label === 'string' && label.trim() !== '' ? label.trim().slice(0, 40) : '新代理'
      let name = wantedLabel.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
      if (name === '') name = 'agent'
      name = `${name.slice(0, 20)}-${randomUUID().slice(0, 4)}`
      const slash = typeof model === 'string' ? model.indexOf('/') : -1
      const requestedRoute = slash > 0 && slash < model.length - 1
        ? { provider: model.slice(0, slash), model: model.slice(slash + 1) }
        : undefined
      // A Session with no recorded selection AND no route fallback cannot run a turn
      // at all ("has no provider/model"). The creating session's current route is the
      // natural default, so an agent created without an explicit model can still take
      // its first task immediately and matches the route its creator runs with.
      let inheritedRoute
      if (requestedRoute === undefined) {
        try {
          const current = typeof parentAgent.model?.current === 'function' ? parentAgent.model.current() : undefined
          if (current !== undefined && current !== null) {
            inheritedRoute = {
              provider: current.provider,
              model: current.model,
              ...current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort },
            }
          }
        } catch {
          inheritedRoute = undefined
        }
      }
      const route = requestedRoute ?? inheritedRoute
      const owner = roomRecordOf(parentId)
      const wantReport = report === true
      const roomRoot = owner !== undefined
        ? (owner.record.root ?? parentAgent.session.header.cwd ?? process.cwd())
        : (parentAgent.session.header.cwd ?? process.cwd())
      const dir = owner !== undefined ? join(roomRoot, name) : roomRoot
      await mkdir(dir, { recursive: true })
      const sessionId = `session-org-${randomUUID()}`
      const preset = parentAgent.session.header.agentPreset
      const body = typeof task === 'string' ? task.trim() : ''
      const subagents = subagentService()
      const nativeReady = subagents !== undefined
        && typeof subagents.startActivation === 'function'
        && typeof subagents.getProvider === 'function'
        && ['spawn', 'fork'].some((candidate) => subagents.getProvider(candidate) !== undefined)
      const abortSignal = signal ?? new AbortController().signal

      if (!nativeReady) {
        // No kernel subagent service on this layer: fall back to the historical
        // independent session so the button still does something useful, and say so
        // in the result instead of pretending the tree got a child. An independent
        // session must get the INDEPENDENT brief — a subagent brief would tell it its
        // answers return automatically, which is false for a root session.
        const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
        const setup = preset === undefined || presets === undefined || typeof presets.mount !== 'function'
          ? undefined
          : async (agentCtx) => {
            await presets.mount(agentCtx, preset)
          }
        await ctx.agents.create({
          sessionId,
          meta: { cwd: roomRoot, ...preset === undefined ? {} : { agentPreset: preset } },
          ...route === undefined ? {} : { agentOptions: route },
          ...setup === undefined ? {} : { setup },
        })
        const fallbackAgent = ctx.agents.get(sessionId)
        if (fallbackAgent === undefined) throw new Error(`agent-org: spawned session ${sessionId} did not come live`)
        if (route !== undefined) {
          try {
            if (typeof fallbackAgent.model?.select === 'function') fallbackAgent.model.select(route)
          } catch (error) {
            ctx.logger?.warn?.(`agent-org: could not record the model selection of ${sessionId}: ${messageOf(error)}`)
          }
        }
        renameLive(sessionId, wantedLabel)
        if (owner !== undefined) {
          owner.record.members.push({
            id: name,
            sessionId,
            name: wantedLabel,
            dir: name,
            forked: true,
            report: wantReport,
            ...route === undefined ? {} : { route: `${route.provider}/${route.model}` },
          })
          await saveRegistry()
        }
        const fallbackPreamble = independentPreamble({
          roomId: owner?.roomId,
          memberId: name,
          leaderId: owner?.record.leader,
          dir,
          report: wantReport,
        })
        const fallbackText = body === ''
          ? `${fallbackPreamble}\n\n现在还没有任务。等待用户在这个会话里把任务交给你；不要调用工具。`
          : `${fallbackPreamble}\n\n${body}`
        fallbackAgent.followup(createUserMessage({
          content: [{ type: 'text', text: fallbackText }],
          source: { kind: 'user' },
        }))
        return {
          sessionId,
          childId: sessionId,
          name,
          label: wantedLabel,
          roomId: owner?.roomId,
          model: route === undefined ? undefined : `${route.provider}/${route.model}`,
          report: wantReport,
          dir,
          native: false,
          parent: parentId,
        }
      }

      // THE CHILD IS A KERNEL SUBAGENT OF THE CLICKED SESSION. This is the whole point
      // of the button: the new agent hangs UNDER the conversation it was created from
      // in every tree the user looks at (team panel, 编队 page, subagent catalog), and
      // its turns settle back on that parent automatically. `activateNativeMember`
      // uses the same call for room members.
      const preamble = spawnedChildPreamble({
        roomId: owner?.roomId,
        memberId: name,
        sessionId,
        dir,
        parentId,
        leaderId: owner?.record.leader,
        report: wantReport,
      })
      // A child with no task still needs its brief: the contract above is what makes
      // it behave as a subordinate instead of a second leader, and the user may well
      // type the first task straight into the child's conversation later.
      const promptText = body === ''
        ? `${preamble}\n\n现在还没有任务。等待上级或用户把任务交给你；不要调用工具，先回复一句话表示待命。`
        : `${preamble}\n\n${body}`
      const providerName = ['spawn', 'fork'].find((candidate) => subagents.getProvider(candidate) !== undefined)
      if (preset !== undefined) pendingPresets.set(sessionId, { preset, state: 'pending' })
      try {
        await subagents.startActivation({
          provider: providerName,
          label: wantedLabel,
          name,
          childId: sessionId,
          cwd: dir,
          prompt: [{ type: 'text', text: promptText }],
          parent: parentAgent,
          signal: abortSignal,
          delivery: 'parent',
          ...preset === undefined ? {} : { agentPreset: preset },
          ...route === undefined ? {} : { agentOptions: route },
        })
      } catch (error) {
        pendingPresets.delete(sessionId)
        throw new Error(`agent-org: could not start the new agent under ${parentId}: ${messageOf(error)}`)
      }
      // Policy must be in force before the child's first tool call; the runtime may
      // already be running the opening brief, so this is best-effort.
      const child = await waitForAgent(sessionId, 3000)
      if (child !== undefined && route !== undefined) {
        try {
          if (typeof child.model?.select === 'function') child.model.select(route)
        } catch (error) {
          ctx.logger?.warn?.(`agent-org: could not record the model selection of ${sessionId}: ${messageOf(error)}`)
        }
      }
      pendingPresets.delete(sessionId)
      // The kernel subagent path gives the child its own folder the same way
      // `activateNativeMember` does: as the TOOL working directory, not the header cwd.
      const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
      if (child !== undefined) {
        try {
          if (workingDirectory !== undefined && typeof workingDirectory.set === 'function') {
            await workingDirectory.set(child, dir)
          }
        } catch (error) {
          ctx.logger?.warn?.(`agent-org: could not set the working directory of ${sessionId}: ${messageOf(error)}`)
        }
      }
      if (owner !== undefined) {
        // Record the membership BEFORE the first turn settles: a report from that turn
        // must already resolve its dispatcher through the registry.
        owner.record.members.push({
          id: name,
          sessionId,
          name: wantedLabel,
          dir: name,
          ...route === undefined ? {} : { route: `${route.provider}/${route.model}` },
        })
        await saveRegistry()
      }
      return {
        sessionId,
        childId: sessionId,
        name,
        label: wantedLabel,
        roomId: owner?.roomId,
        model: route === undefined ? undefined : `${route.provider}/${route.model}`,
        report: wantReport,
        dir,
        native: true,
        parent: parentId,
      }
    },

    async dispatch({ target, text, signal }) {
      const targetId = typeof target === 'string' ? target.trim() : ''
      const body = typeof text === 'string' ? text.trim() : ''
      if (targetId === '') throw new Error('agent-org: dispatch needs a target session id')
      if (body === '') throw new Error('agent-org: dispatch needs a non-empty task')
      const abortSignal = signal ?? new AbortController().signal
      const subagents = subagentService()
      const owner = roomRecordOf(targetId)
      // A freshly promoted leader may still be cold and carry an undelivered role
      // note. The user's first message is the natural carrier for it.
      const roleNote = owner !== undefined && owner.record.leader === targetId && typeof owner.record.roleNote === 'string'
        ? owner.record.roleNote
        : ''
      const payload = roleNote === '' ? body : `${roleNote}\n\n${body}`
      if (subagents !== undefined && typeof subagents.sendMessage === 'function') {
        // Any resident member of the tree may wake another member, so try the room's
        // leader first and then every other recorded member: a promoted leader can be
        // cold while the ex-leader (or a sibling) is still live.
        const candidates = []
        if (owner !== undefined) {
          if (typeof owner.record.leader === 'string') candidates.push(owner.record.leader)
          for (const member of owner.record.members) candidates.push(member.sessionId)
        }
        for (const senderId of candidates) {
          if (typeof senderId !== 'string' || senderId === '' || senderId === targetId) continue
          const sender = ctx.agents.get(senderId)
          if (sender === undefined) continue
          try {
            const messageId = await subagents.sendMessage(sender, targetId, [{ type: 'text', text: payload }], { signal: abortSignal })
            if (roleNote !== '' && owner !== undefined) {
              delete owner.record.roleNote
              await saveRegistry()
            }
            return { target: targetId, via: `kernel tree (from ${senderId})`, messageId }
          } catch {
            // Try the next candidate; the last failure is reported below.
          }
        }
      }
      // Not a member of any live subagent tree: deliver to the ordinary ROOT session,
      // resuming it when cold. This is the path for sessions-mode members and for a
      // promoted leader (a fork is a root session and reports to nobody).
      try {
        await deliverToRoot(targetId, payload)
      } catch (error) {
        throw new Error(`agent-org: could not deliver to ${targetId}: ${messageOf(error)}. `
          + 'A native subagent can only be woken while its tree root is live; open the room leader first.')
      }
      if (roleNote !== '' && owner !== undefined) {
        delete owner.record.roleNote
        await saveRegistry()
      }
      return { target: targetId, via: 'root session (resume + followup)' }
    },

    /**
     * Cut one member off the team.
     *
     * "Stop" only ends the current turn, so a stopped agent still wakes on the next
     * message. Dismissal is the user's real removal: the session is interrupted,
     * hidden from the sidebar folder, and deleted from the room registry, so nothing
     * in the room addresses it again. The log is kept on disk (archived, not deleted).
     */
    async dismiss({ room, target, member }) {
      await registryReady
      const wanted = typeof target === 'string' && target.trim() !== ''
        ? target.trim()
        : (typeof member === 'string' ? member.trim() : '')
      if (wanted === '') throw new Error('agent-org: dismiss needs a member id or its session id')
      const explicit = typeof room === 'string' && room.trim() !== '' ? await liveRoomFor(room) : undefined
      const candidates = explicit === undefined
        ? [...liveRooms.entries()].filter(([, record]) => record.members.some((entry) => entry.sessionId === wanted
          || entry.id.toLowerCase() === wanted.toLowerCase()))
        : [[explicit.roomId, explicit.record]]
      if (candidates.length === 0) throw new Error(`agent-org: no live room has a member "${wanted}"`)
      if (candidates.length > 1) throw new Error(`agent-org: "${wanted}" exists in ${String(candidates.length)} rooms; pass \`room\``)
      const [roomId, record] = candidates[0]
      const row = record.members.find((entry) => entry.sessionId === wanted || entry.id.toLowerCase() === wanted.toLowerCase())
      if (row === undefined) throw new Error(`agent-org: room "${roomId}" has no member "${wanted}"`)
      if (record.leader === row.sessionId) {
        throw new Error(`agent-org: "${row.id}" is the leader of room "${roomId}"; promote another member first, then dismiss it`)
      }
      const subagents = subagentService()
      try {
        if (subagents !== undefined && typeof subagents.interrupt === 'function') subagents.interrupt(row.sessionId, { kind: 'user' })
      } catch {
        // An absent target is an accepted no-op.
      }
      const hidden = await hideSession(row.sessionId)
      record.members = record.members.filter((entry) => entry !== row)
      if (record.previousLeader === row.sessionId) delete record.previousLeader
      await saveRegistry()
      return { room: roomId, dismissed: row.id, sessionId: row.sessionId, hidden }
    },

    async interrupt({ target }) {
      const targetId = typeof target === 'string' ? target.trim() : ''
      if (targetId === '') throw new Error('agent-org: interrupt needs a target session id')
      const subagents = subagentService()
      if (subagents === undefined || typeof subagents.interrupt !== 'function') {
        throw new Error('agent-org: this deployment has no subagent interrupt API')
      }
      subagents.interrupt(targetId, { kind: 'user' })
      return { target: targetId, interrupted: true }
    },
  }

  try {
    if (typeof ctx.provide === 'function') ctx.provide('agentOrg', teamControl)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-agent-org] agentOrg service unavailable: ${messageOf(error)}`)
  }

  const TEAM_ADMIN_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['promote', 'dismiss', 'spawn', 'dispatch', 'interrupt'] },
      room: { type: 'string', description: 'Room id, for promote/dismiss.' },
      member: { type: 'string', description: 'Member id (or its session id), for promote/dismiss.' },
      keepOld: {
        type: 'boolean',
        description: 'For promote: keep the old leader as an ordinary member (default true) or archive it so it '
          + 'receives nothing (false).',
      },
      parent: { type: 'string', description: 'Live parent session id the new agent starts under, for spawn. The new agent becomes a kernel subagent of this session.' },
      label: { type: 'string', description: 'Display label of the new agent, for spawn.' },
      task: { type: 'string', description: 'Initial task (spawn) or the task text (dispatch).' },
      target: { type: 'string', description: 'Target session id, for dispatch/dismiss/interrupt.' },
      model: { type: 'string', description: 'Optional "provider/model" route for spawn.' },
      report: {
        type: 'boolean',
        description: 'For spawn: whether the new agent should ALSO call the report tool on each finished task. As a '
          + 'kernel subagent its final answer already returns to its parent automatically, so this is only for an extra '
          + 'explicit handover and defaults to false.',
      },
    },
  }

  const TEAM_ADMIN_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    required: ['message'],
    properties: { message: { type: 'string' } },
  }

  assertSchema(TEAM_ADMIN_PARAMETERS, 'team_admin.parameters')
  assertSchema(TEAM_ADMIN_OUTPUT, 'team_admin.output')

  ctx.tools.register({
    name: 'team_admin',
    description: 'User-level team control. promote: replace a room leader with one of its first-level members. The '
      + 'promoted agent becomes the room leader (it receives the user\'s messages) and the old leader is demoted to an '
      + 'ordinary member, or archived when keepOld=false. In a native room every member is detached from the old '
      + 'leader\'s subagent tree first, so the old leader stops receiving the new leader\'s answers. dismiss: remove a '
      + 'member from the room and archive its session (stop only ends the current turn). spawn: create a new agent '
      + 'UNDER the given parent session as a kernel subagent of it (so it hangs under that conversation in every tree, '
      + 'and its turns settle back on that parent), and add it to the parent\'s room. dispatch: send a task straight to a '
      + 'member session without waking the leader. interrupt: stop one '
      + 'agent\'s current turn. The GUI panel calls the same operations.',
    parameters: TEAM_ADMIN_PARAMETERS,
    output: {
      schema: TEAM_ADMIN_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const signal = exec?.signal
      const action = String(args.action ?? '')
      if (action === 'promote') {
        const result = await teamControl.promote({ room: args.room, member: args.member, keepOld: args.keepOld })
        return { message: result.already === true
          ? `组组长已经是 ${result.leader}（host=${result.host}），无需再换。`
          : `已把 ${result.leader} 换成房间 ${result.room} 的组长（旧组长 ${result.previousLeader ?? '(未知)'}`
            + `${result.keptOldLeader === true ? ' 已降为普通组员' : ' 已移出/归档'}`
            + `${result.converted === true ? '；原成员已从旧组长的子代理树脱离为独立会话' : ''}；通知：${result.notified}）。` }
      }
      if (action === 'dismiss') {
        const result = await teamControl.dismiss({ room: args.room, target: args.target, member: args.member })
        return { message: `已把 ${result.dismissed} 移出房间 ${result.room}（会话 ${result.sessionId}，${result.hidden === 'archived' ? '已从侧栏归档' : '未归档'}）；它之后不会再收到房间的任何消息。` }
      }
      if (action === 'spawn') {
        const result = await teamControl.spawn({
          parent: args.parent,
          label: args.label,
          task: args.task,
          model: args.model,
          report: args.report,
          signal,
        })
        return { message: result.native === true
          ? `已在 ${result.parent} 之下新建子代理「${result.label}」（session=${result.sessionId}，`
            + `模型=${result.model ?? '默认'}${result.roomId === undefined ? '' : `，房间 ${result.roomId}`}）。`
            + '它挂在创建者会话的子代理树里，每轮回答自动回到创建者；不要再为已完成的交付调用 report。'
          : `本层没有内核子代理服务，已退化为独立会话「${result.label}」（session=${result.sessionId}，`
            + `模型=${result.model ?? '默认'}）。它不在创建者的子代理树里，需要像新对话一样打开它派任务。` }
      }
      if (action === 'dispatch') {
        const result = await teamControl.dispatch({ target: args.target, text: args.task, signal })
        return { message: `已通过 ${result.via} 把任务发给 ${result.target}。` }
      }
      if (action === 'interrupt') {
        const result = await teamControl.interrupt({ target: args.target })
        return { message: `已请求中断 ${result.target} 的当前回合（不摘除树节点）。` }
      }
      throw new Error(`agent-org: unknown action "${action}"`)
    },
  })

  if (!LIVE_CAPABLE) {
    ctx.logger?.warn(
      'agent-org: the resolved @deepseek-ai/schemastery has no `.volatile()`, so the room table is not '
      + 'live-editable. Editing it needs a restart. This usually means an older schemastery copy is being '
      + 'resolved beside this package; the kernel copy (inside the app payload) is the one to link.',
    )
  }
}

export { apply }
