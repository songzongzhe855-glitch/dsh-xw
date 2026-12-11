/**
 * Prompt-source guard — pure policy for "prompt-contributing plugins default off".
 *
 * DSH has no per-entry ownership for system-prompt contributions, so content
 * filtering is not possible without breaking on framework upgrades. The safe
 * product rule is plugin-level: a plugin that contributes to the system prompt
 * is OFF by default, and turning it on is a user decision.
 *
 * This module owns only the bookkeeping rules; it never calls a Host service:
 *
 *   - The FIRST run grandfathered every prompt contributor that was already
 *     installed. Upgrading must not suddenly switch off a knowledge base or a
 *     design studio the user was relying on.
 *   - Later runs treat a prompt contributor with no history as NEW and default
 *     it off.
 *   - A user enabling a plugin — through this plugin's page or the official
 *     Plugins page — is recorded as `approved` and is never auto-disabled.
 *   - A disable that only takes effect after a DSH restart stays
 *     `pendingRestart` until the runtime really reports the plugin as disabled;
 *     it must not be mistaken for the user re-enabling it.
 *
 * The Host owns the actual `pluginManager.setBundleEnabled` / `setPluginEnabled`
 * calls and persists the guard in `.state.json`; this module stays testable
 * without DSH.
 *
 * @module dsh-plugin-drawers/lib/prompt-guard
 */

/** The prompt-guard state version written into `.state.json`. */
export const PROMPT_GUARD_VERSION = 1

/** Disable outcomes that mean "the persisted state says off". */
const SETTLED_DISABLE = new Set(['applied', 'restart-required'])

/**
 * Records that can turn into user approval when the runtime reports the plugin
 * enabled again. `already-disabled` is included: a plugin that arrived switched
 * off and is then enabled by the user is approval too, not a new source to close.
 */
const APPROVABLE = new Set(['applied', 'restart-required', 'already-disabled'])

/** Outcomes that should not be retried automatically in the same boot. */
const BLOCKED_OUTCOMES = new Set(['overridden', 'blocked'])

/** Keys that must never be used as plain-object keys. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** A package name that may be used as a map key. */
function isPackageName(value) {
  return typeof value === 'string' && value !== '' && value.length <= 200
    && !UNSAFE_KEYS.has(value) && /^[@\w./-]+$/.test(value)
}

/** A finite timestamp or null. */
function timestampOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null
}

/** An empty map whose keys cannot reach Object.prototype. */
function emptyMap() {
  return Object.create(null)
}

/**
 * The empty guard for a profile that has never run this feature.
 * @returns `{ version, initializedAt: null, grandfathered: {}, approved: {}, disabled: {}, strictAt: null, lastTickAt: null }`.
 */
export function emptyPromptGuard() {
  return {
    version: PROMPT_GUARD_VERSION,
    initializedAt: null,
    grandfathered: emptyMap(),
    approved: emptyMap(),
    disabled: emptyMap(),
    strictAt: null,
    lastTickAt: null,
  }
}

/**
 * Normalize a parsed `promptGuard` object from disk.
 *
 * Unknown keys and malformed records are dropped rather than trusted: the file
 * survives crashes and hand edits, and a bad record must not be able to switch
 * a plugin on or off by itself.
 * @param input - whatever was parsed from `.state.json`.
 * @returns a valid guard object (possibly empty).
 */
export function normalizePromptGuard(input) {
  const guard = emptyPromptGuard()
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return guard
  guard.initializedAt = timestampOf(input.initializedAt)
  guard.strictAt = timestampOf(input.strictAt)
  guard.lastTickAt = timestampOf(input.lastTickAt)
  for (const key of ['grandfathered', 'approved']) {
    const source = input[key]
    if (source === null || typeof source !== 'object' || Array.isArray(source)) continue
    for (const [name, value] of Object.entries(source)) {
      if (!isPackageName(name)) continue
      if (value === true) guard[key][name] = true
    }
  }
  const disabled = input.disabled
  if (disabled !== null && typeof disabled === 'object' && !Array.isArray(disabled)) {
    for (const [name, value] of Object.entries(disabled)) {
      if (!isPackageName(name) || value === null || typeof value !== 'object' || Array.isArray(value)) continue
      guard.disabled[name] = {
        at: timestampOf(value.at),
        by: value.by === 'strict' || value.by === 'manual' ? value.by : 'auto',
        status: typeof value.status === 'string' ? value.status.slice(0, 40) : 'unknown',
        pendingRestart: value.pendingRestart === true,
        bundle: value.bundle === true,
        message: typeof value.message === 'string' ? value.message.slice(0, 500) : undefined,
        readOnlyReason: typeof value.readOnlyReason === 'string' ? value.readOnlyReason.slice(0, 120) : undefined,
        attempts: typeof value.attempts === 'number' && Number.isFinite(value.attempts) && value.attempts > 0
          ? Math.floor(value.attempts) : 0,
        retryAt: timestampOf(value.retryAt),
      }
    }
  }
  return guard
}

/**
 * Decide what the guard should do for one inventory snapshot.
 *
 * Pure: it only reads the sources and the guard, and returns the actions the
 * Host should perform. Sources are consumed in array order.
 *
 * @param sources - prompt-contributing plugins: `{ name, enabled, readOnlyReason?, pendingRestart? }`.
 * @param guard - the normalized guard.
 * @param options - `{ now }` for retry timing (defaults to Date.now()).
 * @returns `{ firstRun, grandfather, disable, approve, observeDisabled, settleRestart }`
 *   where every list holds package names.
 */
export function promptPolicyDecisions(sources, guard, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const list = Array.isArray(sources) ? sources.filter((source) => source !== null && typeof source === 'object' && isPackageName(source.name)) : []
  if (guard === null || typeof guard !== 'object' || guard.initializedAt === null) {
    // First run: keep everything that is installed now exactly as it is.
    return {
      firstRun: true,
      grandfather: list.map((source) => source.name),
      disable: [],
      approve: [],
      observeDisabled: [],
      settleRestart: [],
    }
  }
  const disable = []
  const approve = []
  const observeDisabled = []
  const settleRestart = []
  for (const source of list) {
    const name = source.name
    const record = guard.disabled[name]
    const enabled = source.enabled === true
    if (!enabled) {
      // The runtime finally reports the plugin as off: a pending restart is
      // settled and an unmanaged plugin is recorded as "was already off so the
      // user enabling it later counts as approval".
      if (record !== undefined) {
        if (record.pendingRestart === true) settleRestart.push(name)
      } else if (guard.grandfathered[name] !== true && guard.approved[name] !== true
        && source.readOnlyReason === undefined) {
        observeDisabled.push(name)
      }
      continue
    }
    if (record !== undefined) {
      // A restart-pending record is not user approval: the runtime simply has
      // not restarted yet. A blocked/overridden record stays as is; a failed
      // one is retried after its backoff.
      if (record.pendingRestart !== true && APPROVABLE.has(record.status)) approve.push(name)
      else if (record.status === 'failed' && (record.retryAt === null || record.retryAt <= now)) disable.push(name)
      continue
    }
    if (guard.grandfathered[name] === true || guard.approved[name] === true) continue
    // New prompt contributor: default off. A read-only plugin cannot be
    // addressed; the Host records it as blocked instead of silently ignoring it.
    disable.push(name)
  }
  return { firstRun: false, grandfather: [], disable, approve, observeDisabled, settleRestart }
}

/**
 * Whether a disable record should be retried now.
 * @param record - one `guard.disabled[name]` record.
 * @param now - current timestamp.
 * @returns `true` for a failed attempt whose backoff elapsed.
 */
export function promptRetryDue(record, now) {
  if (record === null || typeof record !== 'object') return false
  if (record.status !== 'failed') return false
  if (record.retryAt === null || record.retryAt === undefined) return true
  return record.retryAt <= now
}

/**
 * The status label code this feature shows for one source.
 *
 * The Host sends the code, the Client owns the Chinese copy, so the same wire
 * value keeps working if the language or wording changes.
 * @param source - `{ name, enabled }`.
 * @param guard - normalized guard.
 * @returns one of `grandfathered`, `approved`, `auto-disabled`, `strict-disabled`,
 *   `manual-disabled`, `pending-restart`, `already-disabled`, `blocked`, `failed`,
 *   `overridden`, `pending`.
 */
export function promptSourceStatus(source, guard) {
  const name = source?.name
  if (typeof name !== 'string') return 'pending'
  const record = guard?.disabled?.[name]
  if (record !== undefined) {
    if (record.pendingRestart === true) return 'pending-restart'
    if (record.status === 'blocked') return 'blocked'
    if (record.status === 'overridden') return 'overridden'
    if (record.status === 'failed') return 'failed'
    if (record.status === 'already-disabled') return 'already-disabled'
    if (record.status === 'applied' || record.status === 'restart-required') {
      return record.by === 'strict' ? 'strict-disabled' : record.by === 'manual' ? 'manual-disabled' : 'auto-disabled'
    }
    return 'pending'
  }
  if (source?.enabled === true && guard?.approved?.[name] === true) return 'approved'
  if (source?.enabled !== true && guard?.approved?.[name] === true) return 'approved-pending'
  if (source?.enabled === true && guard?.grandfathered?.[name] === true) return 'grandfathered'
  return source?.enabled === true ? 'present' : 'already-disabled'
}

/**
 * Fold the outcome of one manager call into a guard record.
 *
 * `application` is a `ChangeResult.application` (`applied`, `restart-required`,
 * `overridden`, `failed`, `cancelled`) or this plugin's own `blocked` marker.
 * @param existing - the previous record, if any.
 * @param outcome - `{ status, message?, readOnlyReason?, bundle?, by?, now }`.
 * @returns the record to persist.
 */
export function promptDisableRecord(existing, outcome) {
  const now = typeof outcome.now === 'number' ? outcome.now : Date.now()
  const attempts = (existing?.attempts ?? 0) + 1
  const status = typeof outcome.status === 'string' ? outcome.status : 'failed'
  const record = {
    at: now,
    by: outcome.by === 'strict' || outcome.by === 'manual' ? outcome.by : 'auto',
    status,
    pendingRestart: status === 'restart-required',
    bundle: outcome.bundle === true,
    attempts,
  }
  if (typeof outcome.message === 'string' && outcome.message !== '') record.message = outcome.message.slice(0, 500)
  if (typeof outcome.readOnlyReason === 'string' && outcome.readOnlyReason !== '') {
    record.readOnlyReason = outcome.readOnlyReason.slice(0, 120)
  }
  if (status === 'failed') record.retryAt = now + 120_000
  return record
}

/** Whether a record means the plugin is already off because of this feature. */
export function promptManagedOff(record) {
  if (record === null || record === undefined) return false
  return SETTLED_DISABLE.has(record.status) && record.pendingRestart !== true
}

export { BLOCKED_OUTCOMES }
