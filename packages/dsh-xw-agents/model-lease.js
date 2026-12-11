/**
 * Model-provider leases: one key, one task at a time, other leaders queue.
 *
 * A provider API key carries a context cache; letting two leaders drive the same
 * key with different conversations throws that cache away on every turn and,
 * for priced accounts, multiplies usage. This registry makes the key a leased
 * resource:
 *
 *  - the first owner acquires it and runs its subagent;
 *  - another leader that asks for the same key waits in FIFO order (or gets a
 *    `ModelLeaseBusyError` when it must not wait);
 *  - the key returns when the holder's subagent reaches idle, i.e. when the task
 *    no longer needs the model and its context cache may be dropped.
 *
 * Scope is `provider` by default because one key usually serves one provider;
 * `route` narrows the lease to one provider/model pair.
 *
 * The module is pure: timers and cancellation are the caller's `signal`, the
 * clock is injectable for tests.
 *
 * @module dsh-agent-org/model-lease
 */

/** Rejection raised when a lease cannot be granted within the wait budget. */
export class ModelLeaseBusyError extends Error {
  /**
   * @param message - model-facing explanation.
   * @param detail - `{ key, holder, position, waitedMs }`.
   */
  constructor(message, detail = {}) {
    super(message)
    this.name = 'ModelLeaseBusyError'
    this.key = detail.key
    this.holder = detail.holder
    this.position = detail.position
    this.waitedMs = detail.waitedMs
  }
}

/** FIFO registry of provider/model leases. */
export class ModelLeaseRegistry {
  /**
   * @param options - `{ scope, waitTimeoutMs, now }`.
   *   `scope`: `provider` (default) or `route`.
   *   `waitTimeoutMs`: how long one acquirer may queue (default 10 minutes).
   *   `now`: clock injection for tests.
   */
  constructor(options = {}) {
    this.scope = options.scope === 'route' ? 'route' : 'provider'
    this.waitTimeoutMs = typeof options.waitTimeoutMs === 'number' && options.waitTimeoutMs >= 0
      ? options.waitTimeoutMs
      : 10 * 60_000
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    /** @type {Map<string, {key: string, provider: string, model: string, owner: string, since: number, count: number}>} */
    this.holders = new Map()
    /** @type {Map<string, Array<object>>} */
    this.waiters = new Map()
  }

  /** Stable lease key for one requested route. */
  keyOf(provider, model, scope = this.scope) {
    if (typeof provider !== 'string' || provider === '') throw new Error('model lease needs a provider')
    if (scope === 'route') {
      if (typeof model !== 'string' || model === '') throw new Error('route-scoped model lease needs a model')
      return `${provider}/${model}`
    }
    return provider
  }

  /** Current holder of one key, detached. */
  holderOf(provider, model, scope = this.scope) {
    const key = this.keyOf(provider, model, scope)
    const holder = this.holders.get(key)
    if (holder === undefined) return undefined
    return { ...holder }
  }

  /**
   * Acquire a lease for one owner, waiting in FIFO order when held elsewhere.
   *
   * Re-entrant: the same owner acquiring twice increments its hold count, so a
   * leader that dispatches several children on one key does not queue behind
   * itself.
   *
   * @param request - `{ provider, model, owner, wait, signal }`.
   * @returns `{ key, provider, model, waitedMs }` once granted.
   * @throws {ModelLeaseBusyError} on timeout, cancellation, or `wait:false`.
   */
  async acquire(request) {
    const provider = request.provider
    const model = typeof request.model === 'string' ? request.model : ''
    const owner = request.owner
    const scope = request.scope === 'route' || request.scope === 'provider' ? request.scope : this.scope
    if (typeof owner !== 'string' || owner === '') throw new Error('model lease needs an owner session id')
    const key = this.keyOf(provider, model, scope)
    const started = this.now()
    const held = this.holders.get(key)
    if (held === undefined) {
      this.holders.set(key, { key, provider, model, owner, scope, since: this.now(), count: 1 })
      return { key, provider, model, scope, waitedMs: 0 }
    }
    if (held.owner === owner) {
      held.count += 1
      return { key, provider, model, scope, waitedMs: 0 }
    }
    if (request.wait === false) {
      throw new ModelLeaseBusyError(
        `模型 ${key} 正被另一个 leader（${held.owner}）使用；需要排队请省略 wait:false。`,
        { key, holder: { ...held }, position: 0, waitedMs: 0 },
      )
    }
    return await new Promise((resolve, reject) => {
      const waiter = {
        key,
        provider,
        model,
        owner,
        scope,
        enqueuedAt: this.now(),
        resolve,
        reject,
        timer: undefined,
        signal: request.signal,
        onAbort: undefined,
      }
      const queue = this.waiters.get(key) ?? []
      queue.push(waiter)
      this.waiters.set(key, queue)
      const finish = (error) => {
        this.#removeWaiter(key, waiter)
        if (error !== undefined) reject(error)
      }
      const timeoutMs = typeof request.timeoutMs === 'number' ? request.timeoutMs : this.waitTimeoutMs
      waiter.timer = setTimeout(() => {
        const position = (this.waiters.get(key) ?? []).indexOf(waiter)
        finish(new ModelLeaseBusyError(
          `模型 ${key} 排队超时（等了约 ${String(Math.round((this.now() - started) / 1000))} 秒，`
          + `前面还有 ${String(Math.max(0, position))} 个 leader）。`,
          { key, holder: this.holders.get(key), position: Math.max(0, position), waitedMs: this.now() - started },
        ))
      }, timeoutMs)
      if (request.signal !== undefined) {
        waiter.onAbort = () => {
          finish(Object.assign(new Error('模型排队已取消。'), { name: 'AbortError' }))
        }
        if (request.signal.aborted === true) {
          waiter.onAbort()
          return
        }
        request.signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      // The holder may have released between the check above and our enqueue.
      if (this.holders.get(key) === undefined) {
        this.#grant(key, waiter)
      }
    })
  }

  /**
   * Release one hold for an owner.
   * @returns whether this call released the key (and woke the next waiter).
   */
  release(owner, provider, model = '', scope = this.scope) {
    const key = this.keyOf(provider, model, scope)
    const held = this.holders.get(key)
    if (held === undefined) return false
    if (held.owner !== owner) return false
    held.count -= 1
    if (held.count > 0) return false
    this.#handOver(key)
    return true
  }

  /** Release every key one owner holds. */
  releaseOwner(owner) {
    const released = []
    for (const [key, held] of [...this.holders.entries()]) {
      if (held.owner !== owner) continue
      this.#handOver(key)
      released.push(key)
    }
    return released
  }

  /** Detached view of all leases and queues. */
  snapshot() {
    const rows = []
    for (const [key, held] of this.holders.entries()) {
      const queue = this.waiters.get(key) ?? []
      rows.push({
        key,
        provider: held.provider,
        model: held.model,
        holder: held.owner,
        scope: held.scope ?? this.scope,
        since: held.since,
        count: held.count,
        queue: queue.map((waiter) => ({ owner: waiter.owner, waitingMs: Math.max(0, this.now() - waiter.enqueuedAt) })),
      })
    }
    return rows
  }

  /** Remove a waiter and clear its timer/listener. */
  #removeWaiter(key, waiter) {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer)
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener?.('abort', waiter.onAbort)
    }
    const queue = this.waiters.get(key)
    if (queue === undefined) return
    const index = queue.indexOf(waiter)
    if (index >= 0) queue.splice(index, 1)
    if (queue.length === 0) this.waiters.delete(key)
  }

  /** Hand one key to its next waiter, or clear it. */
  #handOver(key) {
    this.holders.delete(key)
    const queue = this.waiters.get(key)
    if (queue === undefined || queue.length === 0) return
    const next = queue.shift()
    if (queue.length === 0) this.waiters.delete(key)
    if (next === undefined) return
    this.#grant(key, next)
  }

  /** Grant one queued waiter. */
  #grant(key, waiter) {
    this.#removeWaiter(key, waiter)
    const waitedMs = Math.max(0, this.now() - waiter.enqueuedAt)
    this.holders.set(key, {
      key,
      provider: waiter.provider,
      model: waiter.model,
      owner: waiter.owner,
      scope: waiter.scope ?? this.scope,
      since: this.now(),
      count: 1,
    })
    waiter.resolve({ key, provider: waiter.provider, model: waiter.model, scope: waiter.scope ?? this.scope, waitedMs })
  }
}

/**
 * Walk one session id up its parent links, nearest ancestor first.
 *
 * The host records a subagent's parent in its session header (`parentSession`);
 * `parents` is that relation collected from `agent/created`. The walk is bounded
 * so a malformed or cyclic map cannot hang a dispatch.
 *
 * @param {Map<string, string>} parents - child session id -> parent session id.
 * @param {string} sessionId - session whose ancestry is asked.
 * @param {number} limit - maximum levels walked.
 * @returns {string[]} ancestor session ids, nearest first.
 */
export function ancestorChainOf(parents, sessionId, limit = 32) {
  const chain = []
  let current = sessionId
  for (let index = 0; index < limit; index += 1) {
    const parent = parents.get(current)
    if (typeof parent !== 'string' || parent === '' || parent === current) break
    chain.push(parent)
    current = parent
  }
  return chain
}

/** Whether one provider may let a descendant reuse an ancestor's lease. */
export function leaseInheritanceAllowed(provider, inherited) {
  if (!Array.isArray(inherited)) return false
  return inherited.includes('*') || inherited.includes(provider)
}

/**
 * Lease granularity for one provider.
 *
 * Only providers the user opted into get route granularity — different models of
 * that provider may run at the same time, while the SAME model still queues. All
 * other providers keep the provider-wide lock, so one leader's subagent owns the
 * whole key until its task fully completes.
 *
 * @param {string} provider - provider id.
 * @param {string[]} concurrentProviders - providers opted into different-model concurrency.
 * @param {'provider'|'route'} fallback - global leaseScope setting.
 * @returns {'provider'|'route'}
 */
export function providerLeaseScope(provider, concurrentProviders, fallback = 'provider') {
  if (Array.isArray(concurrentProviders) && (concurrentProviders.includes('*') || concurrentProviders.includes(provider))) {
    return 'route'
  }
  return fallback === 'route' ? 'route' : 'provider'
}

/**
 * Decide what a nested dispatch does when the key is already held.
 *
 * - `free`: nobody else holds the key, or the holder is this same session;
 * - `inherit`: the holder is an ancestor of the caller and the provider allows
 *   parent/child inheritance, so the call runs without a second lease;
 * - `refuse`: the holder is an ancestor but inheriting is not allowed: the SAME
 *   model is never run twice at once, and providers not opted in never inherit.
 *   Fail immediately instead of queueing until two layers deadlock.
 *
 * @param {{ owner: string, holderOwner?: string, holderModel?: string, model?: string, provider: string, parents: Map<string, string>, inherited: string[] }} request
 * @returns {'free' | 'inherit' | 'refuse'}
 */
export function nestedLeaseDecision(request) {
  const { owner, holderOwner, holderModel, model, provider, parents, inherited } = request
  if (holderOwner === undefined || holderOwner === owner) return 'free'
  const chain = ancestorChainOf(parents, owner)
  if (!chain.includes(holderOwner)) return 'free'
  // The same model never runs concurrently, whoever asks.
  if (typeof holderModel === 'string' && typeof model === 'string' && holderModel === model) return 'refuse'
  return leaseInheritanceAllowed(provider, inherited) ? 'inherit' : 'refuse'
}

/**
 * Read the `leaseInheritProviders` config value.
 *
 * Accepts a JSON array (`["workbuddy"]`) or a plain comma-separated list
 * (`workbuddy, youhua`), because the config field is a text box in the UI.
 *
 * @param {unknown} raw - config value as stored.
 * @returns {string[]} provider ids; empty means strict serialization.
 */
export function parseProviderList(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return []
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item) => typeof item === 'string' && item.trim() !== '')
        .map((item) => item.trim())
    }
  } catch {
    // Fall through to the comma-separated form.
  }
  return text.split(',').map((item) => item.trim()).filter((item) => item !== '')
}
