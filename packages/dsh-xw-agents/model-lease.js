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
 * @module dsh-xw-agents/model-lease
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
  keyOf(provider, model) {
    if (typeof provider !== 'string' || provider === '') throw new Error('model lease needs a provider')
    if (this.scope === 'route') {
      if (typeof model !== 'string' || model === '') throw new Error('route-scoped model lease needs a model')
      return `${provider}/${model}`
    }
    return provider
  }

  /** Current holder of one key, detached. */
  holderOf(provider, model) {
    const key = this.keyOf(provider, model)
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
    if (typeof owner !== 'string' || owner === '') throw new Error('model lease needs an owner session id')
    const key = this.keyOf(provider, model)
    const started = this.now()
    const held = this.holders.get(key)
    if (held === undefined) {
      this.holders.set(key, { key, provider, model, owner, since: this.now(), count: 1 })
      return { key, provider, model, waitedMs: 0 }
    }
    if (held.owner === owner) {
      held.count += 1
      return { key, provider, model, waitedMs: 0 }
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
  release(owner, provider, model = '') {
    const key = this.keyOf(provider, model)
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
      since: this.now(),
      count: 1,
    })
    waiter.resolve({ key, provider: waiter.provider, model: waiter.model, waitedMs })
  }
}
