/**
 * Screen-plan runner: one model-authored plan, executed by the program.
 *
 * The plain Computer-Use loop costs one model round trip per click. A plan lets
 * the model describe a short, repeatable sequence once — click here, type there,
 * snapshot this step — and the Host runs it without the model in the loop. Key
 * screenshots are collected during the run and returned together at the end, so
 * a simple or repetitive task costs one call instead of one call per action.
 *
 * This module is pure: the caller supplies `dispatch(name, args)`, which calls a
 * Computer-Use tool and resolves to `{ isError, value }`. Image extraction, the
 * attachment store and the desktop lease belong to `index.js`.
 *
 * @module dsh-xw-screen/lib/screen-plan
 */

/** Every action one step may declare. */
export const SCREEN_ACTIONS = [
  'click',
  'double_click',
  'right_click',
  'type',
  'key',
  'hotkey',
  'scroll',
  'wait',
  'snapshot',
  'focus',
  'launch',
]

/** Never run more steps than this in one plan. */
const MAX_STEPS = 40

/** Sleeps inside a plan are bounded so one bad step cannot stall the turn. */
const MAX_WAIT_MS = 15_000

/** CUA tool name for one action; `snapshot` maps to a read tool chosen at run time. */
function toolFor(action) {
  switch (action) {
    case 'click': return 'cua_driver_native__click'
    case 'double_click': return 'cua_driver_native__double_click'
    case 'right_click': return 'cua_driver_native__right_click'
    case 'type': return 'cua_driver_native__type_text'
    case 'key': return 'cua_driver_native__press_key'
    case 'hotkey': return 'cua_driver_native__hotkey'
    case 'scroll': return 'cua_driver_native__scroll'
    case 'focus': return 'cua_driver_native__bring_to_front'
    case 'launch': return 'cua_driver_native__launch_app'
    default: return undefined
  }
}

/** A number argument or undefined. */
function numberField(step, key) {
  const value = step[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** One short line describing a step, for the model-readable summary. */
function describeStep(step) {
  const action = step.action
  if (action === 'click' || action === 'double_click' || action === 'right_click') {
    return `${action} (${numberField(step, 'x') ?? '?'}, ${numberField(step, 'y') ?? '?'})`
  }
  if (action === 'type') return `type ${JSON.stringify(String(step.text ?? '')).slice(0, 40)}`
  if (action === 'key') return `key ${String(step.key ?? '')}`
  if (action === 'hotkey') return `hotkey ${Array.isArray(step.keys) ? step.keys.join('+') : '?'}`
  if (action === 'scroll') return `scroll ${String(step.direction ?? 'down')} ${numberField(step, 'amount') ?? 3}`
  if (action === 'wait') return `wait ${numberField(step, 'ms') ?? 0}ms`
  if (action === 'snapshot') return `snapshot ${String(step.label ?? '')}`.trim()
  if (action === 'focus') return `focus window ${numberField(step, 'windowId') ?? '?'}`
  if (action === 'launch') return `launch ${String(step.name ?? step.path ?? '')}`
  return action
}

/**
 * Validate and normalize a plan.
 *
 * The model's JSON is accepted as-is when it is already a step array; every
 * unknown action, missing coordinate or over-long plan is refused with a
 * Chinese message the model can act on.
 * @param input - the `steps` value from the tool call.
 * @returns normalized steps in run order.
 * @throws {Error} when the plan cannot be executed.
 */
export function normalizePlan(input) {
  if (!Array.isArray(input) || input.length === 0) throw new Error('steps 必须是非空数组')
  if (input.length > MAX_STEPS) throw new Error(`一次最多 ${String(MAX_STEPS)} 步，收到 ${String(input.length)} 步`)
  return input.map((raw, index) => {
    const at = `steps[${String(index)}]`
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${at} 必须是对象`)
    const action = typeof raw.action === 'string' ? raw.action.trim() : ''
    if (!SCREEN_ACTIONS.includes(action)) {
      throw new Error(`${at}.action 不受支持（${action || '空'}）；可用：${SCREEN_ACTIONS.join(' / ')}`)
    }
    if (action === 'click' || action === 'double_click' || action === 'right_click') {
      if (numberField(raw, 'x') === undefined || numberField(raw, 'y') === undefined) {
        throw new Error(`${at} 需要 x 和 y 坐标`)
      }
    }
    if (action === 'type' && typeof raw.text !== 'string') throw new Error(`${at} 需要 text`)
    if (action === 'key' && typeof raw.key !== 'string') throw new Error(`${at} 需要 key`)
    if (action === 'hotkey' && (!Array.isArray(raw.keys) || raw.keys.length < 2)) {
      throw new Error(`${at} 需要 keys 数组（至少两个，如 ["ctrl","c"]）`)
    }
    if (action === 'wait') {
      const ms = numberField(raw, 'ms')
      if (ms === undefined || ms < 0) throw new Error(`${at} 需要非负 ms`)
      if (ms > MAX_WAIT_MS) throw new Error(`${at}.ms 最多 ${String(MAX_WAIT_MS)} 毫秒`)
    }
    if (action === 'focus' && (numberField(raw, 'pid') === undefined || numberField(raw, 'windowId') === undefined)) {
      throw new Error(`${at} 需要 pid 和 windowId`)
    }
    return { ...raw, action }
  })
}

/** Arguments handed to the CUA tool for one step (without the snapshot helper). */
function argsFor(step) {
  if (step.action === 'click' || step.action === 'double_click' || step.action === 'right_click') {
    return {
      x: step.x,
      y: step.y,
      ...numberField(step, 'pid') === undefined ? {} : { pid: step.pid },
      ...numberField(step, 'windowId') === undefined ? {} : { window_id: step.windowId },
      ...numberField(step, 'window_id') === undefined ? {} : { window_id: step.window_id },
      ...typeof step.element_token === 'string' ? { element_token: step.element_token } : {},
      ...typeof step.button === 'string' ? { button: step.button } : {},
    }
  }
  if (step.action === 'type') return { text: step.text }
  if (step.action === 'key') {
    return {
      key: step.key,
      ...Array.isArray(step.modifiers) ? { modifiers: step.modifiers } : {},
      ...numberField(step, 'pid') === undefined ? {} : { pid: step.pid },
    }
  }
  if (step.action === 'hotkey') {
    return { keys: step.keys, ...numberField(step, 'pid') === undefined ? {} : { pid: step.pid } }
  }
  if (step.action === 'scroll') {
    return {
      direction: typeof step.direction === 'string' ? step.direction : 'down',
      amount: numberField(step, 'amount') ?? 3,
      by: typeof step.by === 'string' ? step.by : 'line',
      ...numberField(step, 'x') === undefined ? {} : { x: step.x },
      ...numberField(step, 'y') === undefined ? {} : { y: step.y },
    }
  }
  if (step.action === 'focus') return { pid: step.pid, window_id: step.windowId ?? step.window_id }
  if (step.action === 'launch') {
    return {
      ...typeof step.name === 'string' ? { name: step.name } : {},
      ...typeof step.path === 'string' ? { path: step.path } : {},
      ...typeof step.urls === 'string' ? { urls: [step.urls] } : {},
    }
  }
  return {}
}

/** First text block of a tool value, for the human-readable step line. */
function firstText(value) {
  if (Array.isArray(value?.content)) {
    for (const block of value.content) {
      if (block?.type === 'text' && typeof block.text === 'string') return block.text
    }
  }
  return ''
}

/** Image blocks of a tool value (MCP content shape: `{type:'image', data, mimeType}`). */
export function imagesOf(value) {
  if (!Array.isArray(value?.content)) return []
  return value.content.filter((block) => block !== null && typeof block === 'object'
    && block.type === 'image'
    && typeof block.data === 'string'
    && typeof block.mimeType === 'string')
}

/**
 * Run one plan.
 *
 * @param steps - normalized steps.
 * @param dispatch - `(toolName, args, signal) => Promise<{isError, value}>`.
 * @param options - `{ signal, sleep, maxSnapshots, stopOnError, snapshotMaxDimension }`.
 * @returns `{ lines, images, failed }` where images are `{ step, label, data, mediaType }`.
 */
export async function runPlan(steps, dispatch, options = {}) {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const maxSnapshots = options.maxSnapshots ?? 4
  const stopOnError = options.stopOnError !== false
  const signal = options.signal
  // Optional plan-wide snapshot width cap: window captures pass it to the CUA
  // max_dimension; whole-desktop captures have no resize knob today.
  const snapshotMaxDimension = typeof options.snapshotMaxDimension === 'number' && Number.isFinite(options.snapshotMaxDimension)
    ? Math.max(160, Math.min(2000, Math.floor(options.snapshotMaxDimension)))
    : 900
  const lines = []
  const images = []
  let failed = 0
  for (const [index, step] of steps.entries()) {
    if (signal?.aborted === true) {
      lines.push(`${String(index + 1)}. 已取消`)
      break
    }
    const label = describeStep(step)
    try {
      if (step.action === 'wait') {
        await sleep(numberField(step, 'ms') ?? 0)
        lines.push(`${String(index + 1)}. ${label} ✓`)
        continue
      }
      if (step.action === 'snapshot') {
        if (images.length >= maxSnapshots) {
          lines.push(`${String(index + 1)}. ${label} 跳过（截图上限 ${String(maxSnapshots)}）`)
          continue
        }
        const pid = numberField(step, 'pid')
        const windowId = numberField(step, 'windowId') ?? numberField(step, 'window_id')
        const name = windowId === undefined || pid === undefined
          ? 'cua_driver_native__get_desktop_state'
          : 'cua_driver_native__get_window_state'
        const args = name.endsWith('get_window_state')
          ? { pid, window_id: windowId, include_accessibility_tree: false, max_dimension: snapshotMaxDimension }
          : {}
        const result = await dispatch(name, args, signal)
        const found = imagesOf(result?.value)
        if (result?.isError === true || found.length === 0) {
          failed += 1
          lines.push(`${String(index + 1)}. ${label} ✗ ${String(firstText(result?.value) || '无截图').slice(0, 120)}`)
          if (stopOnError) break
          continue
        }
        images.push({
          step: index + 1,
          label: typeof step.label === 'string' && step.label !== '' ? step.label : `截图 ${String(images.length + 1)}`,
          data: found[0].data,
          mediaType: found[0].mimeType,
        })
        lines.push(`${String(index + 1)}. ${label} ✓`)
        continue
      }
      const name = toolFor(step.action)
      if (name === undefined) throw new Error(`内部错误：没有 ${step.action} 对应的工具`)
      const result = await dispatch(name, argsFor(step), signal)
      if (result?.isError === true) {
        failed += 1
        lines.push(`${String(index + 1)}. ${label} ✗ ${String(firstText(result?.value) || '失败').slice(0, 120)}`)
        if (stopOnError) break
        continue
      }
      const text = firstText(result?.value)
      lines.push(`${String(index + 1)}. ${label} ✓${text === '' ? '' : ` ${text.slice(0, 80)}`}`)
    } catch (error) {
      failed += 1
      lines.push(`${String(index + 1)}. ${label} ✗ ${error instanceof Error ? error.message : String(error)}`)
      if (stopOnError) break
    }
  }
  return { lines, images, failed }
}
