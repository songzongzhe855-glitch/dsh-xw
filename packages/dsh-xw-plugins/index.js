/**
 * dsh-plugin-drawers — Host half.
 *
 * One product question: "DSH 插件太多，用户管不过来". The answer is one
 * conversation tab (`conversation.view` id `plugins`) that lists ONLY targeted
 * plugins — the ones that add tools/skills to the agent — with a per-SESSION
 * switch for each. Turning one off hides that plugin's tools from THAT session's
 * agent, through the documented per-agent restriction
 * (`agent.ctx.tools.restrict({ deny })`), and stores the choice in `.state.json`
 * keyed by session id. Other sessions are untouched.
 *
 * Global enablement stays with the official Plugins page: the merged
 * 「曦薇 · 智能体团队」 bundle page already lists its own rows with the official
 * per-row switches, so this package no longer contributes a detail-section copy
 * of that list (the old `plugins.detail.section` seat is gone).
 *
 * Evidence lives only on the Host:
 *
 *   - `pluginManager.listPlugins()` — the authoritative list of Loader rows,
 *     their enablement, and their fiber phase.
 *   - `configEditor.entries()`      — profile-owned rows and their patch ids
 *     (fallback inventory when plugin-manager is not composed).
 *   - `profileContext.dir` / `configEditor.documentPath` — where the profile's
 *     `node_modules` is, hence every installed package's `package.json`
 *     (`dsh.client`, `dsh.bundle`, `meta`) and its Host module source.
 *   - `typert.listPackages()`      — generated package reflection, used as an
 *     extra "this package has a client face" signal.
 *   - `clientModules.graph()`      — the composed Web boot graph: membership is
 *     direct proof that a package has a browser half.
 *   - `tools.definitions()`        — the registered global tool names; a
 *     plugin's source-declared names are only trusted when they exist here.
 *   - `agents.list()` / `agent/created` / `agent/disposed` / `tools/change` —
 *     the live agents whose tool visibility this plugin edits, and the events
 *     that let it apply a stored choice to a live session now and retry when a
 *     late plugin registration makes a name resolvable.
 *
 * Nothing here mutates profile files directly. Enablement goes through
 * `pluginManager.setPluginEnabled` (the documented owner of that state), and
 * per-session choices / kind overrides live in `.state.json` beside this module.
 *
 * @module dsh-plugin-drawers
 */

import { access, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  applyOverride,
  classify,
  kindOf,
  KIND_META,
  localized,
  parseBundlePatchEntries,
  parseManifestFacts,
  resolveSubpathExport,
  scanPromptNames,
  scanPromptTextEvidence,
  scanSourceMarkers,
  scanToolNames,
  scanToolPrefixes,
  summarize,
} from './lib/classify.js'
import { CuaArbiter, CuaBusyError, cuaLaneOf, cuaToolKind } from './lib/cua-arbiter.js'
import {
  emptyPromptGuard,
  normalizePromptGuard,
  promptDisableRecord,
  promptPolicyDecisions,
  promptSourceStatus,
} from './lib/prompt-guard.js'

export const name = 'dsh-plugin-drawers'

/**
 * The one desktop arbiter for this Host.
 *
 * One plugin instance owns it: Host plugin reloads create a fresh module, and
 * the previous instance's timer/waiters are dropped by the effect in `apply`.
 * It is module level (not per-request) because a lease must survive across tool
 * calls and across agents.
 */
const cuaArbiter = new CuaArbiter()

/** No hard dependency: a missing service degrades one surface, not the plugin. */
export const inject = []

/** Owner-only Fetch route on Connection's shared `/api` channel. */
export const ROUTE_PATH = '/api/plugin-drawers'

/** Bound the JSON envelope before parsing. */
const BODY_LIMIT = 256 * 1024

/** Re-scan installed packages at most this often; any mutation invalidates it. */
const SCAN_TTL_MS = 10_000

/** Only read the head of a Host module: markers live in the top-level code. */
const SOURCE_LIMIT = 512 * 1024

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * Where drawer overrides and session assignments live.
 *
 * Beside the module by default; `DSH_PLUGIN_DRAWERS_STATE` redirects it, which
 * the Host smoke test uses so a fixture run can never touch real user state.
 */
function stateFile() {
  return process.env.DSH_PLUGIN_DRAWERS_STATE || join(MODULE_DIR, '.state.json')
}

/**
 * Where `screen_batch` snapshots are written when `saveSnapshots` is on.
 *
 * Beside the state file (the plugin's own state directory) so it is the same
 * directory the tab's choices live in unless the deployment redirects state;
 * `DSH_PLUGIN_DRAWERS_SNAPSHOTS` exists for tests and unusual read-only
 * installations.
 */
function snapshotDirectory() {
  if (typeof process.env.DSH_PLUGIN_DRAWERS_SNAPSHOTS === 'string' && process.env.DSH_PLUGIN_DRAWERS_SNAPSHOTS !== '') {
    return process.env.DSH_PLUGIN_DRAWERS_SNAPSHOTS
  }
  return join(dirname(stateFile()), 'snapshots')
}

/** A session id safe to use as one directory name inside the snapshot root. */
function snapshotSessionSegment(sessionId) {
  const text = typeof sessionId === 'string' ? sessionId : ''
  const safe = text.replace(/[^\w.-]+/g, '-').slice(0, 40)
  return safe === '' ? 'session' : safe
}

// ------------------------------------------------------------------ utilities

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

/** A structured route failure. */
class DrawersError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'DrawersError'
    this.status = status
    this.code = code
  }
}

/** First non-empty string among the arguments. */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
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

// --------------------------------------------------------------- state storage

/** In-memory mirror of `.state.json`; the file is the source of truth. */
let stateCache = null

/** Serialize writes so two quick clicks cannot lose one of them. */
let writeChain = Promise.resolve()

/** Keys that must never be written into a plain-object map. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** An empty map whose keys cannot reach Object.prototype. */
function emptyMap() {
  return Object.create(null)
}

/** A session id that may be used as a map key. */
function isSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300
    && !UNSAFE_KEYS.has(value) && /^[\w.:-]+$/.test(value)
}

/** A package name that may be used as a map key. */
function isStatePackageName(value) {
  return typeof value === 'string' && !UNSAFE_KEYS.has(value) && /^[@\w./-]+$/.test(value)
}

/**
 * Normalize an arbitrary parsed state document.
 *
 * `sessionSwitches[sessionId][packageName] = false` is the only value stored:
 * a targeted plugin is available in a session unless that session turned it
 * off, so "on" is the absence of an entry. Keeping the file sparse means a
 * plugin installed later starts enabled everywhere without a migration.
 */
function normalizeState(input) {
  const state = { version: 3, overrides: emptyMap(), sessionSwitches: emptyMap(), promptGuard: emptyPromptGuard() }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return state
  state.promptGuard = normalizePromptGuard(input.promptGuard)
  if (input.overrides !== null && typeof input.overrides === 'object' && !Array.isArray(input.overrides)) {
    for (const [packageName, value] of Object.entries(input.overrides)) {
      const kind = kindOf(typeof value === 'string' ? value : value?.kind)
      if (kind === undefined || !isStatePackageName(packageName)) continue
      state.overrides[packageName] = { kind, note: optionalString(value?.note) }
    }
  }
  if (input.sessionSwitches !== null && typeof input.sessionSwitches === 'object' && !Array.isArray(input.sessionSwitches)) {
    for (const [sessionId, value] of Object.entries(input.sessionSwitches)) {
      if (!isSessionId(sessionId) || value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const switched = emptyMap()
      for (const [packageName, enabled] of Object.entries(value)) {
        if (!isStatePackageName(packageName)) continue
        if (enabled === false) switched[packageName] = false
      }
      if (Object.keys(switched).length > 0) state.sessionSwitches[sessionId] = switched
    }
  }
  return state
}

/** Whether one targeted plugin is switched on for one session (default: on). */
function sessionPluginEnabled(state, sessionId, packageName) {
  const switched = state.sessionSwitches[sessionId]
  return !(switched !== undefined && switched[packageName] === false)
}

/** The disabled package names stored for one session. */
function disabledForSession(state, sessionId) {
  const switched = state.sessionSwitches[sessionId]
  return switched === undefined ? [] : Object.keys(switched).filter((name) => switched[name] === false)
}

/** Read `.state.json` once; a missing or corrupt file is an empty state. */
async function loadState() {
  if (stateCache !== null) return stateCache
  try {
    const raw = await readFile(stateFile(), 'utf8')
    stateCache = normalizeState(JSON.parse(raw))
  } catch {
    stateCache = normalizeState(undefined)
  }
  return stateCache
}

/**
 * Persist the next state atomically.
 *
 * The in-memory mirror is replaced only after the write succeeds, so a
 * read-only installation cannot report a change it did not keep. Errors become
 * a `DrawersError` with the exact path, which the route and the tool surface
 * turn into a readable message.
 */
function saveState(next) {
  const body = JSON.stringify(next, null, 2)
  const target = stateFile()
  const tmp = `${target}.tmp`
  writeChain = writeChain.catch(() => {}).then(async () => {
    try {
      await writeFile(tmp, body, 'utf8')
      await rename(tmp, target)
    } catch (renameError) {
      // A rename the filesystem refuses (a lock, another volume) must not lose
      // the change: fall back to an in-place write, and fail loudly if that
      // fails too.
      try {
        await writeFile(target, body, 'utf8')
      } catch (writeError) {
        throw new DrawersError(500, 'drawers/state-write', `无法写入状态文件 ${target}：${messageOf(writeError)}（rename 也失败：${messageOf(renameError)}）`)
      }
    }
    stateCache = next
  })
  return writeChain
}

// ------------------------------------------------------------------- evidence

/** Absolute profile directory, from whichever service answers first. */
function profileDirectory(ctx) {
  const profile = safeGet(ctx, 'profileContext')
  if (typeof profile?.dir === 'string' && profile.dir !== '') return profile.dir
  if (typeof profile?.patchPath === 'string' && profile.patchPath !== '') return dirname(profile.patchPath)
  const editor = safeGet(ctx, 'configEditor')
  if (typeof editor?.documentPath === 'string' && editor.documentPath !== '') return dirname(editor.documentPath)
  return undefined
}

/**
 * Directory of one installed package.
 *
 * The profile's own `node_modules` is authoritative (it is what the Loader
 * resolved, including `link:` dependencies), so that is tried first. Without a
 * profile directory, the client artifact path is walked upward to the first
 * directory that owns a `package.json` — the bundle may sit at `client.js` or at
 * `dist/client.js`, so a fixed `dirname(dirname(...))` would be wrong.
 */
async function packageDirectory(ctx, packageName) {
  const profile = profileDirectory(ctx)
  if (profile !== undefined) return join(profile, 'node_modules', ...packageName.split('/'))
  const modules = safeGet(ctx, 'clientModules')
  try {
    const clientPath = modules?.clientPath?.(packageName)
    if (typeof clientPath === 'string') {
      let directory = dirname(clientPath)
      for (let depth = 0; depth < 4; depth += 1) {
        try {
          await access(join(directory, 'package.json'))
          return directory
        } catch {
          const parent = dirname(directory)
          if (parent === directory) break
          directory = parent
        }
      }
    }
  } catch {
    // No fallback: the manifest read below simply reports "unknown".
  }
  return undefined
}

/** A package name safe to join under `node_modules`. */
function isSafePackageName(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 214
    && !value.includes('..')
    && !value.includes('\\')
    && !value.startsWith('.')
    && /^(@[\w.-]+\/)?[\w.-]+$/.test(value)
}

/**
 * The profile's dependency list and selected bundles.
 *
 * `listPlugins()` names every Loader row, including the ~200 internal
 * `@deepseek-ai/*` rows of the installation. The product question is about
 * *installed plugins* — the packages this profile depends on and the entries
 * that resolve inside its own `node_modules` — so the profile manifest is what
 * scopes the drawers. Two official runtime bundles (`dsh-base`, `dsh-web-app`)
 * are selected but installation-provided, not user plugins, and they contribute
 * no profile-local package; the directory check below excludes their rows
 * naturally.
 */
async function readProfileManifest(ctx) {
  const profile = profileDirectory(ctx)
  if (profile === undefined) return undefined
  try {
    const parsed = JSON.parse((await readFile(join(profile, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const dependencies = parsed.dependencies !== null && typeof parsed.dependencies === 'object'
      ? Object.keys(parsed.dependencies).filter(isSafePackageName)
      : []
    const selected = parsed.dsh?.profile?.bundles
    return {
      dependencies,
      bundles: Array.isArray(selected) ? selected.filter((item) => typeof item === 'string' && isSafePackageName(item)) : [],
    }
  } catch {
    return undefined
  }
}

/** Whether one package resolves inside the profile's own `node_modules`. */
async function isProfilePackage(ctx, packageName) {
  const profile = profileDirectory(ctx)
  if (profile === undefined || !isSafePackageName(packageName)) return false
  try {
    await access(join(profile, 'node_modules', ...packageName.split('/')))
    return true
  } catch {
    return false
  }
}

/** Read and parse one package's manifest. */
async function readManifest(directory) {
  const raw = await readFile(join(directory, 'package.json'), 'utf8')
  // Some hand-written manifests carry a UTF-8 BOM, which JSON.parse rejects.
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('package.json is not an object')
  }
  return parsed
}

/**
 * Read at most the first `SOURCE_LIMIT` bytes of one file.
 *
 * A Host bundle can be hundreds of megabytes; capability markers live in the
 * top-level registration block, so reading the whole file just to slice it is
 * wasted memory and time.
 */
async function readBounded(path) {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(SOURCE_LIMIT)
    const { bytesRead } = await handle.read(buffer, 0, SOURCE_LIMIT, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/** Relative module specifiers in one source file, for one-level re-export following. */
const RELATIVE_SPECIFIER = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g

/** Bound on files merged for one package: the main entry plus bundle rows. */
const MAX_SOURCE_FILES = 12

/**
 * Collect one module's text plus up to three of its relative imports.
 *
 * Every file is pushed as its OWN entry into `out`: the classifier scans each
 * module independently, because concatenating modules lets one file's lexer
 * state swallow the next one's registrations. Paths escaping the package
 * directory are ignored, and a shared `seen` set keeps a main entry and a
 * bundle row from reading the same file twice.
 *
 * @param directory - package directory.
 * @param relative - package-relative module path.
 * @param seen - normalized paths already visited, shared across the package.
 * @param out - accumulator receiving `{ file, text }` per readable file.
 */
async function collectModuleSources(directory, relative, seen, out) {
  if (typeof relative !== 'string' || relative === '') return
  if (isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) return
  const key = relative.replace(/[\\/]+/g, '/')
  if (seen.has(key)) return
  seen.add(key)
  let text
  try {
    text = await readBounded(join(directory, relative))
  } catch {
    return
  }
  out.push({ file: key, text })
  let followed = 0
  for (const match of text.matchAll(RELATIVE_SPECIFIER)) {
    if (followed >= 3 || seen.size >= MAX_SOURCE_FILES) break
    const specifier = match[1]
    if (specifier.split(/[\\/]/).includes('..')) continue
    const candidates = extname(specifier) === ''
      ? [`${specifier}.js`, `${specifier}.mjs`, `${specifier}/index.js`]
      : [specifier]
    for (const candidate of candidates) {
      const before = out.length
      await collectModuleSources(directory, candidate, seen, out)
      if (out.length > before) {
        followed += 1
        break
      }
    }
  }
}

/**
 * Read every Host module one package contributes: the `exports['.']`/`main`
 * entry, plus the module behind each enabled row of its own bundle patch.
 *
 * A bundle manifest's main entry is often a thin composition root: the design
 * workbench's `lib/index.js` declares tool DEFINITIONS while its patch inserts a
 * separate `pkg/tool` row whose `lib/tool.js` performs the `ctx.tools.register`
 * calls. Reading only the manifest entry therefore sees definitions but no
 * registration (or nothing at all), which is exactly how a plugin with thirteen
 * tools was filed as "工具名未映射". Every enabled patch row is resolved through
 * `exports` (with a conventional-file fallback) and returned as its own source,
 * so markers and tool-name literals meet in one classifier call without ever
 * being lexed as a single concatenated file. Disabled rows are reported as
 * evidence but not scanned: they contribute no capability while off.
 *
 * @param directory - package directory.
 * @param manifestFacts - output of `parseManifestFacts`.
 * @param packageName - package whose patch rows to follow.
 * @returns `{ sources, modules, patchEntries }`; empty when nothing was readable.
 */
async function readHostSources(directory, manifestFacts, packageName) {
  if (directory === undefined) return { sources: [], modules: [], patchEntries: [] }
  const seen = new Set()
  const collected = []
  const modules = []
  if (typeof manifestFacts.hostEntry === 'string') {
    const before = collected.length
    await collectModuleSources(directory, manifestFacts.hostEntry, seen, collected)
    if (collected.length > before) {
      modules.push({ name: '.', file: collected[before].file })
    }
  }
  const patchEntries = []
  if (typeof manifestFacts.bundlePatch === 'string') {
    const patchRelative = manifestFacts.bundlePatch
    if (!isAbsolute(patchRelative) && !patchRelative.split(/[\\/]/).includes('..')) {
      let patchText
      try {
        patchText = await readBounded(join(directory, patchRelative))
      } catch {
        patchText = undefined
      }
      if (patchText !== undefined) {
        for (const entry of parseBundlePatchEntries(patchText, packageName)) {
          patchEntries.push(entry)
          if (entry.disabled || entry.subpath === '.') continue
          const candidates = []
          const resolved = resolveSubpathExport(manifestFacts.exports, entry.subpath)
          if (typeof resolved === 'string') candidates.push(resolved)
          const rest = entry.subpath.slice(2)
          candidates.push(`./lib/${rest}.js`, `./${rest}.js`, `./lib/${rest}/index.js`)
          for (const candidate of candidates) {
            const before = collected.length
            await collectModuleSources(directory, candidate, seen, collected)
            if (collected.length > before) {
              modules.push({ name: entry.name, file: collected[before].file })
              break
            }
          }
        }
      }
    }
  }
  return {
    sources: collected.map((item) => item.text),
    modules,
    patchEntries,
  }
}

/** Package names present in the composed Web boot graph. */
function clientGraphPackages(ctx) {
  const modules = safeGet(ctx, 'clientModules')
  try {
    const graph = modules?.graph?.()
    const entries = Array.isArray(graph?.entries) ? graph.entries : []
    return new Set(entries.map((entry) => entry?.id).filter((id) => typeof id === 'string'))
  } catch {
    return new Set()
  }
}

/** `packageName -> { host, client }` from generated Typert reflection. */
function typertFaces(ctx) {
  const typert = safeGet(ctx, 'typert')
  const faces = new Map()
  try {
    const rows = typert?.listPackages?.()
    for (const row of Array.isArray(rows) ? rows : []) {
      if (typeof row?.package !== 'string') continue
      const known = faces.get(row.package) ?? { host: false, client: false }
      if (row.face === 'host') known.host = true
      if (row.face === 'client') known.client = true
      faces.set(row.package, known)
    }
  } catch {
    // Reflection is optional evidence.
  }
  return faces
}

/** A package-relative icon the Host already turned into a data URL; anything else is ignored. */
function iconDataUrl(value) {
  if (typeof value !== 'string') return undefined
  if (value.length > 384 * 1024) return undefined
  if (!/^data:image\/(?:svg\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) return undefined
  return value
}

/** One normalized Loader row from `pluginManager.listPlugins()`. */
function normalizePluginInfo(row) {
  if (row === null || typeof row !== 'object') return undefined
  const moduleName = optionalString(row.moduleName)
  const entryId = optionalString(row.entryId)
  if (moduleName === undefined) return undefined
  return {
    entryId,
    moduleName,
    title: localized(row.meta?.title),
    description: localized(row.meta?.description),
    icon: iconDataUrl(row.meta?.icon),
    enabled: row.enabled !== false,
    fiberPhase: optionalString(row.fiberPhase),
    readOnly: optionalString(row.readOnlyReason),
    diagnostic: optionalString(row.diagnostic),
  }
}

/**
 * Inventory rows.
 *
 * `pluginManager.listPlugins()` is authoritative. When that service is absent,
 * `configEditor.entries()` still names every profile-owned row, so the drawers
 * degrade to a read-only list instead of disappearing.
 */
async function listEntries(ctx, errors) {
  const manager = safeGet(ctx, 'pluginManager')
  if (manager !== undefined && typeof manager.listPlugins === 'function') {
    try {
      const rows = await manager.listPlugins()
      if (Array.isArray(rows)) {
        return rows.map(normalizePluginInfo).filter((row) => row !== undefined)
      }
      errors.push('pluginManager.listPlugins() 返回了非数组')
    } catch (error) {
      errors.push(`pluginManager.listPlugins() 失败：${messageOf(error)}`)
    }
  }
  const editor = safeGet(ctx, 'configEditor')
  if (editor !== undefined && typeof editor.entries === 'function') {
    try {
      const rows = editor.entries()
      return (Array.isArray(rows) ? rows : []).flatMap((entry) => {
        const options = entry?.options
        const moduleName = optionalString(options?.name)
        if (moduleName === undefined) return []
        return [{
          entryId: optionalString(options?.id),
          moduleName,
          title: undefined,
          description: undefined,
          enabled: options?.disabled !== true,
          fiberPhase: undefined,
          readOnly: undefined,
          diagnostic: undefined,
        }]
      })
    } catch (error) {
      errors.push(`configEditor.entries() 失败：${messageOf(error)}`)
    }
  }
  errors.push('既没有 pluginManager 也没有 configEditor：无法枚举插件')
  return []
}

/** Group inventory rows by package name. */
function groupByPackage(entries) {
  const grouped = new Map()
  for (const entry of entries) {
    const list = grouped.get(entry.moduleName) ?? []
    list.push(entry)
    grouped.set(entry.moduleName, list)
  }
  return grouped
}

/** Build one inventory row: evidence, automatic verdict, and its provenance. */
async function buildRow(ctx, packageName, entries, context, errors) {
  const directory = await packageDirectory(ctx, packageName)
  let manifest
  let manifestFacts = parseManifestFacts(undefined)
  if (directory !== undefined) {
    try {
      manifest = await readManifest(directory)
      manifestFacts = parseManifestFacts(manifest)
    } catch {
      // Installation-provided bundles have no profile manifest; that is normal.
    }
  }
  const host = await readHostSources(directory, manifestFacts, packageName)
  // Each module is scanned independently: concatenating them would let one
  // file's lexer state hide the next file's registrations.
  const sources = host.sources
  const hostSourceAvailable = sources.length > 0
  const markers = scanSourceMarkers(sources)
  // Candidate tool names from the registration call sites. They are checked
  // against the live registry before any switch claims it can hide them.
  const toolCandidates = scanToolNames(sources)
  // Names built through a template literal cannot be read exactly; the literal
  // prefix can, and the registry turns it back into the real names.
  const toolPrefixes = scanToolPrefixes(sources)
  // The per-session switch needs tool names; the prompt-source guard needs the
  // section/context literals the same modules declare and a static hint about
  // whether any text is non-empty. Both scans read the same independently-
  // scanned module list, so bundle sub-rows are covered too.
  const promptNames = markers.prompt > 0 ? scanPromptNames(sources) : { sections: [], contexts: [] }
  const promptText = markers.prompt > 0
    ? scanPromptTextEvidence(sources)
    : { sites: 0, empty: 0, nonEmpty: 0, dynamic: 0 }
  const faces = context.typert.get(packageName) ?? { host: false, client: false }
  const graphMember = context.graph.has(packageName)
  const first = entries[0]
  const title = firstString(first?.title, manifestFacts.title, packageName)
  const description = firstString(first?.description, manifestFacts.description)
  const facts = {
    name: packageName,
    title,
    description,
    keywords: manifestFacts.keywords,
    hasClient: manifestFacts.hasClient || faces.client || graphMember,
    inClientGraph: graphMember,
    hasBundle: manifestFacts.hasBundle,
    hostSourceAvailable,
    agentTools: markers.tools,
    agentSkills: markers.skills,
    prompt: markers.prompt,
    commands: markers.commands,
    services: markers.services,
    providers: markers.providers,
  }
  // A profile dependency that is a plain library — no bundle, no client half and
  // no Loader row — is not a plugin; listing it would dilute the drawers.
  if (entries.length === 0 && !facts.hasClient && !facts.hasBundle) return undefined
  const auto = classify(facts)
  const reasons = [...auto.reasons]
  const loaded = entries.length > 0
  if (!loaded) {
    reasons.push('已安装但当前没有 Loader 行：可能在插件页被停用，或尚未 compose')
  }
  if (manifest === undefined) {
    reasons.push('读不到 package.json，本次只使用 Host 清单与源码证据')
  }
  if (!hostSourceAvailable) {
    // Without the Host module we cannot see tool/skill registrations, so a
    // confident `once` or `global` would be misleading: say so and lower it.
    reasons.push('读不到 Host 源码（入口缺失或不可读），工具/skill 证据可能缺失，置信度已下调')
  }
  const confidence = hostSourceAvailable ? auto.confidence : Math.min(auto.confidence, 0.5)
  const manager = safeGet(ctx, 'pluginManager')
  const canToggle = loaded
    && typeof manager?.setPluginEnabled === 'function'
    && entries.every((entry) => typeof entry.entryId === 'string')
  const row = {
    name: packageName,
    title,
    description,
    // The same manifest artwork the official Plugins page draws, already
    // resolved to a data URL by the inventory; absent artwork keeps the
    // panel's default drawing.
    ...iconDataUrl(first?.icon) === undefined ? {} : { icon: iconDataUrl(first?.icon) },
    loaded,
    enabled: loaded && entries.some((entry) => entry.enabled === true),
    fiberPhase: firstString(...entries.map((entry) => entry.fiberPhase)),
    entries: entries.map((entry) => ({
      entryId: entry.entryId ?? '',
      enabled: entry.enabled === true,
      fiberPhase: entry.fiberPhase,
      readOnly: entry.readOnly,
    })),
    canToggle,
    hasClient: facts.hasClient,
    inClientGraph: facts.inClientGraph,
    hasBundle: facts.hasBundle,
    hostSourceAvailable: facts.hostSourceAvailable,
    typert: faces,
    evidence: {
      tools: markers.tools,
      skills: markers.skills,
      prompt: markers.prompt,
      commands: markers.commands,
      services: markers.services,
      providers: markers.providers,
      toolCandidates,
      toolPrefixes,
      promptSections: promptNames.sections,
      promptContexts: promptNames.contexts,
      promptText,
      // Which modules produced the evidence. A bundle's capability often lives
      // outside exports['.'], so the UI could not otherwise explain why a
      // package is targeted; entries with `disabled: true` were not scanned.
      bundleModules: host.modules,
      bundleRows: host.patchEntries,
      manifest: manifest !== undefined,
      hostSource: hostSourceAvailable,
    },
    auto: {
      kind: auto.kind,
      confidence,
      reasons,
    },
  }
  const diagnostics = entries.map((entry) => entry.diagnostic).filter((value) => typeof value === 'string')
  if (diagnostics.length > 0) row.diagnostics = diagnostics
  if (manifest === undefined) {
    errors.push(`${packageName}: 读不到 package.json（可能由安装目录提供），仅使用 Host 清单证据`)
  }
  return row
}

// ------------------------------------------------------------------ inventory

/** Cached inventory scan. */
const scanCache = { at: 0, value: null, pending: null }

/** Drop cached evidence after any mutation or on explicit refresh. */
function invalidateScan() {
  scanCache.at = 0
  scanCache.value = null
  invalidatePromptTexts()
}

/** Scan every installed package once, with single-flight behavior. */
async function scan(ctx) {
  if (scanCache.value !== null && Date.now() - scanCache.at < SCAN_TTL_MS) return scanCache.value
  if (scanCache.pending !== null) return scanCache.pending
  scanCache.pending = (async () => {
    const errors = []
    const entries = await listEntries(ctx, errors)
    const profile = await readProfileManifest(ctx)
    const graph = clientGraphPackages(ctx)
    const typert = typertFaces(ctx)
    const byPackage = groupByPackage(entries)
    // Scope: profile dependencies plus every Loader row whose package resolves
    // inside the profile. Internal installation rows (the ~200 `@deepseek-ai/*`
    // runtime packages) live in the installation, so they never enter a drawer.
    // Without a profile directory the only honest scope is everything the Host
    // can name, otherwise the drawers would silently be empty.
    const candidates = new Set(profile?.dependencies ?? [])
    if (profile === undefined) {
      for (const packageName of byPackage.keys()) candidates.add(packageName)
      for (const packageName of graph) candidates.add(packageName)
    } else {
      for (const packageName of byPackage.keys()) {
        if (candidates.has(packageName)) continue
        if (await isProfilePackage(ctx, packageName)) candidates.add(packageName)
      }
      for (const bundle of profile.bundles ?? []) {
        if (candidates.has(bundle)) continue
        if (await isProfilePackage(ctx, bundle)) candidates.add(bundle)
      }
    }
    const rows = []
    for (const packageName of candidates) {
      try {
        const row = await buildRow(ctx, packageName, byPackage.get(packageName) ?? [], { graph, typert }, errors)
        if (row !== undefined) rows.push(row)
      } catch (error) {
        errors.push(`${packageName}: 分类失败（${messageOf(error)}）`)
      }
    }
    rows.sort((left, right) => String(left.name).localeCompare(String(right.name)))
    const value = { rows, errors, profileDir: profileDirectory(ctx), dependencies: profile?.dependencies ?? [] }
    scanCache.at = Date.now()
    scanCache.value = value
    return value
  })().finally(() => {
    scanCache.pending = null
  })
  return scanCache.pending
}

/** Apply stored overrides to freshly scanned rows. */
function effectiveRows(rows, state) {
  return rows.map((row) => {
    const automatic = {
      kind: row.auto.kind,
      confidence: row.auto.confidence,
      reasons: row.auto.reasons,
      overridden: false,
    }
    const override = state.overrides[row.name]
    const result = applyOverride(automatic, override?.kind)
    return {
      ...row,
      kind: result.kind,
      confidence: result.confidence,
      reasons: result.reasons,
      overridden: result.overridden,
      autoKind: row.auto.kind,
      autoConfidence: row.auto.confidence,
      overrideNote: override?.note,
    }
  })
}

/** Registered global tool names, or an empty set when the registry is unavailable. */
function registeredToolNames(ctx) {
  const tools = safeGet(ctx, 'tools')
  try {
    const definitions = tools?.definitions?.()
    return new Set(
      (Array.isArray(definitions) ? definitions : [])
        .map((definition) => definition?.name)
        .filter((name) => typeof name === 'string' && name !== ''),
    )
  } catch {
    return new Set()
  }
}

/**
 * Map one row's source-declared tool candidates onto the names that actually
 * exist in the global registry.
 *
 * Only a registered name may be passed to `tools.restrict` (it fails on an
 * unknown name), and only a name found in this package's own registration call
 * is attributed to it. `mapped === false` is a real answer, not an error: the
 * per-session switch then says it cannot hide anything yet.
 */
function mapRowTools(row, registered) {
  const candidates = Array.isArray(row.evidence?.toolCandidates) ? row.evidence.toolCandidates : []
  const prefixes = Array.isArray(row.evidence?.toolPrefixes) ? row.evidence.toolPrefixes : []
  const names = candidates.filter((name) => registered.has(name))
  // A run-time-built name (`prefix + variable`) is recovered by asking the
  // registry for the names that actually carry the literal prefix.
  if (prefixes.length > 0) {
    for (const name of registered) {
      if (names.includes(name)) continue
      if (prefixes.some((prefix) => name.startsWith(prefix))) names.push(name)
    }
    names.sort()
  }
  return { names, mapped: names.length > 0, candidates: candidates.length, prefixes: prefixes.length }
}

/** One row as the Client receives it: evidence stays, `auto` does not. */
function wireRow(row, state, sessionId, registered) {
  const { auto, ...wire } = row
  return {
    ...wire,
    tools: mapRowTools(row, registered),
    sessionEnabled: sessionId === undefined ? null : sessionPluginEnabled(state, sessionId, row.name),
  }
}

/** The session-scoped slice of one payload. */
function sessionWire(state, sessionId, rows, applied) {
  if (sessionId === undefined) {
    return { id: null, switches: {}, disabled: [], live: false, status: 'no-session', hiddenTools: [], verified: false, detail: {}, unmapped: [] }
  }
  const targeted = new Set(rows.filter((row) => row.kind === 'targeted').map((row) => row.name))
  const disabled = disabledForSession(state, sessionId).filter((name) => targeted.has(name))
  return {
    id: sessionId,
    switches: Object.fromEntries(disabled.map((name) => [name, false])),
    disabled,
    live: applied?.live === true,
    status: applied?.status ?? 'stored',
    hiddenTools: applied?.hidden ?? [],
    verified: applied?.verified === true,
    detail: applied?.detail ?? {},
    unmapped: applied?.unmapped ?? [],
    ...(applied?.error === undefined ? {} : { error: applied.error }),
  }
}

/**
 * The agent preset (mode) a session runs under, when this Host can tell.
 *
 * Live agents are asked through the preset service (the header can be stale after
 * a switch); a cold session falls back to the header recorded at creation.
 * @param ctx - Host plugin context.
 * @param sessionId - session to inspect.
 * @returns the preset id, or null when unknown.
 */
function sessionPresetOf(ctx, sessionId) {
  if (sessionId === undefined) return null
  try {
    const agent = safeGet(ctx, 'agents')?.get?.(sessionId)
    const presets = safeGet(ctx, 'agentPresets')
    if (agent !== undefined && typeof presets?.composedPreset === 'function') {
      const live = presets.composedPreset(agent.ctx)
      if (typeof live === 'string' && live !== '') return live
    }
    const header = agent?.session?.header?.agentPreset
    return typeof header === 'string' && header !== '' ? header : null
  } catch {
    return null
  }
}

/** Full payload for one request: every row, its tool mapping, and the session slice. */
async function buildPayload(ctx, sessionId) {
  const state = await loadState()
  const { rows, errors } = await scan(ctx)
  const effective = effectiveRows(rows, state)
  const registered = registeredToolNames(ctx)
  // Applying here is safe and idempotent: it makes a restored or stale
  // restriction match the stored choice whenever the page (re)opens, and the
  // no-op path skips re-registration when the signature is unchanged.
  const applied = sessionId === undefined ? undefined : await applySessionSwitches(ctx, sessionId, effective)
  const session = sessionWire(state, sessionId, effective, applied)
  return {
    ok: true,
    at: new Date().toISOString(),
    profileDir: profileDirectory(ctx),
    // The session's agent mode travels with the session slice so the tab can
    // say which mode this conversation runs under (a preset changes what the
    // agent can do, while these switches only hide globally-registered tools).
    session: { ...session, agentPreset: sessionPresetOf(ctx, sessionId) },
    summary: summarize(effective),
    // Desktop arbitration state, so a UI can show who holds the screen and who
    // is queued without asking the Host again.
    cua: cuaArbiter.status(),
    // Prompt-source default-off policy: the sources, their status, and the
    // counter that matters to the user (how many are currently contributing).
    promptSources: await promptSnapshotPayload(ctx),
    rows: effective.map((row) => wireRow(row, state, sessionId, registered)),
    errors,
  }
}

// ------------------------------------------------ prompt-source default guard

/**
 * Prompt-contributing plugins are OFF by default, as a persistent rule.
 *
 * DSH has no per-entry ownership for system-prompt contributions, so content
 * filtering is not a safe option: it would break on framework upgrades. This
 * plugin therefore operates on the plugin SWITCH that the Host already owns:
 *
 *   - the first run records every prompt contributor that is already installed
 *     as grandfathered and changes nothing, so an upgrade does not suddenly
 *     switch off a knowledge base or a design studio;
 *   - prompt contributors detected afterwards are switched off through
 *     `pluginManager.setBundleEnabled(name, false)` (bundles) or
 *     `pluginManager.setPluginEnabled(entryId, false)` (plain rows), and the
 *     outcome — including `readOnlyReason`, `restart-required`, `overridden`
 *     and failures — is persisted and shown;
 *   - enabling a plugin from this plugin's page records `approved`; enabling it
 *     on the official Plugins page is discovered by the poll and also counts as
 *     approval, so the two surfaces never fight over one switch;
 *   - one explicit route action (with `confirm: true`) closes the grandfathered
 *     sources too — the user's strict mode, never silent.
 *
 * Nothing here touches the profile's package.json: enablement goes through
 * pluginManager and the guard state lives in this plugin's `.state.json`.
 */
const PROMPT_TICK_MS = 30_000
const PROMPT_MIN_REFRESH_MS = 5_000

/** The last computed prompt snapshot, shared by the route, the tool and the poller. */
const promptRuntime = {
  at: 0,
  sources: [],
  rawSources: [],
  possible: [],
  policy: null,
  guard: null,
  pending: null,
  firstRun: false,
  lastError: null,
}

/** A readable name for pluginManager's read-only reason. */
function promptReadOnlyText(reason) {
  if (reason === 'management-required') return '该插件携带插件管理自身，不能通过补丁行开关'
  if (reason === 'unaddressable') return '该插件当前无法通过 profile 补丁定位（unaddressable）'
  return `该插件只读（${String(reason)}）`
}

/** Human text for one prompt-source change result. */
function promptApplicationText(application, enabled, detail) {
  const verb = enabled ? '开启' : '关闭'
  if (application === 'applied') {
    return enabled
      ? `已${verb}：下一次模型请求起重新贡献提示词/工具`
      : `已${verb}：下一次模型请求起不再贡献提示词，也不提供工具/UI；会话历史不受影响`
  }
  if (application === 'restart-required') return `已保存，需要重启 DSH 后生效（重启前运行时仍是旧状态）`
  if (application === 'overridden') return `被更高优先级的补丁覆盖，运行期未改变`
  if (application === 'cancelled') return `已取消${verb}`
  if (application === 'failed') return `${verb}失败${detail === undefined ? '' : `：${detail}`}`
  return `已${verb}（结果：${application}）`
}

/** Normalize one pluginManager ChangeResult into a prompt-source outcome. */
function promptChangeOutcome(result, enabled, bundle) {
  const raw = optionalString(result?.application) ?? 'unknown'
  const application = ['applied', 'restart-required', 'overridden', 'failed', 'cancelled'].includes(raw) ? raw : 'failed'
  const detail = optionalString(result?.error?.diagnostic) ?? optionalString(result?.error?.code)
  return {
    ok: application === 'applied' || application === 'restart-required',
    status: application,
    application,
    pendingRestart: application === 'restart-required',
    bundle: bundle === true,
    message: promptApplicationText(application, enabled, detail),
  }
}

/** The pluginManager bundle inventory as `name -> BundleInfo`, when available. */
async function bundleInfoMap(ctx) {
  const map = new Map()
  const manager = safeGet(ctx, 'pluginManager')
  if (typeof manager?.listBundles !== 'function') return map
  try {
    const rows = await manager.listBundles()
    for (const row of Array.isArray(rows) ? rows : []) {
      if (typeof row?.name === 'string' && row.name !== '') map.set(row.name, row)
    }
  } catch {
    // Bundle metadata is an enhancement; the row-level inventory still works.
  }
  return map
}

/** Whether one row contributes to the system prompt at all. */
function isPromptContributor(row) {
  return row !== null && typeof row === 'object' && (row.evidence?.prompt ?? 0) > 0
}

/**
 * Live `systemPrompt.assemble()` evidence: `name -> text` for every registered
 * section and context. Empty strings are kept: the caller must see that a
 * registration exists but contributes nothing (dsh-context's default
 * promptPrefix/promptSuffix), which is the difference between a real source and
 * a name-only registration.
 */
const promptTextCache = { at: 0, value: null, pending: null, lastError: null }
const PROMPT_TEXT_TTL_MS = 60_000

/** Drop the live prompt text probe so the next tick samples the new assembly. */
function invalidatePromptTexts() {
  promptTextCache.at = 0
  promptTextCache.value = null
}

/** Merge one probe's entries into a name->text map, preferring non-empty text. */
function mergePromptTexts(map, entries) {
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry?.name !== 'string' || entry.name === '') continue
    const text = typeof entry.text === 'string' ? entry.text : ''
    const previous = map.get(entry.name)
    if (previous === undefined || (previous.trim().length === 0 && text.trim().length > 0)) {
      map.set(entry.name, text)
    }
  }
}

/**
 * Sample the live prompt assembly for non-empty section/context text.
 *
 * The registry keeps entries whose text provider returns `''`; assembly alone
 * cannot tell "configured but empty" from "real contribution", so the text
 * must be read. Text providers may depend on the running agent (knowledge
 * canvas), so up to three live agents are sampled and the union of non-empty
 * text is used. With no live agent, a synthetic empty context is sampled but
 * the result is marked `hasAgentProbe: false`, which makes every all-empty
 * verdict "possible" instead of "not a source".
 */
async function promptRuntimeTexts(ctx, options = {}) {
  const now = Date.now()
  const ttl = promptTextCache.value?.hasAgentProbe === true ? PROMPT_TEXT_TTL_MS : 10_000
  if (options.force !== true && promptTextCache.value !== null && now - promptTextCache.at < ttl) {
    return promptTextCache.value
  }
  if (promptTextCache.pending !== null) return promptTextCache.pending
  let task
  task = (async () => {
    const service = safeGet(ctx, 'systemPrompt')
    if (typeof service?.assemble !== 'function') {
      return {
        available: false,
        hasAgentProbe: false,
        sections: new Map(),
        contexts: new Map(),
        probes: 0,
        error: '当前 Host 没有 systemPrompt.assemble，无法核对运行时文本',
      }
    }
    let agents = []
    try {
      const listed = safeGet(ctx, 'agents')?.list?.()
      if (Array.isArray(listed)) agents = listed
    } catch {
      // Fall through to the live-agent mirror below.
    }
    if (agents.length === 0) agents = [...liveAgents.values()]
    // Prefer sessions in this plugin's own workspace: prompt text is often
    // workspace-dependent (knowledge canvas reads bases from the session cwd).
    const workspace = dirname(MODULE_DIR)
    const inWorkspace = (agent) => {
      const cwd = agent?.session?.header?.cwd
      if (typeof cwd !== 'string' || cwd === '') return false
      return cwd === workspace || cwd.startsWith(`${workspace}\\`) || cwd.startsWith(`${workspace}/`)
    }
    const ordered = [...agents.filter(inWorkspace), ...agents.filter((agent) => !inWorkspace(agent))]
    const sampledAgents = ordered.slice(0, 4)
    // Match the real pre-step assembly context: agent AND scope are set together
    // (`assembleContextFor` in the agent loop), so scoped contributions are not
    // silently omitted from the text check.
    const probes = sampledAgents.map((agent) => ({ agent, scope: agent }))
    if (probes.length === 0) probes.push({})
    const sections = new Map()
    const contexts = new Map()
    let assembled = false
    let firstError
    for (const probe of probes) {
      try {
        const assembly = await service.assemble(probe)
        assembled = true
        mergePromptTexts(sections, assembly?.sections)
        mergePromptTexts(contexts, assembly?.contexts)
      } catch (error) {
        firstError ??= messageOf(error)
      }
    }
    return {
      available: assembled,
      hasAgentProbe: sampledAgents.length > 0,
      sections,
      contexts,
      probes: probes.length,
      sampledAgents: sampledAgents.map((agent) => agent?.id).filter((id) => typeof id === 'string'),
      ...(assembled === false && firstError !== undefined ? { error: firstError } : {}),
    }
  })().then((value) => {
    promptTextCache.at = Date.now()
    promptTextCache.value = value
    promptTextCache.lastError = value.error ?? null
    return value
  }).catch((error) => {
    promptTextCache.lastError = messageOf(error)
    throw error
  }).finally(() => {
    if (promptTextCache.pending === task) promptTextCache.pending = null
  })
  promptTextCache.pending = task
  return task
}

/**
 * Decide whether one prompt-capable plugin is a REAL source.
 *
 * Rules:
 *  - runtime assembly proves a name's text non-empty → source;
 *  - all extracted names are present in the assembly with empty text → not a
 *    source at all (dsh-context with its empty promptPrefix/promptSuffix);
 *  - dynamic/unresolved text with no statically non-empty literal → possible
 *    hint only, never auto-disabled;
 *  - no assembly service → only statically non-empty text counts.
 */
function promptEffectiveness(row, runtime) {
  const sections = Array.isArray(row.evidence?.promptSections) ? row.evidence.promptSections : []
  const contexts = Array.isArray(row.evidence?.promptContexts) ? row.evidence.promptContexts : []
  const staticText = row.evidence?.promptText ?? { sites: 0, empty: 0, nonEmpty: 0, dynamic: 0 }
  const names = [
    ...sections.map((name) => ({ kind: 'section', name })),
    ...contexts.map((name) => ({ kind: 'context', name })),
  ]
  const hasRuntime = runtime?.available === true
  const hasAgentProbe = runtime?.hasAgentProbe === true
  let known = 0
  let empty = 0
  const nonEmpty = []
  if (hasRuntime) {
    for (const entry of names) {
      const map = entry.kind === 'section' ? runtime.sections : runtime.contexts
      const text = map.get(entry.name)
      if (text === undefined) continue
      known += 1
      if (text.trim().length > 0) nonEmpty.push(entry.name)
      else empty += 1
    }
  }
  const staticNonEmpty = staticText.nonEmpty > 0
  const staticAllEmpty = staticText.sites > 0 && staticText.nonEmpty === 0 && staticText.dynamic === 0
  let effective = false
  let mode
  if (names.length > 0 && hasRuntime && known === names.length) {
    if (nonEmpty.length > 0) {
      effective = true
      mode = 'runtime-text'
    } else if (!hasAgentProbe) {
      mode = 'possible-no-agent'
    } else {
      mode = 'empty-runtime'
    }
  } else if (names.length > 0 && hasRuntime) {
    if (nonEmpty.length > 0) {
      effective = true
      mode = 'runtime-text'
    } else if (staticNonEmpty) {
      effective = true
      mode = 'static-text'
    } else if (!hasAgentProbe) {
      mode = 'possible-no-agent'
    } else {
      mode = 'possible-unknown-names'
    }
  } else if (hasRuntime) {
    if (staticNonEmpty) {
      effective = true
      mode = 'static-text'
    } else if (staticAllEmpty) {
      mode = 'empty-static'
    } else {
      mode = 'possible-dynamic-text'
    }
  } else if (staticNonEmpty) {
    effective = true
    mode = 'static-text'
  } else if (staticAllEmpty) {
    mode = 'empty-static'
  } else {
    mode = 'possible-no-runtime'
  }
  return {
    effective,
    mode,
    effectiveNames: nonEmpty,
    runtimeKnown: known,
    runtimeEmpty: empty,
    staticText,
    verification: hasRuntime ? (hasAgentProbe ? 'runtime' : 'runtime-no-agent') : 'static-only',
  }
}

/** A user-facing reason for a possible (not proven) prompt source. */
function promptPossibleReason(mode) {
  if (mode === 'possible-no-runtime') return '读不到运行时提示词装配，且源码没有证明非空文本；只作可能来源提示，不自动关'
  if (mode === 'possible-no-agent') return '当前没有活跃会话可采样，无法核对文本是否非空；只作可能来源提示，不自动关'
  if (mode === 'possible-unknown-names') return '运行时装配里找不到提取到的 section/context 名称，无法证明非空；只作可能来源提示，不自动关'
  if (mode === 'possible-dynamic-text') return '提示词文本由代码动态生成，运行时未证实非空；只作可能来源提示，不自动关'
  return '未证实有非空提示词贡献；只作可能来源提示，不自动关'
}

/**
 * Describe one prompt-capable plugin.
 *
 * `selfProtected` marks this plugin's own package and the bundle that contains
 * it: auto-disabling those would tear down the very page doing the closing.
 * Returns `null` when the plugin has prompt registrations but every registration
 * is provably empty (it is not a source at all).
 */
async function promptSourceOf(ctx, row, bundleMap, guard, runtime) {
  const manager = safeGet(ctx, 'pluginManager')
  const entries = row.entries.filter((entry) => typeof entry.entryId === 'string' && entry.entryId !== '')
  const bundleInfo = bundleMap.get(row.name)
  const module = await packageDirectory(ctx, row.name)
  // Two independent proofs, because the profile's `node_modules` entry is a
  // junction on Windows: the row may resolve to the profile path while
  // `MODULE_DIR` is the real directory the module was imported from. The
  // package name is the stable identity; the path test stays as a fallback.
  const selfProtected = row.name === name
    || (module !== undefined
      && (MODULE_DIR === module || MODULE_DIR.startsWith(`${module}\\`) || MODULE_DIR.startsWith(`${module}/`)))
  const hasBundleRows = bundleInfo !== undefined && Array.isArray(bundleInfo.rows) && bundleInfo.rows.length > 0
  const bundle = row.hasBundle === true || hasBundleRows
  const readOnlyReason = optionalString(bundleInfo?.readOnlyReason)
    ?? optionalString(entries.find((entry) => typeof entry.readOnly === 'string')?.readOnly)
  const canControl = selfProtected !== true
    && readOnlyReason === undefined
    && (bundle
      ? typeof manager?.setBundleEnabled === 'function'
      : entries.length > 0 && typeof manager?.setPluginEnabled === 'function')
  const verdict = promptEffectiveness(row, runtime)
  if (!verdict.effective && (verdict.mode === 'empty-runtime' || verdict.mode === 'empty-static')) return null
  const source = {
    name: row.name,
    title: row.title ?? row.name,
    official: row.name.startsWith('@deepseek-ai/'),
    prompt: {
      count: row.evidence?.prompt ?? 0,
      sections: Array.isArray(row.evidence?.promptSections) ? row.evidence.promptSections : [],
      contexts: Array.isArray(row.evidence?.promptContexts) ? row.evidence.promptContexts : [],
      modules: Array.isArray(row.evidence?.bundleModules) ? row.evidence.bundleModules.length : 0,
      staticText: verdict.staticText,
      effectiveNames: verdict.effectiveNames,
      verification: verdict.verification,
    },
    enabled: row.enabled === true,
    bundle,
    entryIds: entries.map((entry) => entry.entryId),
    readOnlyReason,
    canControl,
    selfProtected: selfProtected === true,
    effective: verdict.effective,
  }
  if (!verdict.effective) source.possibleReason = promptPossibleReason(verdict.mode)
  return source
}

/** Current inventory plus the stored guard, without changing anything. */
async function computePromptSources(ctx) {
  const state = await loadState()
  const guard = normalizePromptGuard(state.promptGuard)
  const { rows } = await scan(ctx)
  const effective = effectiveRows(rows, state)
  const bundleMap = await bundleInfoMap(ctx)
  const runtime = await promptRuntimeTexts(ctx)
  const sources = []
  const possible = []
  const selfSkipped = []
  for (const row of effective) {
    if (!isPromptContributor(row)) continue
    const source = await promptSourceOf(ctx, row, bundleMap, guard, runtime)
    if (source === null) continue
    if (source.selfProtected === true) {
      // This plugin (or a bundle that contains it) is never listed as a source:
      // closing it would tear down this very page. It is counted, not offered.
      selfSkipped.push(source.name)
      continue
    }
    if (source.effective === true) sources.push(source)
    else possible.push(source)
  }
  sources.sort((left, right) => String(left.name).localeCompare(String(right.name)))
  possible.sort((left, right) => String(left.name).localeCompare(String(right.name)))
  return { state, guard, sources, possible, selfSkipped, runtime, manager: safeGet(ctx, 'pluginManager') }
}

/** One source as the Client receives it. */
function promptWireSource(source, guard) {
  const record = guard.disabled[source.name] ?? null
  return {
    name: source.name,
    title: source.title,
    official: source.official,
    prompt: source.prompt,
    enabled: source.enabled,
    bundle: source.bundle,
    readOnlyReason: source.readOnlyReason,
    canControl: source.canControl,
    selfProtected: source.selfProtected,
    status: promptSourceStatus({ name: source.name, enabled: source.enabled }, guard),
    record: record === null ? null : {
      at: record.at,
      by: record.by,
      status: record.status,
      pendingRestart: record.pendingRestart === true,
      message: record.message,
      readOnlyReason: record.readOnlyReason,
      attempts: record.attempts,
    },
  }
}

/** One "possibly contributes" source as the Client receives it (no switch). */
function promptWirePossible(source) {
  return {
    name: source.name,
    title: source.title,
    official: source.official,
    prompt: source.prompt,
    enabled: source.enabled,
    reason: source.possibleReason,
  }
}

/** The policy summary the Client shows above the prompt-source list. */
function promptPolicyOf(guard, sources, managerAvailable, possible = [], runtime = null) {
  const statuses = sources.map((source) => promptSourceStatus({ name: source.name, enabled: source.enabled }, guard))
  const count = (test) => statuses.filter(test).length
  return {
    initializedAt: guard.initializedAt,
    strictAt: guard.strictAt,
    lastTickAt: guard.lastTickAt,
    managerAvailable: managerAvailable === true,
    total: sources.length,
    possible: possible.length,
    enabled: sources.filter((source) => source.enabled === true).length,
    grandfathered: count((status) => status === 'grandfathered'),
    approved: count((status) => status === 'approved' || status === 'approved-pending'),
    autoDisabled: count((status) => status === 'auto-disabled' || status === 'strict-disabled' || status === 'manual-disabled' || status === 'already-disabled'),
    pendingRestart: count((status) => status === 'pending-restart'),
    blocked: count((status) => status === 'blocked' || status === 'overridden' || status === 'failed'),
    textProbe: runtime === null
      ? { available: false }
      : {
        available: runtime.available === true,
        sampledAgents: Array.isArray(runtime.sampledAgents) ? runtime.sampledAgents.length : 0,
        probes: runtime.probes ?? 0,
        ...(runtime.error === undefined ? {} : { error: runtime.error }),
      },
    firstRun: promptRuntime.firstRun === true,
  }
}

/** The prompt-source section of the wire payload. */
function promptGuardPayload(error) {
  const guard = promptRuntime.guard ?? emptyPromptGuard()
  const sources = Array.isArray(promptRuntime.sources) ? promptRuntime.sources : []
  const possible = Array.isArray(promptRuntime.possible) ? promptRuntime.possible : []
  const managerAvailable = promptRuntime.policy?.managerAvailable === true
  return {
    sources,
    possible,
    policy: {
      ...(promptRuntime.policy ?? promptPolicyOf(guard, [], managerAvailable, [], null)),
      firstRun: promptRuntime.firstRun === true,
      ...(error === undefined ? {} : { error: messageOf(error) }),
      ...(promptRuntime.lastError === null ? {} : { lastError: promptRuntime.lastError }),
    },
  }
}

/** Refresh the prompt runtime from the inventory, applying one guard tick. */
async function runPromptGuardTick(ctx, options = {}) {
  if (promptRuntime.pending !== null) return promptRuntime.pending
  promptRuntime.pending = (async () => {
    const now = Date.now()
    const { state, guard: initialGuard, sources, possible, selfSkipped, runtime, manager } = await computePromptSources(ctx)
    let guard = initialGuard
    let firstRun = false
    let changed = false
    const results = []
    if (guard.initializedAt === null) {
      // First run: keep every prompt-capable plugin exactly as it is — including
      // "possible" ones whose text cannot be proven yet (a cold outline cache
      // must not make a real source look new on the next tick).
      firstRun = true
      const decisions = promptPolicyDecisions([...sources, ...possible], guard, { now })
      guard = { ...guard, initializedAt: now, lastTickAt: now, grandfathered: emptyMap() }
      for (const name of decisions.grandfather) guard.grandfathered[name] = true
      changed = true
    } else if (options.strict === true) {
      const strict = await applyPromptStrictTick(ctx, sources, guard, now)
      guard = strict.guard
      results.push(...strict.results)
      changed = true
    } else {
      const decisions = promptPolicyDecisions(sources, guard, { now })
      if (decisions.approve.length > 0) {
        for (const name of decisions.approve) {
          guard.approved[name] = true
          delete guard.disabled[name]
        }
        changed = true
      }
      if (decisions.settleRestart.length > 0) {
        for (const name of decisions.settleRestart) {
          const record = guard.disabled[name]
          if (record !== undefined) {
            record.pendingRestart = false
            record.status = 'applied'
          }
        }
        changed = true
      }
      if (decisions.observeDisabled.length > 0) {
        for (const name of decisions.observeDisabled) {
          guard.disabled[name] = promptDisableRecord(undefined, { status: 'already-disabled', by: 'auto', now })
        }
        changed = true
      }
      if (decisions.disable.length > 0) {
        if (manager === undefined) {
          promptRuntime.lastError = 'pluginManager 暂不可用，提示词来源的默认关已暂缓，下一次轮询会重试'
        } else {
          for (const name of decisions.disable) {
            const source = sources.find((item) => item.name === name)
            if (source === undefined) continue
            const outcome = await setPromptPluginEnabled(ctx, source, false, 'auto')
            guard.disabled[name] = promptDisableRecord(guard.disabled[name], { ...outcome, by: 'auto', now })
            results.push({ name, title: source.title, ...outcome })
            if (outcome.status === 'applied') {
              source.enabled = false
            } else if (outcome.status === 'restart-required') {
              source.enabled = true
            }
            changed = true
          }
        }
      }
      guard.lastTickAt = now
      changed = true
    }
    if (changed) {
      state.promptGuard = guard
      await saveState(state)
    }
    promptRuntime.guard = guard
    promptRuntime.rawSources = sources
    promptRuntime.sources = sources.map((source) => promptWireSource(source, guard))
    promptRuntime.possible = possible.map((source) => promptWirePossible(source))
    promptRuntime.policy = {
      ...promptPolicyOf(guard, sources, manager !== undefined, possible, runtime),
      selfProtected: Array.isArray(selfSkipped) ? selfSkipped.length : 0,
      results: results.slice(-12),
    }
    promptRuntime.at = Date.now()
    promptRuntime.firstRun = firstRun
    if (results.length > 0) {
      // An applied/overridden switch changes which registrations exist.
      invalidatePromptTexts()
      promptRuntime.lastError = null
    }
    return promptRuntime
  })().finally(() => {
    promptRuntime.pending = null
  })
  return promptRuntime.pending
}

/** Close every prompt contributor that is currently enabled (explicit strict mode). */
async function applyPromptStrictTick(ctx, sources, guard, now) {
  const results = []
  const enabled = sources.filter((source) => source.enabled === true)
  for (const source of enabled) {
    const outcome = await setPromptPluginEnabled(ctx, source, false, 'strict')
    guard.disabled[source.name] = promptDisableRecord(guard.disabled[source.name], { ...outcome, by: 'strict', now })
    results.push({ name: source.name, title: source.title, ...outcome })
    if (outcome.status === 'applied') source.enabled = false
  }
  guard.strictAt = now
  guard.lastTickAt = now
  if (enabled.length > 0) invalidatePromptTexts()
  return { guard, results }
}

/**
 * Switch one plugin through the official Host owner.
 *
 * Bundles go through `setBundleEnabled(name, enabled)`; plain rows go through
 * `setPluginEnabled(entryId, enabled)` for every Loader row the package owns.
 * A `readOnlyReason` is reported as blocked and never "forced".
 */
async function setPromptPluginEnabled(ctx, source, enabled, by) {
  const manager = safeGet(ctx, 'pluginManager')
  if (manager === undefined) {
    return { ok: false, status: 'failed', message: '当前组合没有 pluginManager，无法开关插件', pendingRestart: false, bundle: source.bundle }
  }
  if (source.selfProtected === true) {
    return { ok: false, status: 'blocked', message: '这是本插件自身或它所在的组合包：为避免把管理界面自己关掉，不自动关闭', pendingRestart: false, bundle: source.bundle }
  }
  if (source.readOnlyReason !== undefined) {
    return {
      ok: false,
      status: 'blocked',
      message: promptReadOnlyText(source.readOnlyReason),
      readOnlyReason: source.readOnlyReason,
      pendingRestart: false,
      bundle: source.bundle,
    }
  }
  try {
    if (source.bundle === true) {
      if (typeof manager.setBundleEnabled !== 'function') {
        return { ok: false, status: 'blocked', message: '当前 Host 没有 setBundleEnabled，无法开关这个 bundle', pendingRestart: false, bundle: true }
      }
      const result = await manager.setBundleEnabled(source.name, enabled)
      return promptChangeOutcome(result, enabled, true)
    }
    if (typeof manager.setPluginEnabled !== 'function' || source.entryIds.length === 0) {
      return { ok: false, status: 'blocked', message: '当前 Host 没有可用的行级开关接口', pendingRestart: false, bundle: false }
    }
    const outcomes = []
    for (const entryId of source.entryIds) {
      try {
        const result = await manager.setPluginEnabled(entryId, enabled)
        outcomes.push(promptChangeOutcome(result, enabled, false))
      } catch (error) {
        outcomes.push({ ok: false, status: 'failed', message: `开关失败：${messageOf(error)}`, pendingRestart: false, bundle: false })
      }
    }
    const worst = outcomes.find((outcome) => outcome.status === 'failed' || outcome.status === 'cancelled')
      ?? outcomes.find((outcome) => outcome.status === 'overridden')
      ?? outcomes.find((outcome) => outcome.status === 'restart-required')
      ?? outcomes[0]
    return {
      ok: worst?.ok === true,
      status: worst?.status ?? 'failed',
      pendingRestart: worst?.pendingRestart === true,
      bundle: false,
      message: outcomes.map((outcome) => outcome.message).join('；'),
    }
  } catch (error) {
    return { ok: false, status: 'failed', message: `开关失败：${messageOf(error)}`, pendingRestart: false, bundle: source.bundle === true }
  }
}

/** Toggle one prompt source from the UI, recording approval/manual state. */
async function togglePromptSource(ctx, body) {
  const packageName = optionalString(body.plugin)
  if (packageName === undefined) throw new DrawersError(400, 'drawers/bad-request', '缺少 plugin')
  const enabled = body.enabled !== false
  await runPromptGuardTick(ctx)
  const source = promptRuntime.rawSources.find((item) => item.name === packageName)
  if (source === undefined) {
    const possible = promptRuntime.possible.find((item) => item.name === packageName)
    if (possible !== undefined) {
      throw new DrawersError(409, 'drawers/possible-prompt-source', `「${packageName}」有提示词注册，但运行时未证实非空文本；只作可能来源提示，不提供开关`)
    }
    throw new DrawersError(404, 'drawers/unknown-prompt-source', `「${packageName}」不是有效提示词来源（没有检测到非空 system prompt 贡献）`)
  }
  const wire = promptRuntime.sources.find((item) => item.name === packageName)
  if (source.enabled === enabled) {
    return {
      ok: true,
      change: { plugin: packageName, enabled, status: wire?.status, message: enabled ? '该插件已开启' : '该插件已关闭' },
      promptSources: promptGuardPayload(),
    }
  }
  const outcome = await setPromptPluginEnabled(ctx, source, enabled, 'manual')
  invalidatePromptTexts()
  const state = await loadState()
  let guard = normalizePromptGuard(state.promptGuard)
  const now = Date.now()
  if (enabled) {
    if (outcome.ok) {
      guard.approved[packageName] = true
      delete guard.disabled[packageName]
    }
  } else {
    delete guard.approved[packageName]
    guard.disabled[packageName] = promptDisableRecord(guard.disabled[packageName], { ...outcome, by: 'manual', now })
  }
  state.promptGuard = guard
  await saveState(state)
  invalidateScan()
  await runPromptGuardTick(ctx)
  return {
    ok: outcome.ok,
    change: { plugin: packageName, enabled, status: outcome.status, message: outcome.message, pendingRestart: outcome.pendingRestart === true },
    promptSources: promptGuardPayload(),
  }
}

/** Explicit strict mode: close every currently enabled prompt source after confirmation. */
async function applyPromptStrict(ctx, body) {
  if (body.confirm !== true) {
    throw new DrawersError(400, 'drawers/confirmation-required', '严格模式需要二次确认（confirm: true）')
  }
  await runPromptGuardTick(ctx)
  await runPromptGuardTick(ctx, { strict: true })
  return {
    ok: promptRuntime.policy?.results?.every((result) => result.ok !== false) !== false,
    change: {
      strictAt: promptRuntime.guard?.strictAt ?? null,
      results: promptRuntime.policy?.results ?? [],
      message: (promptRuntime.policy?.results ?? []).map((result) => `${result.title ?? result.name}：${result.message}`).join('；'),
    },
    promptSources: promptGuardPayload(),
  }
}

/** Ensure the guard has been computed recently; used by the route payload. */
async function promptSnapshotPayload(ctx, options = {}) {
  const stale = promptRuntime.at === 0 || Date.now() - promptRuntime.at > PROMPT_MIN_REFRESH_MS
  if (stale || options.force === true) {
    try {
      await runPromptGuardTick(ctx)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-plugin-drawers] 提示词来源守护失败：${messageOf(error)}`)
      return promptGuardPayload(error)
    }
  }
  return promptGuardPayload()
}

/** Start the background poll; a no-op in tests that opt out. */
let promptTimer = null
function startPromptGuard(ctx) {
  if (process.env.DSH_PLUGIN_DRAWERS_PROMPT_TIMER === 'off') return
  if (promptTimer !== null) return
  const tick = () => {
    void runPromptGuardTick(ctx).catch((error) => {
      promptRuntime.lastError = messageOf(error)
      ctx.logger?.warn?.(`[dsh-plugin-drawers] 提示词来源轮询失败：${messageOf(error)}`)
    })
  }
  tick()
  promptTimer = setInterval(tick, PROMPT_TICK_MS)
  if (typeof promptTimer?.unref === 'function') promptTimer.unref()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (promptTimer !== null) {
        clearInterval(promptTimer)
        promptTimer = null
      }
    }, 'dsh-plugin-drawers: 提示词来源守护')
  }
}

// ------------------------------------------- per-session tool visibility

/**
 * Live agents by session id, the agent-scoped restrictions this plugin owns,
 * and the sessions whose stored choice could not be applied yet.
 *
 * A per-session switch is only real when it changes what that agent can see.
 * `agent.ctx.tools.restrict({ deny })` is the documented per-agent mechanism:
 * it edits schema presentation, lookup, and dispatch together, and it is
 * removed with the agent. `restrict` refuses unknown names, so a name that is
 * not registered *yet* leaves the choice stored and pending; `tools/change`
 * retries it.
 */
const liveAgents = new Map()
const liveRestrictions = new Map()
const pendingSessions = new Set()
const applyChains = new Map()

/** Cheap equality key for one deny list. */
function restrictionSignature(names) {
  return names.slice().sort().join('\u0000')
}

/** The deny list the stored choice asks for, right now. */
function desiredRestriction(state, sessionId, rows, registered) {
  const switches = state.sessionSwitches[sessionId]
  const detail = {}
  const names = []
  for (const row of rows) {
    if (row.kind !== 'targeted') continue
    if (switches === undefined || switches[row.name] !== false) continue
    const mapped = mapRowTools(row, registered)
    if (mapped.names.length === 0) continue
    detail[row.name] = mapped.names
    for (const name of mapped.names) {
      if (!names.includes(name)) names.push(name)
    }
  }
  return { names, detail }
}

/** Apply one restriction through the agent's own scoped tools service. */
function installRestriction(agent, names) {
  if (agent?.ctx === undefined) {
    return { error: '该会话的 agent 没有 agent.ctx：当前 Host 版本不支持按会话限制工具' }
  }
  try {
    const tools = agent.ctx.tools
    if (tools === undefined || typeof tools.restrict !== 'function') {
      return { error: 'agent.ctx 上没有 tools.restrict：当前 Host 版本无法按会话隐藏工具' }
    }
    const dispose = agent.ctx.effect(
      () => tools.restrict({ deny: names }),
      'dsh-plugin-drawers: 按会话隐藏工具',
    )
    return {
      dispose() {
        try {
          const settled = dispose()
          if (settled !== null && typeof settled?.catch === 'function') settled.catch(() => {})
        } catch {
          // A disposed agent already removed it.
        }
      },
    }
  } catch (error) {
    return { error: messageOf(error) }
  }
}

/** Read the agent-scoped definitions back to prove the restriction took effect. */
function verifyRestriction(ctx, agent, names) {
  if (names.length === 0) return true
  const tools = safeGet(ctx, 'tools')
  try {
    const visible = new Set((tools.definitions(agent) ?? []).map((definition) => definition?.name))
    return names.every((name) => !visible.has(name))
  } catch {
    return false
  }
}

/** Lift this plugin's restriction for one session. */
function liftRestriction(sessionId) {
  const current = liveRestrictions.get(sessionId)
  if (current === undefined) return
  liveRestrictions.delete(sessionId)
  current.dispose()
}

/** Serialize applies per session so two quick clicks cannot interleave. */
function applySessionSwitches(ctx, sessionId, rows) {
  const previous = applyChains.get(sessionId) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => applySessionSwitchesInner(ctx, sessionId, rows))
  const tracked = run.finally(() => {
    if (applyChains.get(sessionId) === tracked) applyChains.delete(sessionId)
  })
  applyChains.set(sessionId, tracked)
  return run
}

/** The body of one serialized apply: make the live restriction match the store. */
async function applySessionSwitchesInner(ctx, sessionId, rows) {
  const state = await loadState()
  const registered = registeredToolNames(ctx)
  const desired = desiredRestriction(state, sessionId, rows, registered)
  const agent = liveAgents.get(sessionId)
    ?? (() => {
      try {
        return safeGet(ctx, 'agents')?.get?.(sessionId)
      } catch {
        return undefined
      }
    })()
  // Rows that are switched off but cannot be mapped are reported, never hidden
  // behind a switch that pretends to work.
  const unmapped = []
  const switched = state.sessionSwitches[sessionId]
  if (switched !== undefined && rows !== undefined) {
    for (const name of Object.keys(switched)) {
      if (switched[name] !== false) continue
      const row = rows.find((item) => item.name === name)
      if (row === undefined || row.kind !== 'targeted') continue
      if (desired.detail[name] === undefined) unmapped.push(name)
    }
  }
  if (agent === undefined) {
    liftRestriction(sessionId)
    pendingSessions.delete(sessionId)
    return { live: false, status: 'stored', hidden: desired.names, detail: desired.detail, unmapped, verified: false }
  }
  const current = liveRestrictions.get(sessionId)
  if (current !== undefined
    && current.agent === agent
    && restrictionSignature(current.names) === restrictionSignature(desired.names)) {
    return {
      live: true,
      status: desired.names.length === 0 ? 'idle' : 'applied',
      hidden: desired.names,
      detail: desired.detail,
      unmapped,
      verified: current.verified === true,
    }
  }
  liftRestriction(sessionId)
  if (desired.names.length === 0) {
    pendingSessions.delete(sessionId)
    return { live: true, status: 'idle', hidden: [], detail: desired.detail, unmapped, verified: true }
  }
  const installed = installRestriction(agent, desired.names)
  if (installed.error !== undefined) {
    pendingSessions.add(sessionId)
    return {
      live: true,
      status: 'failed',
      hidden: [],
      detail: desired.detail,
      unmapped,
      verified: false,
      error: installed.error,
    }
  }
  const verified = verifyRestriction(ctx, agent, desired.names)
  if (verified) pendingSessions.delete(sessionId)
  else pendingSessions.add(sessionId)
  liveRestrictions.set(sessionId, {
    agent,
    dispose: installed.dispose,
    names: desired.names,
    verified,
    at: Date.now(),
  })
  return { live: true, status: 'applied', hidden: desired.names, detail: desired.detail, unmapped, verified }
}

/** Apply the stored choice for one session in the background, logging failures. */
function refreshSessionRestriction(ctx, sessionId) {
  void (async () => {
    const state = await loadState()
    if (disabledForSession(state, sessionId).length === 0) {
      liftRestriction(sessionId)
      return
    }
    const { rows } = await scan(ctx)
    await applySessionSwitches(ctx, sessionId, effectiveRows(rows, state))
  })().catch((error) => {
    ctx.logger?.warn?.(`[dsh-plugin-drawers] 应用会话工具可见性失败：${messageOf(error)}`)
  })
}

/** After a tools/change, retry every live session whose stored choice is not live or can now resolve. */
function refreshAllSessionRestrictions(ctx) {
  void (async () => {
    const state = await loadState()
    const sessions = new Set([...pendingSessions, ...Object.keys(state.sessionSwitches)])
    for (const sessionId of sessions) {
      if (liveAgents.has(sessionId)) refreshSessionRestriction(ctx, sessionId)
    }
  })().catch(() => {})
}

/**
 * Track live agents and retry pending applies.
 *
 * The agent-scoped restriction must be owned by the agent (`agent.ctx`), so
 * plugin unload owns nothing there automatically: the disposers kept in
 * `liveRestrictions` are lifted by this plugin's own effect below.
 */
function trackSessionToolVisibility(ctx) {
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent
      if (agent === undefined || typeof agent.id !== 'string') return
      liveAgents.set(agent.id, agent)
      refreshSessionRestriction(ctx, agent.id)
    })
    ctx.on('agent/disposed', (payload) => {
      const agent = payload?.agent
      if (agent === undefined || typeof agent.id !== 'string') return
      liveAgents.delete(agent.id)
      liftRestriction(agent.id)
      pendingSessions.delete(agent.id)
    })
    ctx.on('tools/change', () => refreshAllSessionRestrictions(ctx))
  }
  // Agents that already exist when this plugin (re)loads, e.g. after the
  // bundle is disabled and enabled to hot-reload the Client half.
  ctx.inject(['agents'], (scope) => {
    try {
      for (const agent of scope.agents.list()) {
        if (agent === undefined || typeof agent.id !== 'string') continue
        liveAgents.set(agent.id, agent)
        refreshSessionRestriction(ctx, agent.id)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-plugin-drawers] 枚举现存 agent 失败：${messageOf(error)}`)
    }
  })
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const sessionId of [...liveRestrictions.keys()]) liftRestriction(sessionId)
      liveAgents.clear()
      pendingSessions.clear()
    }, 'dsh-plugin-drawers: 会话工具可见性')
  }
}

// ------------------------------------------------------------------- mutation

/** Validate a package name against the current inventory, or fail with 404. */
function assertKnownPackage(rows, packageName) {
  const row = rows.find((item) => item.name === packageName)
  if (row === undefined) throw new DrawersError(404, 'drawers/unknown-plugin', `没有安装名为 ${packageName} 的插件`)
  return row
}

/** Validate a session id from a request body, or fail with 400. */
function requireSessionId(value) {
  const sessionId = optionalString(value)
  if (sessionId === undefined) throw new DrawersError(400, 'drawers/bad-request', '缺少 sessionId')
  if (!isSessionId(sessionId)) throw new DrawersError(400, 'drawers/bad-request', 'sessionId 非法')
  return sessionId
}

/** The inventory with overrides applied, for one mutation. */
async function currentRows(ctx) {
  const state = await loadState()
  const { rows } = await scan(ctx)
  return { state, effective: effectiveRows(rows, state) }
}

/** Human text for one `ChangeResult.application`. */
function applicationText(application, enabled, detail) {
  const verb = enabled ? '启用' : '停用'
  if (application === 'applied') return `已${verb}，运行期已即时生效`
  if (application === 'restart-required') return `已${verb}，需要重启 DSH 后生效`
  if (application === 'overridden') return `已${verb}，但被更高优先级的补丁覆盖，运行时未改变`
  if (application === 'cancelled') return `已取消${verb}`
  if (application === 'failed') return `${verb}失败${detail === undefined ? '' : `：${detail}`}`
  return `已${verb}（结果：${application}）`
}

/** Persist one classification override (or clear it). */
async function setOverride(ctx, body) {
  const packageName = optionalString(body.plugin)
  if (packageName === undefined) throw new DrawersError(400, 'drawers/bad-request', '缺少 plugin')
  const { state, effective } = await currentRows(ctx)
  assertKnownPackage(effective, packageName)
  const requested = optionalString(body.kind)
  const kind = requested === undefined ? undefined : kindOf(requested)
  if (requested !== undefined && kind === undefined) {
    throw new DrawersError(400, 'drawers/bad-request', `未知分类：${requested}`)
  }
  const overrides = { ...state.overrides }
  if (kind === undefined) delete overrides[packageName]
  else overrides[packageName] = { kind, note: optionalString(body.note) }
  await saveState({ ...state, overrides })
  return {
    ok: true,
    override: { plugin: packageName, kind: kind ?? null },
  }
}

/**
 * Persist one per-session switch and apply it to the live agent immediately.
 *
 * The switch only exists for targeted plugins: those are the ones whose tools
 * an agent-scoped restriction can actually hide. Global and once plugins never
 * appear in this surface, and an override that files a plugin elsewhere moves
 * it out of it too.
 */
async function toggleSessionPlugin(ctx, body) {
  const packageName = optionalString(body.plugin)
  if (packageName === undefined) throw new DrawersError(400, 'drawers/bad-request', '缺少 plugin')
  const sessionId = requireSessionId(body.sessionId)
  const enabled = body.enabled !== false
  const { state, effective } = await currentRows(ctx)
  const row = assertKnownPackage(effective, packageName)
  if (row.kind !== 'targeted') {
    throw new DrawersError(400, 'drawers/not-targeted', `「${row.title ?? row.name}」不是针对性插件：只有会向 agent 注册工具/skill 的插件才有按会话开关`)
  }
  const switches = { ...(state.sessionSwitches[sessionId] ?? {}) }
  if (enabled) delete switches[packageName]
  else switches[packageName] = false
  const sessionSwitches = { ...state.sessionSwitches }
  if (Object.keys(switches).length === 0) delete sessionSwitches[sessionId]
  else sessionSwitches[sessionId] = switches
  await saveState({ ...state, sessionSwitches })
  const applied = await applySessionSwitches(ctx, sessionId, effective)
  return {
    // `ok` describes the persisted choice; `applied.status` describes whether
    // it already changed this agent's tool visibility.
    ok: applied.status !== 'failed',
    change: {
      plugin: packageName,
      sessionId,
      enabled,
      status: applied.status,
      hiddenTools: applied.hidden ?? [],
      verified: applied.verified === true,
      unmapped: applied.unmapped ?? [],
      ...(applied.error === undefined ? {} : { message: applied.error }),
    },
    session: sessionWire(state, sessionId, effective, applied),
  }
}

/**
 * Switch one installed plugin on or off GLOBALLY through the documented owner
 * of that state (`pluginManager.setPluginEnabled`), for every Loader row the
 * package owns.
 *
 * The official Plugins page toggles rows one by one; a plugin may own several,
 * so a plugin-level switch drives all of them and reports the weakest outcome.
 */
async function setGlobalEnabled(ctx, body) {
  const packageName = optionalString(body.plugin)
  if (packageName === undefined) throw new DrawersError(400, 'drawers/bad-request', '缺少 plugin')
  const enabled = body.enabled !== false
  const manager = safeGet(ctx, 'pluginManager')
  if (manager === undefined || typeof manager.setPluginEnabled !== 'function') {
    throw new DrawersError(503, 'drawers/unavailable', '当前组合没有 pluginManager.setPluginEnabled，无法开关插件')
  }
  const { rows } = await scan(ctx)
  const row = assertKnownPackage(rows, packageName)
  const entries = row.entries.filter((entry) => typeof entry.entryId === 'string' && entry.entryId !== '')
  if (entries.length === 0) {
    throw new DrawersError(409, 'drawers/not-addressable', `「${row.title ?? row.name}」当前没有可开关的 Loader 行（可能尚未 compose）`)
  }
  const outcomes = []
  for (const entry of entries) {
    try {
      const result = await manager.setPluginEnabled(entry.entryId, enabled)
      const application = optionalString(result?.application) ?? 'unknown'
      const detail = optionalString(result?.error?.diagnostic) ?? optionalString(result?.error?.code)
      outcomes.push({
        entryId: entry.entryId,
        changed: result?.changed === true,
        application,
        message: applicationText(application, enabled, detail),
      })
    } catch (error) {
      outcomes.push({
        entryId: entry.entryId,
        changed: false,
        application: 'failed',
        message: `停用/启用失败：${messageOf(error)}`,
      })
    }
  }
  invalidateScan()
  const failed = outcomes.filter((outcome) => outcome.application === 'failed' || outcome.application === 'cancelled')
  return {
    ok: failed.length === 0,
    change: {
      plugin: packageName,
      enabled,
      outcomes,
      message: outcomes.map((outcome) => outcome.message).join('；'),
    },
  }
}

/** The tools one session's agent can currently see, for diagnostics. */
async function readSessionTools(ctx, body, exec) {
  const sessionId = optionalString(body.sessionId) ?? optionalString(exec?.agent?.id)
  if (sessionId === undefined) throw new DrawersError(400, 'drawers/bad-request', '缺少 sessionId')
  if (!isSessionId(sessionId)) throw new DrawersError(400, 'drawers/bad-request', 'sessionId 非法')
  const agent = liveAgents.get(sessionId)
  const tools = safeGet(ctx, 'tools')
  let names
  try {
    names = (tools?.definitions?.(agent) ?? [])
      .map((definition) => definition?.name)
      .filter((name) => typeof name === 'string')
      .sort()
  } catch (error) {
    throw new DrawersError(500, 'drawers/tools-unavailable', `读取会话工具失败：${messageOf(error)}`)
  }
  const restriction = liveRestrictions.get(sessionId)
  return {
    ok: true,
    sessionId,
    live: agent !== undefined,
    tools: names,
    hidden: restriction?.names ?? [],
    verified: restriction?.verified === true,
  }
}

// --------------------------------------------------------------------- route

/** Read a JSON object body, bounded. */
async function readJsonBody(request) {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > BODY_LIMIT) return { problem: 'too-large' }
  const text = await request.text()
  if (text.length > BODY_LIMIT) return { problem: 'too-large' }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { problem: 'not-object' }
    return { body: parsed }
  } catch {
    return { problem: 'invalid-json' }
  }
}

/** One request on `/api/plugin-drawers`. */
async function handleRequest(ctx, request) {
  try {
    if (request.method === 'GET') {
      // `request.url` is absolute on the Web carrier; the base covers harness
      // carriers that hand over a path-only URL.
      const url = new URL(request.url, 'http://dsh.invalid')
      return json(200, await buildPayload(ctx, optionalString(url.searchParams.get('sessionId'))))
    }
    if (request.method !== 'POST') {
      return json(405, { ok: false, error: { code: 'drawers/method', message: '只支持 GET 与 POST' } })
    }
    const parsed = await readJsonBody(request)
    if (parsed.problem !== undefined) {
      const status = parsed.problem === 'too-large' ? 413 : 400
      return json(status, { ok: false, error: { code: `drawers/${parsed.problem}`, message: '请求体必须是不超过 256KB 的 JSON 对象' } })
    }
    const body = parsed.body
    const action = optionalString(body.action) ?? 'list'
    if (action === 'list') {
      return json(200, await buildPayload(ctx, optionalString(body.sessionId)))
    }
    if (action === 'refresh') {
      invalidateScan()
      return json(200, await buildPayload(ctx, optionalString(body.sessionId)))
    }
    if (action === 'session-toggle') return json(200, await toggleSessionPlugin(ctx, body))
    if (action === 'set-enabled') return json(200, await setGlobalEnabled(ctx, body))
    if (action === 'prompt-toggle') return json(200, await togglePromptSource(ctx, body))
    if (action === 'prompt-apply-all') return json(200, await applyPromptStrict(ctx, body))
    if (action === 'prompt-refresh') {
      invalidateScan()
      return json(200, { ok: true, promptSources: await promptSnapshotPayload(ctx, { force: true }) })
    }
    if (action === 'session-tools') return json(200, await readSessionTools(ctx, body))
    if (action === 'override') return json(200, await setOverride(ctx, body))
    if (action === 'cua-status') return json(200, { ok: true, cua: cuaArbiter.status() })
    return json(400, { ok: false, error: { code: 'drawers/unknown-action', message: `未知操作：${action}` } })
  } catch (error) {
    if (error instanceof DrawersError) {
      return json(error.status, { ok: false, error: { code: error.code, message: error.message } })
    }
    ctx.logger?.warn?.(`[dsh-plugin-drawers] 路由失败：${messageOf(error)}`)
    return json(500, { ok: false, error: { code: 'drawers/internal', message: messageOf(error) } })
  }
}

// ---------------------------------------------------------------------- tool

/** The only schema keywords the Harness subset accepts. */
const SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'description', 'title'])
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

/** Report the first construct the Harness schema subset refuses. */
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

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'override', 'session_switch', 'session_tools', 'cua', 'prompt', 'prompt_switch'],
      description: 'list reads the inventory; session_switch turns one targeted plugin off/on for one session; session_tools prints the tools that session can currently see; cua prints the desktop arbiter state; prompt lists prompt-contributing plugins and the default-off policy; prompt_switch toggles one prompt source for all sessions (marks it approved when enabling); override pins or clears a classification.',
    },
    plugin: { type: 'string', description: 'Exact package name, as list prints it.' },
    sessionId: { type: 'string', description: 'Target session id; defaults to the calling session.' },
    enabled: { type: 'boolean', description: 'For session_switch: true makes the plugin available again in that session, false hides its tools there. For prompt_switch: the plugin-level switch.' },
    kind: { type: 'string', enum: ['once', 'global', 'targeted'], description: 'Desired kind for override; omit to clear the override.' },
  },
}

const TOOL_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'message'],
  properties: {
    ok: { type: 'boolean', description: 'Whether the action succeeded.' },
    message: { type: 'string', description: 'Human-readable result; list prints every plugin with its kind and confidence.' },
  },
}

/** One line per plugin, for the tool's list action. */
function describeRows(rows) {
  return rows.map((row) => {
    const flags = [
      `${KIND_META[row.kind]?.label ?? row.kind} ${Math.round((row.confidence ?? 0) * 100)}%`,
      row.overridden ? '手动指定' : '自动',
      row.enabled ? '已启用' : '已停用',
    ]
    const tools = Array.isArray(row.tools?.names) && row.tools.names.length > 0
      ? `工具 ${row.tools.names.join('、')}`
      : '工具名未映射'
    return `- ${row.name}（${flags.join(' · ')}；${tools}）：${(row.reasons ?? []).slice(0, 2).join('；')}`
  })
}

/** Execute one `plugin_drawers` call; a failure becomes a readable tool result. */
async function runTool(ctx, args, exec) {
  try {
    return await runToolInner(ctx, args, exec)
  } catch (error) {
    return { ok: false, message: `操作失败：${messageOf(error)}` }
  }
}

/** The body of `runTool`, sharing every read/write path with the Fetch route. */
async function runToolInner(ctx, args, exec) {
  const action = optionalString(args?.action) ?? 'list'
  const state = await loadState()
  const { rows, errors } = await scan(ctx)
  const effective = effectiveRows(rows, state)
  const registered = registeredToolNames(ctx)
  const sessionId = optionalString(args?.sessionId) ?? optionalString(exec?.agent?.id)
  if (action === 'list') {
    const summary = summarize(effective)
    const head = `共 ${summary.total} 个插件：一次性 ${summary.once}、全域 ${summary.global}、针对性 ${summary.targeted}；`
      + `已停用 ${summary.disabled} 个、手动指定 ${summary.overridden} 个。会话开关只对针对性插件生效。`
    const promptPayload = await promptSnapshotPayload(ctx)
    const policy = promptPayload.policy ?? {}
    const promptLine = `提示词来源：${String(policy.total ?? 0)} 个（已启用 ${String(policy.enabled ?? 0)}、历史保留 ${String(policy.grandfathered ?? 0)}、已默认关 ${String(policy.autoDisabled ?? 0)}、待重启 ${String(policy.pendingRestart ?? 0)}、无法处理 ${String(policy.blocked ?? 0)}）；可能来源 ${String(policy.possible ?? 0)} 个。`
    const errorLine = errors.length === 0 ? '' : `\n注意：${errors.slice(0, 4).join('；')}`
    const described = effective.map((row) => describeRows([{ ...row, tools: mapRowTools(row, registered) }])[0])
    return { ok: true, message: `${head}\n${promptLine}\n${described.join('\n')}${errorLine}` }
  }
  if (action === 'prompt') {
    const payload = await promptSnapshotPayload(ctx, { force: true })
    const policy = payload.policy ?? {}
    const head = `提示词来源：共 ${String(policy.total ?? 0)} 个，已启用 ${String(policy.enabled ?? 0)} 个；`
      + `历史保留 ${String(policy.grandfathered ?? 0)}、已批准 ${String(policy.approved ?? 0)}、已默认关 ${String(policy.autoDisabled ?? 0)}、`
      + `待重启 ${String(policy.pendingRestart ?? 0)}、无法处理 ${String(policy.blocked ?? 0)}；`
      + `可能来源 ${String(policy.possible ?? 0)} 个（不自动关）。`
    const line = (source) => {
      const names = [
        source.prompt?.sections?.length ? `section ${source.prompt.sections.join('、')}` : '',
        source.prompt?.contexts?.length ? `context ${source.prompt.contexts.join('、')}` : '',
      ].filter((part) => part !== '').join('；')
      const verified = source.prompt?.effectiveNames?.length
        ? `；运行时非空：${source.prompt.effectiveNames.join('、')}`
        : ''
      return `- ${source.name}（${source.title}，${source.official ? '官方' : '第三方'}；改写 ${String(source.prompt?.count ?? 0)} 处`
        + `${names === '' ? '；未提取到 section/context 名称' : `；${names}`}${verified}；`
        + `${source.enabled ? '已启用' : '已停用'}；状态 ${source.status}`
        + `${source.readOnlyReason === undefined ? '' : `；只读：${source.readOnlyReason}`}）`
    }
    const rows = Array.isArray(payload.sources) ? payload.sources.map(line) : []
    const possible = Array.isArray(payload.possible)
      ? payload.possible.map((source) => `- 可能：${source.name}（${source.reason}）`)
      : []
    const probe = policy.textProbe ?? {}
    const probeHint = probe.available === true
      ? `文本核对：运行时装配可用，采样 ${String(probe.sampledAgents ?? 0)} 个活跃会话。`
      : '文本核对：运行时装配不可用，只有源码里静态非空文本才算来源。'
    const hint = '规则：只把运行时非空文本的提示词贡献算来源；空文本注册不算。首次运行已存在的来源不自动关；之后新检测到的默认关；开启视为批准。可能来源只提示、不自动关。'
    return { ok: true, message: `${head}\n${probeHint}\n${hint}\n${rows.join('\n')}${possible.length === 0 ? '' : `\n${possible.join('\n')}`}` }
  }
  if (action === 'prompt_switch') {
    const plugin = optionalString(args?.plugin)
    if (plugin === undefined) return { ok: false, message: 'prompt_switch 需要 plugin 参数（包名）' }
    try {
      const result = await togglePromptSource(ctx, { plugin, enabled: args?.enabled !== false })
      return { ok: result.ok, message: `${result.change.message ?? '已处理'}（插件级开关，影响所有会话；开启会记为已批准）` }
    } catch (error) {
      if (error instanceof DrawersError) return { ok: false, message: error.message }
      throw error
    }
  }
  if (action === 'session_switch') {
    const plugin = optionalString(args?.plugin)
    if (plugin === undefined) return { ok: false, message: 'session_switch 需要 plugin 参数（包名）' }
    if (sessionId === undefined) return { ok: false, message: '拿不到会话 id：请显式传 sessionId' }
    const enabled = args?.enabled !== false
    try {
      const result = await toggleSessionPlugin(ctx, { plugin, sessionId, enabled })
      const change = result.change
      const scopeText = enabled ? '已重新对本会话开放' : '已在本会话隐藏'
      const toolsText = change.hiddenTools.length === 0
        ? '（该插件没有可映射的工具名，运行时未改变；只记录了选择）'
        : `（隐藏工具：${change.hiddenTools.join('、')}${change.verified ? '，已核对' : '，待核对'}）`
      return {
        ok: result.ok,
        message: `${enabled ? '已恢复' : '已关闭'} ${plugin} 的会话开关：${scopeText}；`
          + `只影响会话 ${sessionId}，其他会话不变。${toolsText}`
          + (change.message === undefined ? '' : ` ${change.message}`),
      }
    } catch (error) {
      if (error instanceof DrawersError) return { ok: false, message: error.message }
      throw error
    }
  }
  if (action === 'cua') {
    const state = cuaArbiter.status()
    const short = (value) => (typeof value === 'string' && value.length > 10 ? `${value.slice(0, 8)}…` : value)
    const holderText = state.holder === null
      ? '桌面空闲'
      : `桌面由 ${short(state.holder)} 占用 ${Math.round(state.holdingMs / 1000)}s`
    const queueText = state.queue.length === 0
      ? '无人排队'
      : `排队 ${state.queue.length} 个：${state.queue.map((row) => `${short(row.sessionId)}(${row.tool.replace('cua_driver_native__', '')}${row.waitingMs >= 1000 ? `，${Math.round(row.waitingMs / 1000)}s` : ''})`).join('、')}`
    const modeText = state.handoffMode === 'turn'
      ? `排队模式：整轮排队（上一个 agent 的这一轮完全结束后才轮到下一个；卡死上限 ${Math.round(state.turnHardLimitMs / 1000)}s）`
      : `排队模式：碎片错峰（空闲 ${state.idleHandoffMs}ms 交棒；连续占用超过 ${Math.round(state.maxHoldMs / 1000)}s 让出一次）`
    const rule = `${modeText}。只读工具（get_window_state 等）不排队；控制类 CUA 工具按车道串行。`
    const laneRows = Array.isArray(state.lanes) ? state.lanes : []
    const laneText = laneRows.length === 0
      ? '车道：暂无车道活动'
      : `车道：${laneRows.slice(0, 8).map((row) => {
        const name = row.kind === 'desktop' ? 'desktop（整屏/无窗口目标，独占）' : row.lane
        const active = row.active.length === 0
          ? '空闲'
          : `占用 ${row.active.map((item) => `${short(item.sessionId)}${item.calls > 1 ? `×${item.calls}` : ''}`).join('+')}`
        const queue = row.queue.length === 0
          ? ''
          : `＋排队 ${row.queue.map((item) => `${short(item.sessionId)}(${String(item.tool).replace('cua_driver_native__', '')})`).join('、')}`
        return `${name}：${active}${queue}`
      }).join('；')}${laneRows.length > 8 ? `；…共 ${laneRows.length} 条车道` : ''}`
    const laneCounters = state.laneCounters === undefined
      ? ''
      : `车道累计：租约 ${state.laneCounters.slices} 次、排队 ${state.laneCounters.waits} 次、超时拒绝 ${state.laneCounters.refusals} 次`
    const laneHandoff = state.lastLaneHandoff === null || state.lastLaneHandoff === undefined
      ? ''
      : `；最近车道交棒：${state.lastLaneHandoff.lane}（${short(state.lastLaneHandoff.from)} → ${short(state.lastLaneHandoff.to)}）`
    const handoffs = state.lastHandoff === null
      ? '尚未发生过交棒'
      : `最近一次交棒：${short(state.lastHandoff.from)} → ${short(state.lastHandoff.to)}（${Math.max(0, Math.round((Date.now() - state.lastHandoff.at) / 1000))}s 前）`
    const counters = `累计租约 ${state.slices} 次，排队 ${state.waits} 次、超时拒绝 ${state.refusals} 次；${handoffs}`
    const ledgers = state.sessions.length === 0
      ? ''
      : `\n各会话最近的界面快照：${state.sessions.map((row) => {
        const snapshot = row.snapshot === null ? '无快照' : `${row.snapshot.tool.replace('cua_driver_native__', '')}（窗口 ${row.snapshot.windows}）`
        const layout = row.layout === null ? '无回滚点' : `回滚点 ${row.layout.windows} 个窗口`
        const action = row.lastAction === null ? '无操作' : row.lastAction.tool.replace('cua_driver_native__', '')
        return `${short(row.sessionId)}：${snapshot}，${layout}，最近动作 ${action}`
      }).join('；')}`
    // Self-test: the layout capture/restore depends on this plugin being able to
    // dispatch a CUA tool itself. Report the result instead of hiding a failure
    // in the Host log.
    const probe = await dispatchInternalCua(ctx, exec?.agent, 'cua_driver_native__list_windows', {}, exec?.signal)
    const probeValue = toolResultValue(probe)
    const probeText = probeValue === undefined
      ? `内部读窗测试：失败（${probe?.error?.message ?? '没有返回 value'}）`
      : `内部读窗测试：成功（${windowsOf(probeValue).length} 个窗口）`
    return { ok: true, message: `界面操作排队：${holderText}；${queueText}。\n${rule}\n${laneText}\n${laneCounters}${laneHandoff}\n${counters}${ledgers}\n${probeText}` }
  }
  if (action === 'session_tools') {
    if (sessionId === undefined) return { ok: false, message: 'session_tools 需要 sessionId（或从调用会话取）' }
    try {
      const result = await readSessionTools(ctx, { sessionId })
      return {
        ok: true,
        message: `会话 ${sessionId} 当前可见 ${result.tools.length} 个工具`
          + `${result.live ? '' : '（该会话当前没有活跃 agent，读到的是全局视图）'}：${result.tools.join('、') || '（无）'}`
          + (result.hidden.length === 0 ? '' : `\n本插件在该会话隐藏：${result.hidden.join('、')}${result.verified ? '（已核对）' : '（待核对）'}`),
      }
    } catch (error) {
      if (error instanceof DrawersError) return { ok: false, message: error.message }
      throw error
    }
  }
  if (action === 'override') {
    const plugin = optionalString(args?.plugin)
    if (plugin === undefined) return { ok: false, message: 'override 需要 plugin 参数（包名）' }
    if (effective.every((item) => item.name !== plugin)) return { ok: false, message: `没有安装名为 ${plugin} 的插件` }
    const requested = optionalString(args?.kind)
    const kind = requested === undefined ? undefined : kindOf(requested)
    if (requested !== undefined && kind === undefined) return { ok: false, message: `未知分类：${requested}` }
    const overrides = { ...state.overrides }
    if (kind === undefined) delete overrides[plugin]
    else overrides[plugin] = { kind }
    await saveState({ ...state, overrides })
    return { ok: true, message: kind === undefined ? `已清除 ${plugin} 的手动分类，恢复自动判定` : `已把 ${plugin} 固定为「${KIND_META[kind].label}」` }
  }
  return { ok: false, message: `未知 action：${action}` }
}

/** Register the agent-facing tool, validated against the Harness schema subset. */
function installTool(ctx) {
  try {
    const parametersIssue = schemaViolation(TOOL_PARAMETERS, 'plugin_drawers.parameters')
    const outputIssue = schemaViolation(TOOL_OUTPUT, 'plugin_drawers.output')
    if (parametersIssue !== undefined || outputIssue !== undefined) {
      ctx.logger?.warn?.(`[dsh-plugin-drawers] 跳过工具注册：${parametersIssue ?? outputIssue}`)
      return
    }
    ctx.tools.register({
      name: 'plugin_drawers',
      description: 'Read installed DSH plugins, their evidence-based classification, and which tools each targeted plugin registers. '
        + 'session_switch turns one targeted plugin off/on for ONE session only (its tools stop being visible to that session agent; other sessions are untouched); '
        + 'session_tools prints what one session agent can currently see; '
        + 'cua prints the desktop arbiter: the exclusive desktop (whole-screen) lane, the parallel per-window lanes, '
        + 'who holds or queues on each lane, and each session\'s last snapshot; '
        + 'prompt lists prompt-contributing plugins under the default-off rule (existing sources were grandfathered on '
        + 'the first run, later ones are switched off automatically, enabling one is an approval), and prompt_switch toggles one.',
      parameters: TOOL_PARAMETERS,
      output: {
        schema: TOOL_OUTPUT,
        render: (_args, value) => [{ type: 'text', text: value.message }],
      },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runTool(ctx, args, exec),
    })
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-plugin-drawers] 工具注册失败：${messageOf(error)}`)
  }
}

// ------------------------------------------------------------ desktop arbiter

/**
 * Depth of tool dispatches this plugin issues itself (window layout capture and
 * restore). Those calls bypass the queue and the ledger: they are the arbiter's
 * own bookkeeping, not an agent's request.
 */
let internalCuaDispatch = 0

/** A model-facing failure result the tool pipeline can settle like any other. */
function cuaBusyResult(error) {
  return {
    isError: true,
    error: {
      message: error.message,
      info: { name: 'cua_busy', code: 'CUA_BUSY', reason: error.message },
    },
    content: [{ type: 'text', text: error.message }],
  }
}

/** Run one CUA tool on behalf of an agent, outside the queue. */
async function dispatchInternalCua(ctx, agent, name, args, signal) {
  const tools = safeGet(ctx, 'tools')
  if (tools === undefined || agent === undefined) return undefined
  // Resolve the definition the agent can see and call its body directly: this is
  // the arbiter's own bookkeeping (layout capture/restore), not a model request,
  // so it must not enter the queue or the ledger.
  let definition
  try {
    definition = typeof tools.executable === 'function' ? tools.executable(name, agent) : undefined
    if (definition === undefined && typeof tools.get === 'function') definition = tools.get(name, agent)
  } catch {
    definition = undefined
  }
  if (definition === undefined || typeof definition.execute !== 'function') {
    ctx.logger?.warn?.(`[dsh-plugin-drawers] 内部 CUA 工具不可用：${name}`)
    return undefined
  }
  internalCuaDispatch += 1
  const callId = `internal-cua-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  try {
    const value = await definition.execute(args ?? {}, {
      callId,
      rootCallId: callId,
      name,
      arguments: args ?? {},
      agent,
      signal,
      token: Symbol('internal-cua'),
      deferContext() {},
      concludeTurn() {},
    })
    return { isError: false, value }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-plugin-drawers] 内部 CUA 调用失败（${name}）：${messageOf(error)}`)
    return undefined
  } finally {
    internalCuaDispatch -= 1
  }
}

/** Read the JSON value out of one tool result, or undefined. */
function toolResultValue(result) {
  if (result === null || typeof result !== 'object') return undefined
  if (result.isError === true) return undefined
  return result.value
}

/** MCP-backed tools carry structured data under `structuredContent`. */
function structuredOf(value) {
  if (value !== null && typeof value === 'object' && value.structuredContent !== undefined) return value.structuredContent
  return value
}

/** The window rows of a `list_windows` result, defensively. */
function windowsOf(value) {
  const structured = structuredOf(value)
  if (Array.isArray(structured)) return structured
  if (structured !== null && typeof structured === 'object') {
    for (const key of ['_legacy_windows', 'windows']) {
      if (Array.isArray(structured[key])) return structured[key]
    }
  }
  return []
}

/** The focused window id of a `list_windows`/`get_window_state` result. */
function focusedOf(value) {
  const structured = structuredOf(value)
  if (structured === null || typeof structured !== 'object') return undefined
  if (typeof structured.focused_window_id === 'number') return structured.focused_window_id
  if (typeof structured.focusedWindowId === 'number') return structured.focusedWindowId
  return undefined
}

/** The window id of a plain `{ pid, window_id }` lane scope. */
function windowIdOfArgs(args) {
  if (args === null || typeof args !== 'object') return undefined
  return typeof args.window_id === 'number' ? args.window_id
    : typeof args.windowId === 'number' ? args.windowId : undefined
}

/** One short line for one `[界面恢复]` difference. */
function describeRestoreDifference(difference) {
  const title = difference.title ?? `${difference.pid ?? '?'}:${difference.windowId ?? '?'}`
  if (difference.field === 'missing') return `${title} 已不在`
  if (difference.field === 'minimized') return `${title} 仍是最小化`
  if (difference.field === 'bounds') {
    const expected = difference.expected ?? {}
    const actual = difference.actual ?? {}
    const format = (value) => `(${value.x ?? '?'},${value.y ?? '?'} ${value.width ?? '?'}×${value.height ?? '?'})`
    return `${title} 位置/尺寸 ${format(expected)} → ${format(actual)}`
  }
  if (difference.field === 'zOrder') return '窗口叠放顺序与回滚点不同'
  return `${title} ${difference.field}`
}

/** Up to three readable restore differences, or a count. */
function describeRestoreDifferences(differences) {
  const shown = differences.slice(0, 3).map(describeRestoreDifference)
  const rest = differences.length - shown.length
  return rest > 0 ? `${shown.join('；')} 等 ${String(differences.length)} 处` : shown.join('；')
}

/**
 * Serialize Computer-Use calls across agents: one desktop, several lanes.
 *
 * `tools/execute` is the documented around-dispatch waterfall, so waiting here
 * delays dispatch without changing which tool runs. Read-only CUA tools pass
 * through untouched; control tools acquire a lane:
 *
 *   - a call that names `pid` + `window_id` runs in that window's lane
 *     (`win:<pid>:<windowId>`), so two agents on two windows work in parallel;
 *   - everything else (`launch_app`, focus, `browser_*`, screen-coordinate
 *     clicks, whole-desktop operations) runs in the exclusive `desktop` lane.
 *
 * A lane is granted per CALL. On a handoff the returning session gets a
 * window-level rollback: its saved frames are reapplied, its saved stacking
 * order is raised, the saved foreground window comes forward, and the window
 * list is read once more so the `[界面恢复]` note can state what actually
 * matched. A window-lane handoff restores only that window, so parallel lanes
 * do not trample each other's desks.
 * @param ctx - Host plugin context.
 */
function installCuaArbiter(ctx) {
  if (typeof ctx.on !== 'function') return
  const disposers = []

  /** Capture the pre-work window layout once per session (rollback target). */
  async function captureLayout(agent, sessionId, signal) {
    const result = await dispatchInternalCua(ctx, agent, 'cua_driver_native__list_windows', {}, signal)
    const value = toolResultValue(result)
    if (value === undefined) return
    cuaArbiter.rememberLayout(sessionId, windowsOf(value), focusedOf(value))
  }

  /**
   * Re-apply the session's saved layout and report what really came back.
   *
   * v2 rollback: window frames + saved stacking order (bring_to_front in
   * ascending z order) + saved foreground window, then a fresh `list_windows`
   * and a pure comparison. Closed windows are only reported. A window the
   * rollback point saw as minimized is reported as unrestorable because the
   * CUA surface has no minimize/restore verb.
   * @param agent - calling agent (the internal dispatches run in its scope).
   * @param sessionId - session whose layout is restored.
   * @param signal - cancellation.
   * @param scope - optional `{ pid, windowId }` for a window-lane handoff.
   */
  async function restoreLayout(agent, sessionId, signal, scope) {
    const scoped = scope !== undefined && scope !== null
      && typeof scope.pid === 'number' && typeof scope.windowId === 'number'
    const options = scoped ? { window: { pid: scope.pid, windowId: scope.windowId } } : {}
    const current = await dispatchInternalCua(ctx, agent, 'cua_driver_native__list_windows', {}, signal)
    const currentValue = toolResultValue(current)
    if (currentValue === undefined) return
    const plan = cuaArbiter.planLayoutRestore(sessionId, windowsOf(currentValue), options)
    let framed = 0
    let frameFailed = 0
    for (const frame of plan.frames) {
      if (frame.bounds === undefined) continue
      const result = await dispatchInternalCua(ctx, agent, 'cua_driver_native__set_window_frame', {
        pid: frame.pid,
        window_id: frame.windowId,
        x: frame.bounds.x,
        y: frame.bounds.y,
        width: frame.bounds.width,
        height: frame.bounds.height,
      }, signal)
      if (toolResultValue(result) === undefined) frameFailed += 1
      else framed += 1
    }
    // Ascending stacking order: raising the lowest saved window first leaves the
    // highest saved window frontmost, then the saved focus comes forward last.
    let raised = 0
    for (const target of plan.raise) {
      const result = await dispatchInternalCua(ctx, agent, 'cua_driver_native__bring_to_front', {
        pid: target.pid,
        window_id: target.windowId,
      }, signal)
      if (toolResultValue(result) !== undefined) raised += 1
    }
    if (plan.focus !== null && plan.focus.pid !== undefined) {
      await dispatchInternalCua(ctx, agent, 'cua_driver_native__bring_to_front', {
        pid: plan.focus.pid,
        window_id: plan.focus.windowId,
      }, signal)
    }
    // Re-read once so the note reports measured reality, not the request.
    const after = await dispatchInternalCua(ctx, agent, 'cua_driver_native__list_windows', {}, signal)
    const afterValue = toolResultValue(after)
    const verify = afterValue === undefined
      ? undefined
      : cuaArbiter.verifyLayoutRestore(sessionId, windowsOf(afterValue), focusedOf(afterValue), options)
    const parts = [`[界面恢复]${scoped ? `（窗口车道 ${scope.pid}:${scope.windowId}）` : ''} 按你开工前的布局恢复：`]
    parts.push(`窗口位置 ${framed}/${plan.frames.length}`)
    if (frameFailed > 0) parts.push(`（${frameFailed} 个设置失败）`)
    if (plan.raise.length > 0) parts.push(`；按 z 序抬高 ${raised}/${plan.raise.length}`)
    if (verify === undefined) {
      parts.push('；恢复后读不到窗口列表，无法核对')
    } else if (verify.differences.length === 0) {
      parts.push('；恢复后核对一致')
    } else {
      parts.push(`；恢复后核对有 ${verify.differences.length} 处差异：${describeRestoreDifferences(verify.differences)}`)
    }
    if (verify !== undefined) {
      parts.push(verify.focusOk === true ? '；焦点已恢复' : verify.focusOk === false ? '；焦点未恢复' : '；焦点未核对')
      if (verify.zOrderOk === true) parts.push('，叠放顺序一致')
      else if (verify.zOrderOk === false) parts.push('，叠放顺序有差异')
      else parts.push('，叠放顺序未核对')
    }
    if (plan.missing.length > 0) {
      parts.push(`；${plan.missing.length} 个窗口已不在（不会替你关闭或重开应用）：${plan.missing.slice(0, 3).join('、')}`)
    }
    if (plan.unrestorable.length > 0) {
      parts.push(`；${plan.unrestorable.length} 个窗口在回滚点里是最小化的，CUA 没有最小化/还原接口，只记录不恢复：`
        + plan.unrestorable.slice(0, 3).map((window) => window.title ?? `${window.pid}:${window.windowId}`).join('、'))
    }
    parts.push('。')
    cuaArbiter.appendResume(sessionId, parts.join(''))
  }

  const offExecute = ctx.on('tools/execute', async (exec, next) => {
    const kind = cuaToolKind(exec?.name)
    if (kind === 'none') return next()
    const sessionId = exec?.agent?.id
    if (typeof sessionId !== 'string' || sessionId === '') return next()
    // The arbiter's own layout calls are not agent requests.
    if (internalCuaDispatch > 0) return next()
    if (kind === 'read') {
      // Snapshots never wait, but they are the ledger the resume note quotes.
      const result = await next()
      cuaArbiter.observed(sessionId, exec.name, exec.arguments, result)
      return result
    }
    // Which serialization domain this call belongs to. A named window gets its
    // own lane; everything else shares the exclusive desktop lane.
    const laneContext = cuaLaneOf(exec.name, exec.arguments)
    let granted
    try {
      granted = await cuaArbiter.begin(sessionId, exec.name, exec.signal, laneContext)
    } catch (error) {
      if (error instanceof CuaBusyError) {
        ctx.logger?.warn?.(`[dsh-plugin-drawers] 界面操作被排队拒绝：${error.message}`)
        return cuaBusyResult(error)
      }
      if (error !== null && typeof error === 'object' && error.name === 'AbortError') {
        return cuaBusyResult(new CuaBusyError('界面操作排队被取消。', { tool: exec.name }))
      }
      throw error
    }
    try {
      // Roll this session's layout back when the lane came back from another
      // agent; otherwise remember the layout it starts from. A window-lane
      // handoff restores only that window.
      try {
        const scope = laneContext.kind === 'window'
          ? { pid: laneContext.pid, windowId: laneContext.windowId }
          : undefined
        if (granted.switched && cuaArbiter.hasLayout(sessionId)) await restoreLayout(exec.agent, sessionId, exec.signal, scope)
        else if (!cuaArbiter.hasLayout(sessionId)) await captureLayout(exec.agent, sessionId, exec.signal)
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-plugin-drawers] 界面布局保存/恢复失败：${messageOf(error)}`)
      }
      const result = await next()
      cuaArbiter.observed(sessionId, exec.name, exec.arguments, result)
      return result
    } catch (error) {
      cuaArbiter.observedFailure(sessionId, exec.name, exec.arguments)
      throw error
    } finally {
      cuaArbiter.finish(sessionId, laneContext)
    }
  })
  if (typeof offExecute === 'function') disposers.push(offExecute)

  const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
    if (internalCuaDispatch > 0) return next()
    if (cuaToolKind(exec?.name) === 'none') return next()
    const sessionId = exec?.agent?.id
    if (typeof sessionId !== 'string' || sessionId === '') return next()
    const note = cuaArbiter.takeResume(sessionId)
    const decision = await next()
    if (note === undefined) return decision
    if (decision?.kind !== 'accept') return decision
    const base = Array.isArray(decision.content)
      ? decision.content
      : Array.isArray(result?.content) ? result.content : undefined
    if (base === undefined) return decision
    return { ...decision, content: [...base, { type: 'text', text: `\n[界面操作排队] ${note}` }] }
  })
  if (typeof offPost === 'function') disposers.push(offPost)

  // Turn-scoped handoff: the next agent starts when the holder's turn ends.
  const releaseOnIdle = (payload) => {
    const agent = payload?.agent
    if (agent === undefined || typeof agent.id !== 'string') return
    try {
      cuaArbiter.releaseTurn(agent.id)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-plugin-drawers] 交棒失败：${messageOf(error)}`)
    }
  }
  const offStatus = ctx.on('agent/status', (payload) => {
    if (payload?.status === 'idle') releaseOnIdle(payload)
  })
  if (typeof offStatus === 'function') disposers.push(offStatus)
  const offDisposed = ctx.on('agent/disposed', (payload) => releaseOnIdle(payload))
  if (typeof offDisposed === 'function') disposers.push(offDisposed)

  const dispose = () => {
    for (const off of disposers) {
      try {
        off()
      } catch {
        // A failed disposer must not keep the lease or its timers alive.
      }
    }
    cuaArbiter.dispose()
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose, 'dsh-plugin-drawers: CUA arbiter')
}

// --------------------------------------------------------------------- apply

/**
 * Mount the route, the tool, and the per-session tool-visibility tracking.
 *
 * Every surface is an optional injection: losing `connection` removes the
 * Client data source, losing `tools` removes the agent entry, and neither
 * failure may take the plugin down. The per-session tracking degrades to
 * "stored only" when the Host has no agent scope support.
 * @param ctx - Host plugin context.
 */
export function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    try {
      const register = () => {
        const dispose = scope.connection.fetch.register({
          path: ROUTE_PATH,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: (request) => handleRequest(scope, request),
        })
        return () => {
          try {
            const settled = dispose?.()
            if (settled !== null && typeof settled?.catch === 'function') settled.catch(() => {})
          } catch (error) {
            scope.logger?.warn?.(`[dsh-plugin-drawers] 路由卸载失败：${messageOf(error)}`)
          }
        }
      }
      // `effect` is what removes the route when this plugin is disabled; a
      // composition without it still gets the route, just without cleanup.
      if (typeof scope.effect === 'function') scope.effect(register, 'dsh-plugin-drawers: Fetch route')
      else register()
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-plugin-drawers] 路由挂载失败：${messageOf(error)}`)
    }
  })
  ctx.inject(['tools'], (scope) => installTool(scope))
  try {
    trackSessionToolVisibility(ctx)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-plugin-drawers] 会话工具可见性挂载失败：${messageOf(error)}`)
  }
  try {
    installCuaArbiter(ctx)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-plugin-drawers] 界面操作排队挂载失败：${messageOf(error)}`)
  }
  try {
    startPromptGuard(ctx)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-plugin-drawers] 提示词来源守护挂载失败：${messageOf(error)}`)
  }
}

export { messageOf, normalizeState, applicationText }
