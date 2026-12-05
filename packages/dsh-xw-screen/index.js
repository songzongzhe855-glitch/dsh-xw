/**
 * dsh-xw-screen — Host half.
 *
 * One tool: `screen_batch`. The model writes an ordered Computer-Use plan once;
 * this plugin executes every step itself (click/type/key/hotkey/scroll/wait/
 * focus/launch/snapshot) and returns the requested screenshots together in the
 * same tool result. A batch holds a process-wide desktop lease so two agents
 * never interleave their clicks.
 *
 * @module dsh-xw-screen
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizePlan, runPlan } from './lib/screen-plan.js'
import { dedupeSnapshotFrames, pngDimensions, snapshotFileName } from './lib/screen-shot.js'

export const name = 'dsh-xw-screen'

/** No hard dependency: losing a service degrades one surface, not the plugin. */
export const inject = []

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * Root for `saveSnapshots` files.
 *
 * The plugin's own state directory by default; `DSH_XW_SCREEN_SNAPSHOTS`
 * redirects it (tests and read-only installations).
 */
function snapshotRoot() {
  const override = process.env.DSH_XW_SCREEN_SNAPSHOTS
  if (typeof override === 'string' && override !== '') return override
  return join(MODULE_DIR, 'snapshots')
}

/** A session id safe to use as one directory name under the snapshot root. */
function sessionSegment(sessionId) {
  const text = typeof sessionId === 'string' ? sessionId : ''
  const safe = text.replace(/[^\w.-]+/g, '-').slice(0, 40)
  return safe === '' ? 'session' : safe
}

/** The path shown to the model: relative to the package dir when possible. */
function displayPath(absolute) {
  const rel = relative(MODULE_DIR, absolute)
  if (rel === '' || rel.startsWith('..')) return absolute
  return rel.split('\\').join('/')
}

/** File extension for one CUA media type. */
function extensionFor(mediaType) {
  if (mediaType === 'image/jpeg') return 'jpg'
  if (mediaType === 'image/webp') return 'webp'
  if (mediaType === 'image/gif') return 'gif'
  return 'png'
}

/**
 * Write one snapshot into the state directory and report path + pixel size.
 * @returns `{ path, bytes, width?, height? }` or undefined when not written.
 */
async function saveSnapshotFile(ctx, sessionId, image, order, stamp) {
  let bytes
  try {
    bytes = Buffer.from(String(image?.data ?? ''), 'base64')
  } catch {
    return undefined
  }
  if (bytes.length === 0) return undefined
  const mediaType = typeof image?.mediaType === 'string' ? image.mediaType : 'image/png'
  const directory = join(snapshotRoot(), sessionSegment(sessionId), String(stamp))
  const filename = snapshotFileName(order, image?.label, extensionFor(mediaType))
  try {
    await mkdir(directory, { recursive: true })
    const absolute = join(directory, filename)
    await writeFile(absolute, bytes)
    const dimensions = pngDimensions(bytes)
    return {
      path: displayPath(absolute),
      bytes: bytes.length,
      ...(dimensions === undefined ? {} : { width: dimensions.width, height: dimensions.height }),
    }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-xw-screen] 截图落盘失败：${messageOf(error)}`)
    return undefined
  }
}

/** Images produced by one batch, keyed by its tool execution. */
const batchContent = new WeakMap()

/** One desktop lease shared by every session of this process. */
const lease = {
  holder: null,
  active: 0,
  queue: [],
}

/** Wait budget for a batch that finds the desktop busy. */
const WAIT_TIMEOUT_MS = 10 * 60_000

/** Error message helper. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** First non-empty string among the arguments. */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/** Acquire the desktop lease for a whole batch. */
async function acquireDesktop(sessionId, signal) {
  if (lease.holder === sessionId) {
    lease.active += 1
    return
  }
  if (lease.holder === null && lease.queue.length === 0) {
    lease.holder = sessionId
    lease.active = 1
    return
  }
  await new Promise((resolve, reject) => {
    const waiter = { sessionId, resolve, reject, timer: undefined, onAbort: undefined }
    waiter.timer = setTimeout(() => {
      removeWaiter(waiter)
      reject(new Error('桌面正被另一个代理的批处理占用，排队超时；请稍后重试。'))
    }, WAIT_TIMEOUT_MS)
    waiter.onAbort = () => {
      removeWaiter(waiter)
      reject(Object.assign(new Error('界面批处理排队被取消'), { name: 'AbortError' }))
    }
    if (signal !== undefined) {
      if (signal.aborted === true) {
        clearTimeout(waiter.timer)
        reject(Object.assign(new Error('界面批处理排队被取消'), { name: 'AbortError' }))
        return
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
    }
    lease.queue.push(waiter)
  })
  lease.active += 1
}

/** Drop one waiter from the queue. */
function removeWaiter(waiter) {
  if (waiter.timer !== undefined) clearTimeout(waiter.timer)
  waiter.signal?.removeEventListener?.('abort', waiter.onAbort)
  const index = lease.queue.indexOf(waiter)
  if (index >= 0) lease.queue.splice(index, 1)
}

/** Release one batch and wake the next waiter. */
function releaseDesktop(sessionId) {
  if (lease.holder !== sessionId) return
  lease.active = Math.max(0, lease.active - 1)
  if (lease.active > 0) return
  const next = lease.queue.shift()
  if (next === undefined) {
    lease.holder = null
    return
  }
  lease.holder = next.sessionId
  lease.active = 1
  clearTimeout(next.timer)
  if (next.signal !== undefined) next.signal.removeEventListener?.('abort', next.onAbort)
  next.resolve()
}

/** Run one Computer-Use tool body for an agent, without the model in the loop. */
async function dispatch(ctx, agent, toolName, args, signal) {
  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
  if (tools === undefined || agent === undefined) return undefined
  let definition
  try {
    definition = typeof tools.executable === 'function' ? tools.executable(toolName, agent) : undefined
    if (definition === undefined && typeof tools.get === 'function') definition = tools.get(toolName, agent)
  } catch {
    definition = undefined
  }
  if (definition === undefined || typeof definition.execute !== 'function') return undefined
  const callId = `xw-screen-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  try {
    const value = await definition.execute(args ?? {}, {
      callId,
      rootCallId: callId,
      name: toolName,
      arguments: args ?? {},
      agent,
      signal,
      token: Symbol('xw-screen'),
      deferContext() {},
      concludeTurn() {},
    })
    return { isError: false, value }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-xw-screen] ${toolName}: ${messageOf(error)}`)
    return undefined
  }
}

/** Persist one screenshot as a model-facing attachment (or a file path fallback). */
async function persistImage(ctx, image, index) {
  let bytes
  try {
    bytes = Uint8Array.from(Buffer.from(image.data, 'base64'))
  } catch {
    return {}
  }
  const attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : undefined
  const label = String(image.label).replace(/[^\w\u4e00-\u9fa5-]+/g, '-').slice(0, 40)
  const fileName = `screen-${String(index + 1)}-${label || 'shot'}.png`
  if (attachments !== undefined && typeof attachments.saveImage === 'function') {
    try {
      const ref = await attachments.saveImage({ data: bytes, mediaType: image.mediaType, name: fileName })
      return { block: { type: 'image', attachment: ref } }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-xw-screen] 截图附件保存失败：${messageOf(error)}`)
    }
  }
  try {
    const directory = join(MODULE_DIR, '_screen-plan')
    await mkdir(directory, { recursive: true })
    const path = join(directory, `${String(Date.now())}-${String(index + 1)}-${label || 'shot'}.png`)
    await writeFile(path, bytes)
    return { path }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-xw-screen] 截图落盘失败：${messageOf(error)}`)
    return {}
  }
}

/** The `screen_batch` parameter schema. */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['steps'],
  properties: {
    steps: {
      type: 'array',
      description: 'Ordered steps executed by the program without returning to the model between them. '
        + 'Add {"action":"snapshot","label":"…"} at each point whose screen the model must see; at most 4 snapshots per batch.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['click', 'double_click', 'right_click', 'type', 'key', 'hotkey', 'scroll', 'wait', 'snapshot', 'focus', 'launch'],
            description: 'What this step does. snapshot captures the screen for the model.',
          },
          x: { type: 'number', description: 'Window/screen X for click/scroll.' },
          y: { type: 'number', description: 'Window/screen Y for click/scroll.' },
          pid: { type: 'number', description: 'Target process id for clicks/snapshots/focus.' },
          windowId: { type: 'number', description: 'Target window id for clicks/snapshots/focus.' },
          text: { type: 'string', description: 'Text to type (action type).' },
          key: { type: 'string', description: 'One key name (action key).' },
          keys: { type: 'array', items: { type: 'string' }, description: 'Hotkey combination (action hotkey).' },
          modifiers: { type: 'array', items: { type: 'string' }, description: 'Held modifiers for action key.' },
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
          amount: { type: 'number', description: 'Scroll ticks or pages.' },
          by: { type: 'string', enum: ['line', 'page'], description: 'Scroll granularity.' },
          ms: { type: 'number', description: 'Wait milliseconds (max 15000).' },
          label: { type: 'string', description: 'Caption for a snapshot.' },
          name: { type: 'string', description: 'App name for action launch.' },
          path: { type: 'string', description: 'Executable path for action launch.' },
          urls: { type: 'string', description: 'One URL to open.' },
          button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button for clicks.' },
          element_token: { type: 'string', description: 'Element token from a previous snapshot, instead of x/y.' },
        },
      },
    },
    stopOnError: { type: 'boolean', description: 'Default true: stop the plan at the first failed step.' },
    saveSnapshots: {
      type: 'boolean',
      description: 'When true, every `snapshot` image is also written into the plugin state directory (`snapshots/…`) '
        + 'and the result reports file paths + pixel sizes. Consecutive pixel-identical frames are de-duplicated '
        + '(one file and one inline image kept). Default false: inline images only, unchanged behaviour.',
    },
    maxDimension: {
      type: 'number',
      description: 'Optional plan-wide snapshot width cap (160..2000). Window captures pass it to the CUA max_dimension; '
        + 'whole-desktop captures have no resize knob and keep their native size.',
    },
  },
}

/** The tool output value (screenshots travel as content blocks). */
const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'message'],
  properties: {
    ok: { type: 'boolean' },
    message: { type: 'string' },
    images: { type: 'integer', description: 'How many screenshots were returned inline with this result.' },
    saved: { type: 'integer', description: 'How many snapshots were written to disk (saveSnapshots only).' },
    snapshots: {
      type: 'array',
      description: 'Saved snapshot files (saveSnapshots only); duplicate frames point at the kept file.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['step', 'path'],
        properties: {
          step: { type: 'number', description: '1-based plan step number that captured it.' },
          label: { type: 'string', description: 'Snapshot caption.' },
          path: { type: 'string', description: 'Path relative to the package directory (or absolute when redirected).' },
          width: { type: 'number', description: 'Pixel width, when the image is a PNG whose header could be read.' },
          height: { type: 'number', description: 'Pixel height, same availability as width.' },
          bytes: { type: 'integer', description: 'File size in bytes.' },
          duplicateOf: { type: 'string', description: 'Kept file path when this frame is a consecutive duplicate.' },
        },
      },
    },
  },
}

/** The schema subset the Harness accepts. */
const SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'description', 'title'])
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

/** Report the first unsupported construct (mirrors the Harness schema subset). */
function schemaViolation(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${path} 不是对象`
  for (const key of Object.keys(value)) {
    if (!SCHEMA_KEYS.has(key)) return `${path}.${key} 不是允许的关键字`
  }
  if (value.type !== undefined && !SCHEMA_TYPES.has(value.type)) return `${path}.type 不受支持`
  if (value.additionalProperties !== undefined && typeof value.additionalProperties !== 'boolean') {
    return `${path}.additionalProperties 必须是布尔值`
  }
  if (value.required !== undefined) {
    if (value.type !== 'object') return `${path}.required 只能出现在 object 上`
    if (!Array.isArray(value.required) || value.required.some((item) => typeof item !== 'string')) {
      return `${path}.required 必须是字符串数组`
    }
  }
  if (value.properties !== undefined) {
    if (value.type !== 'object') return `${path}.properties 只能出现在 object 上`
    for (const [key, child] of Object.entries(value.properties)) {
      const issue = schemaViolation(child, `${path}.properties.${key}`)
      if (issue !== undefined) return issue
    }
  }
  if (value.items !== undefined) {
    if (value.type !== 'array') return `${path}.items 只能出现在 array 上`
    const issue = schemaViolation(value.items, `${path}.items`)
    if (issue !== undefined) return issue
  }
  return undefined
}

/** Execute one `screen_batch` call. */
async function runBatch(ctx, args, exec) {
  let steps
  try {
    steps = normalizePlan(args?.steps)
  } catch (error) {
    return { ok: false, message: `批处理参数有误：${messageOf(error)}`, images: 0 }
  }
  const agent = exec?.agent
  if (agent === undefined || typeof agent.id !== 'string') {
    return { ok: false, message: 'screen_batch 需要在一个 agent 会话里调用', images: 0 }
  }
  const signal = exec.signal
  const saveSnapshots = args?.saveSnapshots === true
  const maxDimension = typeof args?.maxDimension === 'number' ? args.maxDimension : undefined
  const stamp = Date.now()
  await dispatch(ctx, agent, 'cua_driver_native__start_session', {}, signal)
  let leased = false
  try {
    await acquireDesktop(agent.id, signal)
    leased = true
    const result = await runPlan(steps, (toolName, stepArgs, stepSignal) => dispatch(
      ctx,
      agent,
      toolName,
      stepArgs,
      stepSignal ?? signal,
    ), { signal, stopOnError: args?.stopOnError !== false, snapshotMaxDimension: maxDimension })
    const frames = saveSnapshots
      ? dedupeSnapshotFrames(result.images)
      : result.images.map((image, index) => ({ image, index, duplicateOf: undefined }))
    const blocks = []
    const fallbackPaths = []
    const snapshots = []
    const snapshotLines = []
    const savedByIndex = new Map()
    let saved = 0
    let saveFailed = 0
    for (const entry of frames) {
      const image = entry.image
      // A consecutive duplicate is neither written nor returned again: one file
      // and one inline image are kept for the identical moment.
      if (saveSnapshots && entry.duplicateOf !== undefined) {
        const kept = savedByIndex.get(entry.duplicateOf)
        if (kept !== undefined) {
          snapshots.push({
            step: image.step,
            label: image.label,
            path: kept.path,
            ...(kept.width === undefined ? {} : { width: kept.width }),
            ...(kept.height === undefined ? {} : { height: kept.height }),
            duplicateOf: kept.path,
          })
          snapshotLines.push(`第 ${String(entry.index + 1)} 张与上一张像素完全相同，已去重（沿用 ${kept.path}）`)
          continue
        }
      }
      if (saveSnapshots) {
        const savedFile = await saveSnapshotFile(ctx, agent.id, image, saved + 1, stamp)
        if (savedFile === undefined) {
          saveFailed += 1
        } else {
          saved += 1
          const snapshot = {
            step: image.step,
            label: image.label,
            path: savedFile.path,
            ...(savedFile.width === undefined ? {} : { width: savedFile.width }),
            ...(savedFile.height === undefined ? {} : { height: savedFile.height }),
            bytes: savedFile.bytes,
          }
          savedByIndex.set(entry.index, snapshot)
          snapshots.push(snapshot)
          const sizeText = savedFile.width === undefined ? '' : `，${String(savedFile.width)}×${String(savedFile.height)}`
          snapshotLines.push(`截图已保存：${savedFile.path}（${String(savedFile.bytes)} 字节${sizeText}）`)
        }
      }
      const persisted = await persistImage(ctx, image, entry.index)
      if (persisted.block !== undefined) blocks.push(persisted.block)
      else if (persisted.path !== undefined) fallbackPaths.push(persisted.path)
    }
    const headline = `屏幕批处理：共 ${String(steps.length)} 步，失败 ${String(result.failed)} 步，`
      + `截图 ${String(result.images.length)} 张${saveSnapshots ? `，落盘 ${String(saved)} 张` : ''}。`
    const lines = [headline, ...result.lines, ...snapshotLines]
    if (saveFailed > 0) lines.push(`有 ${String(saveFailed)} 张截图落盘失败（内联图仍按原样返回）。`)
    if (fallbackPaths.length > 0) lines.push(`截图已落盘：${fallbackPaths.join('；')}`)
    const message = lines.join('\n')
    batchContent.set(exec, [{ type: 'text', text: message }, ...blocks])
    return {
      ok: result.failed === 0,
      message,
      images: blocks.length,
      ...(saveSnapshots ? { saved, snapshots } : {}),
    }
  } catch (error) {
    return { ok: false, message: `屏幕批处理失败：${messageOf(error)}`, images: 0, saved: 0 }
  } finally {
    if (leased) releaseDesktop(agent.id)
  }
}

/** Register the tool. */
function install(ctx) {
  const parametersIssue = schemaViolation(PARAMETERS, 'screen_batch.parameters')
  const outputIssue = schemaViolation(OUTPUT, 'screen_batch.output')
  if (parametersIssue !== undefined || outputIssue !== undefined) {
    ctx.logger?.warn?.(`[dsh-xw-screen] 跳过工具注册：${parametersIssue ?? outputIssue}`)
    return
  }
  ctx.tools.register({
    name: 'screen_batch',
    description: 'Run a short Computer-Use plan in ONE call: the model writes the ordered steps once, the program '
      + 'executes them (click/type/key/hotkey/scroll/wait/focus/launch) and returns the screenshots you asked for '
      + 'with `snapshot` steps all together at the end. Use it for simple or repetitive screen work instead of one '
      + 'model round trip per click. Set saveSnapshots:true to also write snapshots under the plugin state directory and '
      + 'get paths + pixel sizes (consecutive identical frames are de-duplicated); maxDimension caps window-snapshot '
      + 'width. Maximum 40 steps, 4 snapshots, waits up to 15s.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    projectContent(exec) {
      const content = batchContent.get(exec)
      if (content === undefined) return undefined
      batchContent.delete(exec)
      return content
    },
    isConcurrencySafe: () => false,
    execute: (args, exec) => runBatch(ctx, args, exec),
  })
}

/** Mount the tool. */
export function apply(ctx) {
  ctx.inject(['tools'], (scope) => {
    try {
      install(scope)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-xw-screen] 工具注册失败：${messageOf(error)}`)
    }
  })
}
