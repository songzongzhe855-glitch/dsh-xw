/**
 * dsh-usage-ledger — 每个 agent 的 token/cache 记账，单独可查。
 *
 * Why this exists: the official DeepSeek account does its context caching on content,
 * not per credential (api-docs: a hit requires the SAME prefix from token 0, and the
 * usage block reports `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` for THAT
 * request). So "each agent has its own cache" is not a thing any credential layout can
 * produce — but "each agent's cache accounting is reported separately" is, because every
 * request's usage lands in the requesting Session's own log.
 *
 * This plugin reads those logs and sums them per Session, which makes that accounting
 * checkable instead of asserted. It owns no agents and no sessions, so it can be
 * reloaded at any time without disturbing running work.
 *
 * @module dsh-usage-ledger
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'usage-ledger'

/** `tools` registers the report tool; the rest are read through `ctx.get`. */
export const inject = ['tools']

/** Where the room index lives (written by dsh-agent-org). */
function registryPath() {
  const profile = process.env.DSH_PROFILE_DIR
  const base = typeof profile === 'string' && profile.length > 0
    ? profile
    : (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh'))
  return join(base, 'agent-org-rooms.json')
}

/** Read the room index; a missing file simply means no rooms are known. */
async function readRooms() {
  try {
    return JSON.parse(await readFile(registryPath(), 'utf8'))
  } catch {
    return {}
  }
}

/**
 * Events of one session, from the live agent when this process holds it and from
 * persistence otherwise.
 * @param ctx - plugin context.
 * @param sessionId - session to read.
 * @returns the events, or undefined when unreadable.
 */
async function eventsOf(ctx, sessionId) {
  // `ctx.get('agents')`, not `ctx.agents`: this plugin declares only `tools` as a hard
  // dependency, and a declared-service property access throws "cannot get property
  // without inject" when the service was not listed. The optional accessor is the
  // correct way to read a service the plugin can work without.
  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  const agent = agents?.get?.(sessionId)
  if (agent !== undefined && agent?.session !== undefined) {
    return agent.session.snapshotEvents(0, agent.session.seq)
  }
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
      // A close failure must not hide events already read.
    }
  }
}

/**
 * Sum one session's per-request usage.
 *
 * `cacheReadTokens` is the provider's `prompt_cache_hit_tokens` for that request, so the
 * totals below are exactly "how much of this agent's input was served from cache" —
 * the number that has to be counted per agent.
 * @param events - session events.
 * @returns request count and token totals.
 */
function summarize(events) {
  let requests = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let lastAt
  for (const event of events ?? []) {
    if (event.type !== 'assistant/message') continue
    const usage = event.data?.usage
    if (usage === undefined) continue
    requests += 1
    inputTokens += Number(usage.inputTokens ?? 0)
    outputTokens += Number(usage.outputTokens ?? 0)
    cacheReadTokens += Number(usage.cacheReadTokens ?? 0)
    cacheWriteTokens += Number(usage.cacheWriteTokens ?? 0)
    if (typeof event.time === 'number') lastAt = event.time
  }
  const billableInput = inputTokens + cacheReadTokens
  return {
    requests,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitPercent: billableInput === 0 ? 0 : Math.round((cacheReadTokens / billableInput) * 1000) / 10,
    ...lastAt === undefined ? {} : { lastActivity: new Date(lastAt).toISOString() },
  }
}

const REPORT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    room: { type: 'string', description: 'Room id from dsh-agent-org; every member session is included.' },
    sessions: {
      type: 'array',
      description: 'Explicit session ids to report instead of (or in addition to) a room.',
      items: { type: 'string' },
    },
  },
}

const SESSION_ROW = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionId', 'label', 'requests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheHitPercent'],
  properties: {
    sessionId: { type: 'string' },
    label: { type: 'string', description: 'Room/member identity when known, else the session id.' },
    requests: { type: 'integer', description: 'Assistant messages that carried a usage block.' },
    inputTokens: { type: 'integer', description: 'Uncached input tokens billed for this agent.' },
    outputTokens: { type: 'integer' },
    cacheReadTokens: { type: 'integer', description: "This agent's prompt_cache_hit_tokens total." },
    cacheWriteTokens: { type: 'integer' },
    cacheHitPercent: { type: 'number' },
    lastActivity: { type: 'string' },
  },
}

const REPORT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['room', 'sessions', 'totals'],
  properties: {
    room: { type: 'string' },
    sessions: { type: 'array', items: SESSION_ROW },
    totals: {
      type: 'object',
      additionalProperties: false,
      required: ['sessions', 'requests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheHitPercent'],
      properties: {
        sessions: { type: 'integer' },
        requests: { type: 'integer' },
        inputTokens: { type: 'integer' },
        outputTokens: { type: 'integer' },
        cacheReadTokens: { type: 'integer' },
        cacheHitPercent: { type: 'number' },
      },
    },
  },
}

/** Refuse to register a schema the provider cannot compile. */
function assertObjectSchema(schema, at) {
  if (schema === null || typeof schema !== 'object' || schema.type !== 'object') {
    throw new Error(`usage-ledger: ${at} must be an object schema`)
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    throw new Error(`usage-ledger: ${at}.additionalProperties must be a boolean`)
  }
  if (schema.required !== undefined && !Array.isArray(schema.required)) {
    throw new Error(`usage-ledger: ${at}.required must be an object-level array`)
  }
}

/**
 * Install the ledger tool.
 * @param ctx - the plugin context.
 */
function apply(ctx) {
  assertObjectSchema(REPORT_PARAMETERS, 'usage_report.parameters')
  assertObjectSchema(REPORT_OUTPUT, 'usage_report.output')

  ctx.tools.register({
    name: 'usage_report',
    description: 'Report every agent\'s token and cache accounting separately, read from each Session\'s own log. '
      + 'Answers "is the cache counted per agent?" with numbers: requests, uncached input, cache-hit input and the '
      + 'hit rate per session. Accepts a room id (members of a dsh-agent-org room) or explicit session ids.',
    parameters: REPORT_PARAMETERS,
    output: {
      schema: REPORT_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: [
          value.room.length === 0 ? 'usage by session:' : `usage for room ${value.room}:`,
          ...value.sessions.map((row) => `  ${row.label}`
            + ` req=${String(row.requests)}`
            + ` in=${String(row.inputTokens)}`
            + ` out=${String(row.outputTokens)}`
            + ` cacheHit=${String(row.cacheReadTokens)}`
            + ` (${String(row.cacheHitPercent)}%)`),
          `  total: req=${String(value.totals.requests)} in=${String(value.totals.inputTokens)}`
            + ` out=${String(value.totals.outputTokens)} cacheHit=${String(value.totals.cacheReadTokens)}`
            + ` (${String(value.totals.cacheHitPercent)}%)`,
        ].join('\n'),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const wanted = []
      const room = typeof args.room === 'string' ? args.room.trim() : ''
      if (room.length > 0) {
        const rooms = await readRooms()
        const record = rooms?.[room]
        if (record === undefined || !Array.isArray(record.members)) {
          throw new Error(`usage-ledger: no room "${room}" in the agent-org index. Known rooms: `
            + `${Object.keys(rooms ?? {}).join(', ') || '(none)'}`)
        }
        for (const member of record.members) {
          if (typeof member?.sessionId === 'string') wanted.push({ sessionId: member.sessionId, label: `${room}/${member.id}` })
        }
      }
      for (const id of Array.isArray(args.sessions) ? args.sessions : []) {
        if (typeof id === 'string' && id.length > 0) wanted.push({ sessionId: id, label: id })
      }
      if (wanted.length === 0) {
        throw new Error('usage-ledger: pass `room` or `sessions`')
      }

      const sessions = []
      for (const entry of wanted) {
        const events = await eventsOf(ctx, entry.sessionId)
        if (events === undefined) continue
        sessions.push({ sessionId: entry.sessionId, label: entry.label, ...summarize(events) })
      }

      const sum = (key) => sessions.reduce((total, row) => total + Number(row[key] ?? 0), 0)
      const inputTokens = sum('inputTokens')
      const cacheReadTokens = sum('cacheReadTokens')
      const billable = inputTokens + cacheReadTokens
      return {
        room,
        sessions,
        totals: {
          sessions: sessions.length,
          requests: sum('requests'),
          inputTokens,
          outputTokens: sum('outputTokens'),
          cacheReadTokens,
          cacheHitPercent: billable === 0 ? 0 : Math.round((cacheReadTokens / billable) * 1000) / 10,
        },
      }
    },
  })
}

export { apply, summarize }
