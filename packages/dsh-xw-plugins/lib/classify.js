/**
 * Pure classification core for dsh-plugin-drawers.
 *
 * Nothing in this file touches the filesystem, a Host service, or a browser:
 * every export is a deterministic function of plain JSON facts. That is what
 * makes the drawer rules testable with `node --test` outside DSH
 * (`test/classify.test.mjs`), and it keeps the Host half honest — the Host only
 * gathers evidence, this module decides.
 *
 * The three kinds, and why they are the three:
 *
 * - `once`      runs at startup and is then irrelevant to both the user and the
 *               model. Example: `dsh-boot-animation`. No management surface is
 *               worth showing, so its drawer starts collapsed.
 * - `global`    serves the user (UI, settings, dashboards) and adds NO tool or
 *               skill to the agent. Example: `dsh-context`. Safe to switch on and
 *               off from a list, because no agent capability moves with it.
 * - `targeted`  changes what the agent can do (tools / skills) or exists for one
 *               task. Example: `dsh-screenshot` (three tools), `dsh-agent-org`
 *               (dispatch tools). These are the ones that must be assignable to
 *               a single session, or carried by a leader when it dispatches work.
 *
 * Deliberate non-signals:
 *
 * - A slash command is user-facing, not an agent capability, so it does not make
 *   a plugin targeted.
 * - `systemPrompt` sections DO change model behaviour, but the product spec puts
 *   "context insight" in `global`; the evidence is reported as a note instead of
 *   changing the kind.
 * - Source text matching /boot/ is a hint only when the manifest (name, title,
 *   description, keywords) says so. Minified vendor bundles contain the substring
 *   "boot" by accident, so raw source text must never decide `once` on its own.
 */

/** The three drawer kinds, in display order. */
export const KINDS = Object.freeze(['once', 'global', 'targeted'])

/** Display metadata shared by the Host response and the Client UI. */
export const KIND_META = Object.freeze({
  once: { label: '一次性', short: '一', hint: '只在启动时执行一次，默认收起' },
  global: { label: '全域', short: '全', hint: '面向用户，不向 agent 加工具/skill' },
  targeted: { label: '针对性', short: '针', hint: '改变 agent 能力，可分配到单个会话' },
})

/** Normalize an arbitrary value to a known kind, or undefined. */
export function kindOf(value) {
  return KINDS.includes(value) ? value : undefined
}

/**
 * Read one localized string out of a manifest/meta value.
 *
 * DSH's `PluginLocalizedMeta` allows `string | { en, zh, ... }`, and installed
 * third-party packages use both shapes, so every read goes through here.
 * @param value - candidate string or locale map.
 * @param locale - preferred locale, then the fallbacks every DSH bundle ships.
 * @returns a non-empty string, or undefined.
 */
export function localized(value, locale = 'zh') {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  for (const key of [locale, 'zh', 'en']) {
    const text = value[key]
    if (typeof text === 'string' && text.trim() !== '') return text
  }
  for (const text of Object.values(value)) {
    if (typeof text === 'string' && text.trim() !== '') return text
  }
  return undefined
}

/** First non-empty string among the arguments. */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

/** Keep only string entries. */
function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

/** Resolve an `exports` entry, which may be a string or nested conditions. */
function resolveExport(value, depth = 0) {
  if (typeof value === 'string') return value
  if (depth > 3 || value === null || typeof value !== 'object') return undefined
  for (const key of ['default', 'import', 'require', 'node', 'types']) {
    const resolved = resolveExport(value[key], depth + 1)
    if (resolved !== undefined) return resolved
  }
  for (const nested of Object.values(value)) {
    const resolved = resolveExport(nested, depth + 1)
    if (resolved !== undefined) return resolved
  }
  return undefined
}

/**
 * Extract the manifest facts that classification is allowed to use.
 *
 * Everything stays defensive: a broken third-party `package.json` must degrade
 * the evidence for that one plugin, never throw inside the Host scan.
 * @param manifest - parsed package.json, or anything.
 * @returns normalized facts; every field has a stable type.
 */
export function parseManifestFacts(manifest) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      name: undefined,
      hasClient: false,
      clientPlatform: undefined,
      hasBundle: false,
      bundlePatch: undefined,
      title: undefined,
      description: undefined,
      keywords: [],
      hostEntry: undefined,
      clientEntry: undefined,
      exports: undefined,
    }
  }
  const dsh = manifest.dsh !== null && typeof manifest.dsh === 'object' ? manifest.dsh : {}
  const client = dsh.client !== null && typeof dsh.client === 'object' ? dsh.client : undefined
  const bundle = dsh.bundle !== null && typeof dsh.bundle === 'object' ? dsh.bundle : undefined
  const meta = manifest.meta !== null && typeof manifest.meta === 'object' ? manifest.meta : {}
  const exportsField = manifest.exports !== null && typeof manifest.exports === 'object' ? manifest.exports : {}
  const clientExport = exportsField['./client']
  return {
    name: typeof manifest.name === 'string' && manifest.name.trim() !== '' ? manifest.name : undefined,
    // Either half of the same declaration counts: a package may ship the client
    // export without the `dsh.client` block, and client-modules still refuses it
    // when nothing resolves. A null/undefined `./client` export is not a client.
    hasClient: client !== undefined || (clientExport !== undefined && clientExport !== null),
    clientPlatform: client !== undefined && typeof client.platform === 'string' ? client.platform : undefined,
    hasBundle: bundle !== undefined,
    bundlePatch: bundle !== undefined && typeof bundle.patch === 'string' ? bundle.patch : undefined,
    title: firstString(localized(meta.title), manifest.name),
    description: firstString(localized(meta.description), manifest.description),
    keywords: stringList(manifest.keywords),
    hostEntry: resolveExport(exportsField['.']) ?? (typeof manifest.main === 'string' ? manifest.main : undefined),
    clientEntry: clientExport === undefined ? undefined : resolveExport(clientExport),
    // Kept so the Host can resolve the subpath exports of bundle patch rows
    // (`dsh-design-studio/tool` → `exports['./tool']` → `./lib/tool.js`).
    exports: exportsField,
  }
}

/**
 * Resolve one package subpath export to its relative file.
 *
 * A bundle patch names Loader rows by package specifier: the row for the
 * package itself uses the bare name, every other row uses a subpath
 * (`pkg/tool`, `pkg/skill`, `pkg/auto`). The implementing module is whichever
 * `exports` entry owns that subpath, including a single `*` wildcard pattern.
 * This is a pure lookup on the parsed manifest; unresolved subpaths return
 * undefined and the Host falls back to a conventional file probe.
 *
 * @param exportsField - the parsed `exports` object (or anything).
 * @param subpath - `.` for the package root, otherwise `./tool`, `./a/b`.
 * @returns a package-relative file path, or undefined.
 */
export function resolveSubpathExport(exportsField, subpath) {
  if (typeof subpath !== 'string' || subpath === '') return undefined
  if (typeof exportsField === 'string') return subpath === '.' ? exportsField : undefined
  if (exportsField === null || typeof exportsField !== 'object' || Array.isArray(exportsField)) return undefined
  if (subpath === '.') return resolveExport(exportsField['.'])
  const direct = exportsField[subpath]
  if (direct !== undefined) return resolveExport(direct)
  // One wildcard pattern, as npm packages and DSH bundles both use:
  // `"./*": "./lib/*.js"` makes `./tool` resolve to `./lib/tool.js`.
  for (const [key, value] of Object.entries(exportsField)) {
    const star = key.indexOf('*')
    if (star < 0) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
    if (subpath.length < prefix.length + suffix.length) continue
    const middle = subpath.slice(prefix.length, subpath.length - suffix.length)
    const target = resolveExport(value)
    if (typeof target === 'string') return target.replace(/\*/g, middle)
  }
  return undefined
}

/** Strip inline YAML comments and matching quotes from one scalar. */
function patchScalar(raw) {
  let value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') return ''
  const comment = value.search(/\s#/)
  if (comment >= 0) value = value.slice(0, comment).trim()
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) value = value.slice(1, -1)
  }
  return value
}

/**
 * Extract this package's Loader rows from its own bundle patch.
 *
 * A DSH bundle manifest points `dsh.bundle.patch` at a Loader patch whose
 * `insert:` list names every row it contributes. Only the package's own rows
 * matter here, and rows are keyed by module specifier: `pkg` for the package
 * itself, `pkg/tool` for a subpath row. The main entry (`exports['.']`) is often
 * a thin composition root that registers nothing, while the real capabilities
 * live in the subpath modules — the exact shape that made a design workbench
 * look like it had no tools.
 *
 * The parser is deliberately line/indent based, not a YAML implementation:
 * patches are hand-written lists of scalars, and nested `config:` blocks (an
 * agent preset row's `plugins:` list, for example) must NOT be mistaken for
 * top-level rows. It only accepts scalars at the row's own indentation, so a
 * nested row is ignored.
 *
 * @param patchText - the patch file text (anything else yields no rows).
 * @param packageName - the package whose rows to keep.
 * @returns `[{ name, subpath, disabled }]` in document order, deduplicated.
 */
export function parseBundlePatchEntries(patchText, packageName) {
  if (typeof patchText !== 'string' || patchText === '') return []
  if (typeof packageName !== 'string' || packageName === '') return []
  const prefix = `${packageName}/`
  const rows = []
  const seen = new Set()
  let insertIndent = -1
  let rowIndent = -1
  let row

  const finishRow = () => {
    if (row === undefined) return
    const candidate = row.name
    if (typeof candidate === 'string' && candidate !== '' && (candidate === packageName || candidate.startsWith(prefix))) {
      if (!seen.has(candidate)) {
        seen.add(candidate)
        rows.push({
          name: candidate,
          subpath: candidate === packageName ? '.' : `./${candidate.slice(prefix.length)}`,
          disabled: row.disabled,
        })
      }
    }
    row = undefined
  }

  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, '  ')
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const indent = line.length - line.trimStart().length
    const text = line.trim()
    if (insertIndent < 0) {
      if (/^-\s*insert\s*:\s*(?:#.*)?$/.test(text)) insertIndent = indent
      continue
    }
    if (indent <= insertIndent) {
      // A new top-level patch item ends this insert block (another `insert:` or
      // an `id:` override); a nested list can never reach this branch.
      finishRow()
      rowIndent = -1
      if (/^-\s*insert\s*:\s*(?:#.*)?$/.test(text)) {
        insertIndent = indent
        continue
      }
      insertIndent = -1
      continue
    }
    if (text.startsWith('-')) {
      // A list item at the block's row indentation starts a row; a deeper list
      // belongs to the previous row's `config:` and is ignored.
      if (rowIndent >= 0 && indent > rowIndent) continue
      finishRow()
      rowIndent = indent
      row = { name: undefined, disabled: false }
      const inline = text.slice(1).trim()
      const field = inline.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
      if (field !== null) {
        if (field[1] === 'name') row.name = patchScalar(field[2])
        else if (field[1] === 'disabled') row.disabled = patchScalar(field[2]) === 'true'
      }
      continue
    }
    // A scalar field of the current row: `name:` / `disabled:`. Fields of a
    // nested `config:` sit deeper than the row's own indentation and are
    // skipped, so a preset's plugin list cannot masquerade as inserted rows.
    if (row === undefined || indent !== rowIndent + 2) continue
    const field = text.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
    if (field === null) continue
    if (field[1] === 'name') row.name = patchScalar(field[2])
    else if (field[1] === 'disabled') row.disabled = patchScalar(field[2]) === 'true'
  }
  finishRow()
  return rows
}

/**
 * Remove comments and string/template literals from JavaScript source.
 *
 * Evidence must come from code that actually runs. A commented-out
 * `ctx.tools.register(...)` or a doc string that mentions the API must not turn
 * a UI plugin into a targeted one. The scan is a small state machine rather than
 * one regex because `//` inside a URL string, `/*` inside a template literal and
 * escaped quotes all have to stay harmless.
 *
 * Template literals are treated as strings, including `${...}` expressions; a
 * registration call hidden inside an interpolation is rare enough to miss, and
 * erring toward "no evidence" is the safer direction.
 * @param source - JavaScript source text.
 * @returns the same text with comments and literals replaced by spaces, so
 * offsets and newlines stay stable for line-based reasoning.
 */
export function stripNonCode(source) {
  const text = typeof source === 'string' ? source : ''
  if (text === '') return ''
  let out = ''
  let state = 'code'
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const next = text[index + 1]
    if (state === 'code') {
      if (char === '/' && next === '/') {
        state = 'line'
        out += '  '
        index += 1
        continue
      }
      if (char === '/' && next === '*') {
        state = 'block'
        out += '  '
        index += 1
        continue
      }
      if (char === "'") {
        state = 'single'
        out += ' '
        continue
      }
      if (char === '"') {
        state = 'double'
        out += ' '
        continue
      }
      if (char === '`') {
        state = 'template'
        out += ' '
        continue
      }
      out += char
      continue
    }
    if (state === 'line') {
      if (char === '\n') {
        state = 'code'
        out += '\n'
      } else {
        out += ' '
      }
      continue
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'code'
        out += '  '
        index += 1
      } else {
        out += char === '\n' ? '\n' : ' '
      }
      continue
    }
    // Inside one of the three string forms.
    if (char === '\\') {
      out += '  '
      index += 1
      continue
    }
    const close = state === 'single' ? "'" : state === 'double' ? '"' : '`'
    if (char === close) {
      state = 'code'
      out += ' '
      continue
    }
    out += char === '\n' ? '\n' : ' '
  }
  return out
}

/**
 * Whether a match at `index` sits inside a comment.
 *
 * Tool names and name prefixes are string literals, so a scanner CANNOT run
 * over `stripNonCode` output — that would erase the very evidence it wants.
 * It must read raw source instead, and then prose is the danger: this module's
 * own doc comments quote registration examples and template-built names, and a
 * followed sibling module would hand those quotes to the package as its own
 * tools. A full JS tokenizer is overkill for a display hint, so every match is
 * filtered by the surrounding line and the nearest block-comment delimiters.
 * A false "in a comment" costs one candidate; a false "in code" could claim
 * another plugin's tools, so the heuristics lean toward the former.
 * @param source - raw source text.
 * @param index - match offset.
 * @returns whether the offset belongs to a line or block comment.
 */
function inComment(source, index) {
  const text = typeof source === 'string' ? source : ''
  if (typeof index !== 'number' || index < 0 || index > text.length) return false
  const lineStart = text.lastIndexOf('\n', Math.max(0, index - 1)) + 1
  const head = text.slice(lineStart, index).trimStart()
  if (head.startsWith('//') || head.startsWith('*') || head.startsWith('/*')) return true
  // A trailing `// …` on the same line comments out everything after it.
  if (head.lastIndexOf('//') >= 0) return true
  const before = text.slice(0, index)
  return before.lastIndexOf('/*') > before.lastIndexOf('*/')
}

/**
 * Registration markers worth counting in a Host module's source.
 *
 * The patterns are loose about receivers because vendor code is minified
 * (`e.inject(['systemPrompt'], e => { const n = e.systemPrompt; n.section(...) })`),
 * but they run over code with comments and string literals stripped. Counting
 * `systemPrompt` references covers that minified shape; a function DEFINITION
 * named `registerSkill` is deliberately not a marker, because it proves nothing.
 */
const MARKER_PATTERNS = Object.freeze({
  tools: /(?:ctx\s*\.\s*tools\s*\.\s*register|tools\s*\.\s*register)\s*\(/g,
  skills: /(?:ctx\s*\.\s*skills\s*\.\s*register|skills\s*\.\s*register)\s*\(/g,
  prompt: /(?:ctx\s*\.\s*systemPrompt\s*\.\s*(?:section|context|tools|variable)|systemPrompt\s*\.\s*(?:section|context|tools|variable))\s*\(/g,
  commands: /(?:ctx\s*\.\s*commands\s*\.\s*register|commands\s*\.\s*register)\s*\(/g,
  services: /(?:ctx\s*\.\s*(?:provide|set)\s*\(|super\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*['"][\w.:-]+['"]\s*\))/g,
  providers: /(?:registerProvider|registerProviderRoutes|registerAdapter|registerRoute|registerSearchProvider|registerFetchProvider|registerBackend|registerFlow)\s*\(/g,
})

/**
 * A `systemPrompt` property access, used when the minified call shape defeats
 * the pattern above.
 *
 * Deliberately narrower than a bare word match: this module's own source (and
 * other classification/helper code) contains regex literals such as
 * `/\bsystemPrompt\b/`, which are code after `stripNonCode` but would otherwise
 * count as proof that the package writes the system prompt. Requiring a
 * property access (`.section`, `[key]`) keeps regex literals and plain prose
 * out; the canonical call shape and the `inject(['systemPrompt'])` declaration
 * remain the primary evidence.
 */
const PROMPT_REF = /\bsystemPrompt\s*(?:\.|\[)/g

/**
 * The exact `inject([`systemPrompt`])` declaration minified bundles use.
 *
 * String literals are stripped before the code scan (so prose cannot fake
 * evidence), but this one string is the whole proof that a package touches the
 * system prompt: `dsh-context` writes `e.inject([\`systemPrompt\`], …)` and then
 * calls `n.section(...)` on the resolved service. The match is still filtered
 * against comments: documentation that quotes the declaration (including this
 * module's own comment) must not count.
 */
const PROMPT_INJECT = /\[\s*["'`]systemPrompt["'`]\s*\]/g

/**
 * Whether one raw module carries a real (non-comment) `inject(['systemPrompt'])`
 * declaration. Global regexes must be iterated, not probed with `.test`, or the
 * previous module's match would leave `lastIndex` behind.
 * @param raw - raw Host module source.
 * @returns whether a non-comment inject declaration exists.
 */
function hasPromptInject(raw) {
  for (const match of raw.matchAll(PROMPT_INJECT)) {
    if (!inComment(raw, match.index)) return true
  }
  return false
}

/**
 * Count the capability registrations in one Host module's source.
 *
 * `source` may be a single file's text or an array of module texts. Each module
 * is stripped and scanned INDEPENDENTLY: a bundle's modules are written by
 * different authors and the lightweight stripper can end one file in a
 * non-code state (a regex literal or an unusual template), which would
 * otherwise swallow every module appended after it. A marker in any module
 * counts; the array form exists exactly so subpath rows are not lost.
 *
 * @param source - file text or array of module texts; anything else counts as zero evidence.
 * @returns one count per marker family; unknown text yields all zeros.
 */
export function scanSourceMarkers(source) {
  const sources = Array.isArray(source) ? source : [source]
  const counts = { tools: 0, skills: 0, prompt: 0, commands: 0, services: 0, providers: 0 }
  let promptByReference = false
  for (const item of sources) {
    const rawText = typeof item === 'string' ? item : ''
    const text = stripNonCode(rawText)
    if (text === '') continue
    for (const [key, pattern] of Object.entries(MARKER_PATTERNS)) {
      pattern.lastIndex = 0
      counts[key] += (text.match(pattern) ?? []).length
    }
    PROMPT_REF.lastIndex = 0
    const referenced = (text.match(PROMPT_REF) ?? []).length > 0
    if ((referenced || hasPromptInject(rawText)) && counts.prompt === 0) promptByReference = true
  }
  if (counts.prompt === 0 && promptByReference) counts.prompt = 1
  return counts
}

/**
 * Startup/visual wording collected from manifest-level text only.
 *
 * Deliberately narrow: `boot`, `launch` and `启动` alone describe ordinary
 * dashboards and restart notices ("Boot-time compatibility dashboard",
 * "Launch and manage sessions", "重启后生效"), so only visual startup phrases
 * count. The canonical once plugin, `dsh-boot-animation`, hits
 * `boot-animation`, `启动` + `加载动画` and `启动画面`.
 */
const BOOT_HINT = /(?:^|[^a-z])(?:boot[- ]?(?:animation|screen|splash)|splash(?:[- ]screen)?|startup[- ]screen|loading screen|opening screen)(?:[^a-z]|$)|启动动画|启动画面|开机动画|开屏|加载动画|载入动画/i

/**
 * Collect the manifest-level evidence that a plugin exists only for startup.
 *
 * Only name, title, description and keywords are consulted: those are authored
 * by the package owner, unlike raw source text. Equal values are deduplicated,
 * so a package whose title falls back to its name does not count as two
 * independent facts.
 * @param facts - classification facts.
 * @returns one string per distinct evidence source, e.g. `["名称", "描述"]`.
 */
export function bootHints(facts) {
  const fields = facts ?? {}
  const evidence = []
  const seen = new Set()
  const add = (label, value) => {
    if (!hasBootWording(value)) return
    const key = String(value).trim()
    if (seen.has(key)) return
    seen.add(key)
    evidence.push(label)
  }
  add('名称', fields.name)
  add('标题', fields.title)
  add('描述', fields.description)
  if (stringList(fields.keywords).some((keyword) => BOOT_HINT.test(keyword))) evidence.push('关键词')
  return evidence
}

/** Whether one text value carries startup wording. */
function hasBootWording(value) {
  return typeof value === 'string' && value.trim() !== '' && BOOT_HINT.test(value)
}

/** Coerce a marker count to a non-negative integer. */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** Round a confidence into two decimals for stable display and tests. */
function round(value) {
  return Math.round(Math.min(0.99, Math.max(0.05, value)) * 100) / 100
}

/**
 * Decide one plugin's kind from its evidence.
 *
 * Order matters and is the whole design: agent capability wins over startup
 * wording, startup wording wins over "it has a UI", and a UI wins over silence.
 * Each result carries the reasons that produced it, because the drawers show
 * those reasons verbatim — a classification the user cannot audit is worse than
 * no classification at all.
 * @param facts - gathered evidence (see `gatherFacts` in the Host half).
 * @returns `{ kind, confidence, reasons, overridden: false, evidence }`.
 */
export function classify(facts) {
  const value = facts !== null && typeof facts === 'object' ? facts : {}
  const tools = count(value.agentTools)
  const skills = count(value.agentSkills)
  const prompt = count(value.prompt)
  const commands = count(value.commands)
  const services = count(value.services)
  const providers = count(value.providers)
  const hasClient = value.hasClient === true || value.inClientGraph === true
  const boot = bootHints(value)
  const reasons = []
  const evidence = {
    tools,
    skills,
    prompt,
    commands,
    services,
    providers,
    hasClient,
    hasBundle: value.hasBundle === true,
    inClientGraph: value.inClientGraph === true,
    hostSourceAvailable: value.hostSourceAvailable === true,
    bootHints: boot,
  }

  if (tools > 0 || skills > 0) {
    const parts = []
    if (tools > 0) parts.push(`${tools} 处工具注册调用`)
    if (skills > 0) parts.push(`${skills} 处 skill 注册调用`)
    reasons.push(`Host 源码里有 ${parts.join(' + ')}，会改变 agent 的能力`)
    if (hasClient) reasons.push('同时带客户端 UI，属于「既改 agent 能力又改界面」的典型针对性插件')
    else reasons.push('只影响 agent 侧，没有可供用户直接操作的界面')
    return {
      kind: 'targeted',
      confidence: round(tools > 0 && skills > 0 ? 0.95 : tools > 0 ? 0.9 : 0.85),
      reasons,
      overridden: false,
      evidence,
    }
  }

  // A plugin that also provides services or commands is a persistent feature,
  // not a splash screen; startup wording alone must not outrank that evidence.
  if (boot.length > 0 && services === 0 && providers === 0 && commands === 0) {
    reasons.push(`${boot.join('、')} 命中启动/开屏用语`)
    if (hasClient) reasons.push('客户端只负责启动画面一类的瞬时表现，没有常驻入口')
    if (value.hasBundle === true) reasons.push('由 bundle patch 在启动时插入，运行期没有需要管理的状态')
    reasons.push('没有注册工具/skill，用户与 agent 都不需要在运行期再碰它')
    return {
      kind: 'once',
      confidence: round(0.55 + 0.15 * Math.min(3, boot.length) + (hasClient ? 0.05 : 0)),
      reasons,
      overridden: false,
      evidence,
    }
  }

  if (hasClient) {
    reasons.push('声明了客户端模块或已出现在 clientModules 启动图里，用户有界面可用')
    reasons.push('没有注册工具/skill，安装/卸载不会改变 agent 能力')
    if (prompt > 0) reasons.push(`另改写了系统提示 ${prompt} 处（按需求口径仍归全域，请留意）`)
    if (commands > 0) reasons.push(`注册了 ${commands} 个斜杠命令（面向用户，不算 agent 能力）`)
    return { kind: 'global', confidence: 0.8, reasons, overridden: false, evidence }
  }

  if (services > 0 || providers > 0) {
    reasons.push('只注册 Host 服务/Provider，为用户侧能力（模型路由、设置等）供能')
    reasons.push('没有客户端入口，也没有工具/skill：无法归属到单个会话')
    return { kind: 'global', confidence: 0.55, reasons, overridden: false, evidence }
  }

  if (commands > 0) {
    reasons.push(`只注册了 ${commands} 个斜杠命令，由用户主动触发`)
    reasons.push('没有工具/skill，也没有客户端界面')
    return { kind: 'global', confidence: 0.5, reasons, overridden: false, evidence }
  }

  if (prompt > 0) {
    reasons.push(`改写了系统提示 ${prompt} 处，属于影响模型行为的常驻配置`)
    reasons.push('没有工具/skill，也没有客户端界面：按需求口径归全域，请人工确认')
    return { kind: 'global', confidence: 0.5, reasons, overridden: false, evidence }
  }

  if (value.hasBundle === true) {
    reasons.push('以 bundle 形式安装，但没有识别出 UI / 工具 / 服务 / 启动用语')
    reasons.push('证据不足，先归全域并由插件页管理，可用覆盖纠正')
    return { kind: 'global', confidence: 0.45, reasons, overridden: false, evidence }
  }

  reasons.push('没有客户端入口，也没有注册任何工具/skill/服务')
  reasons.push('推断为启动时执行一次的后台插件，可信度低，可用覆盖改写')
  return { kind: 'once', confidence: 0.35, reasons, overridden: false, evidence }
}

/**
 * Extract the tool names a Host module registers, from the tool-registration
 * call sites.
 *
 * This is what makes a per-session switch real: hiding an agent's tools needs
 * the exact global tool names (`ctx.tools.restrict({deny: [...]})` refuses
 * unknown names). A tool name is a string literal in the registration call, so
 * the scan runs over RAW source — but only after `stripNonCode` proves a real
 * `tools.register(` call exists, otherwise a doc string or a comment that
 * mentions the API would fabricate names. The capture is deliberately narrow:
 * the name has to sit inside the object passed to `tools.register(` (possibly
 * wrapped in `defineTool(`), or in a `defineTool({ name: ... })` definition in a
 * module that registers tools.
 *
 * Candidates are NOT proof by themselves: the Host cross-checks them against
 * `ctx.tools.definitions()` before a switch is allowed to claim it can hide
 * anything. A plugin whose names come from a variable it cannot resolve simply
 * yields no candidate, and its switch says the mapping failed.
 *
 * @param source - raw Host module source text (comments and imports included),
 *   or an array of module texts for one bundle.
 * @returns distinct tool-name candidates in source order.
 */
export function scanToolNames(source) {
  const sources = Array.isArray(source) ? source : [source]
  const raws = sources.filter((item) => typeof item === 'string' && item !== '')
  if (raws.length === 0) return []
  // The proof of "this package registers tools" may live in one bundle row while
  // the name literals live in the main entry (design workbenches do exactly
  // this), so the proof is checked across every module and the literals are
  // extracted from each module independently.
  const provesRegistration = raws.some((raw) => /(?:ctx\s*\.\s*tools|tools)\s*\.\s*register\s*\(/.test(stripNonCode(raw)))
  if (!provesRegistration) return []
  // Literals are read from raw source (comments removed only at the match
  // level), because comments in a followed sibling would otherwise hand this
  // package the names another plugin's documentation quotes.
  const names = []
  const add = (name, index, raw) => {
    if (typeof name !== 'string' || name === '') return
    if (!/^[A-Za-z0-9_.-]{1,120}$/.test(name)) return
    if (inComment(raw, index)) return
    if (!names.includes(name)) names.push(name)
  }
  for (const raw of raws) {
    // `ctx.tools.register({ name: 'x' })`, `ctx.tools.register(defineTool({ name: 'x' }))`
    // and minified `register({name:"x"` all land here. The bounded bridge may not
    // cross a closing brace: the name is the first field of the definition object.
    const registerName = /(?:ctx\s*\.\s*tools|tools)\s*\.\s*register\s*\(\s*(?:defineTool\s*\(\s*)?\{[^}]{0,800}?name\s*:\s*['"`]([A-Za-z0-9_.-]{1,120})['"`]/g
    for (const match of raw.matchAll(registerName)) add(match[1], match.index, raw)
    // A definition hoisted above the call: `const shot = defineTool({ name: 'screenshot', … })`,
    // later passed to `tools.register(shot)`.
    const definedName = /defineTool\s*\(\s*\{[^}]{0,800}?name\s*:\s*['"`]([A-Za-z0-9_.-]{1,120})['"`]/g
    for (const match of raw.matchAll(definedName)) add(match[1], match.index, raw)
    // A definition module can be imported instead of inlined: the registration
    // call lives in `tool.js` while the names are object fields in `index.js`.
    // Every `name` literal becomes a candidate here; `mapRowTools` then keeps
    // only the names the live registry actually has, so a stray literal can only
    // produce a candidate, never a claim on another package's tool.
    const anyDefinitionName = /\bname\s*:\s*['"`]([A-Za-z0-9_.-]{1,120})['"`]/g
    for (const match of raw.matchAll(anyDefinitionName)) add(match[1], match.index, raw)
  }
  return names
}

/**
 * Extract tool-name PREFIXES declared through a template literal.
 *
 * Some plugins build every tool name at run time, e.g.
 * `` const publicName = `cua_driver_native__${tool.name}` ``. The exact names
 * cannot be read statically, but the literal prefix can: matching it against
 * `ctx.tools.definitions()` yields the real names without guessing. Like
 * `scanToolNames`, this only answers after the source proves it registers
 * tools; a candidate prefix is always cross-checked against the live registry.
 *
 * @param source - raw Host module source text (comments and imports included),
 *   or an array of module texts for one bundle.
 * @returns distinct literal prefixes in source order.
 */
export function scanToolPrefixes(source) {
  const sources = Array.isArray(source) ? source : [source]
  const raws = sources.filter((item) => typeof item === 'string' && item !== '')
  if (raws.length === 0) return []
  if (!raws.some((raw) => /(?:ctx\s*\.\s*tools|tools)\s*\.\s*register\s*\(/.test(stripNonCode(raw)))) return []
  const prefixes = []
  for (const raw of raws) {
    for (const match of raw.matchAll(/`([A-Za-z0-9_.-]{2,60})\$\{/g)) {
      if (inComment(raw, match.index)) continue
      const prefix = match[1]
      if (!prefixes.includes(prefix)) prefixes.push(prefix)
    }
  }
  return prefixes
}

/**
 * Extract the `section` / `context` names a Host module registers on the
 * system prompt.
 *
 * The names are string literals in the registration call, so the scan runs over
 * RAW source — but only after `stripNonCode` proves the module really touches
 * the system prompt (`systemPrompt.section(...)` or an `inject(['systemPrompt'])`
 * declaration). That proof keeps prose in a README-like comment from minting
 * names. Vendor code is minified and often aliases the service
 * (`e.inject(['systemPrompt'], e => { const n = e.systemPrompt; n.section(...) })`),
 * so a module that proved the injection may also contribute names through a
 * bare `.section({ name: '…' })` / `.context({ name: '…' })` call.
 *
 * Names are presentation-only evidence: they never decide enablement. A plugin
 * whose names are computed at run time simply yields fewer names, and the UI
 * falls back to the contribution count.
 *
 * @param source - raw Host module source text, or an array of module texts for
 *   one bundle.
 * @returns `{ sections, contexts }` distinct names in source order.
 */
export function scanPromptNames(source) {
  const sources = Array.isArray(source) ? source : [source]
  const raws = sources.filter((item) => typeof item === 'string' && item !== '')
  if (raws.length === 0) return { sections: [], contexts: [] }
  const sections = []
  const contexts = []
  const add = (kind, name, raw, index) => {
    if (typeof name !== 'string') return
    const trimmed = name.trim()
    if (trimmed === '' || trimmed.length > 120) return
    if (inComment(raw, index)) return
    const list = kind === 'context' ? contexts : sections
    if (!list.includes(trimmed)) list.push(trimmed)
  }
  for (const raw of raws) {
    const code = stripNonCode(raw)
    if (code === '') continue
    MARKER_PATTERNS.prompt.lastIndex = 0
    const direct = MARKER_PATTERNS.prompt.test(code) || hasPromptInject(raw)
    if (!direct) continue
    // The canonical call shape names the service explicitly. The bounded
    // bridge stays inside one object literal: `name` is the first field.
    const explicit = /(?:ctx\s*\.\s*)?systemPrompt\s*\.\s*(section|context)\s*\(\s*\{[^}]{0,800}?name\s*:\s*['"`]([^'"`\r\n]{1,120})['"`]/g
    for (const match of raw.matchAll(explicit)) add(match[1], match[2], raw, match.index)
    // Minified aliases: the module proved the systemPrompt dependency, so a
    // bare `.section({name})` / `.context({name})` literal belongs to it.
    const aliased = /\.\s*(section|context)\s*\(\s*\{[^}]{0,800}?name\s*:\s*['"`]([^'"`\r\n]{1,120})['"`]/g
    for (const match of raw.matchAll(aliased)) add(match[1], match[2], raw, match.index)
  }
  return { sections, contexts }
}

/**
 * Classify one `text:` expression as statically empty, statically non-empty, or
 * dynamic. Used only as a fallback hint: the Host checks the runtime assembly
 * before treating a plugin as a real prompt source.
 * @param expression - source text starting at the `text:` value.
 * @returns `empty` / `nonEmpty` / `dynamic`.
 */
function promptTextKind(expression) {
  let rest = String(expression ?? '').trimStart()
  const arrow = rest.startsWith('(')
    ? (() => {
      const close = rest.indexOf(')')
      if (close < 0) return undefined
      const after = rest.slice(close + 1).trimStart()
      return after.startsWith('=>') ? after.slice(2).trimStart() : undefined
    })()
    : (() => {
      const match = /^[A-Za-z_$][\w$]*\s*=>\s*/.exec(rest)
      if (match !== null) return rest.slice(match[0].length).trimStart()
      if (rest.startsWith('function')) {
        const brace = rest.indexOf('{')
        return brace < 0 ? undefined : rest.slice(brace + 1).trimStart()
      }
      return undefined
    })()
  if (arrow !== undefined) rest = arrow
  if (rest.startsWith('{')) {
    const returned = /\breturn\s+([\s\S]*?)(?:;|\n|\})/.exec(rest)
    return returned === null ? 'dynamic' : promptTextKind(returned[1])
  }
  if (rest.startsWith("'") || rest.startsWith('"')) {
    let value = ''
    for (let index = 1; index < rest.length; index += 1) {
      const char = rest[index]
      if (char === '\\') {
        value += rest[index + 1] ?? ''
        index += 1
        continue
      }
      if (char === rest[0]) break
      value += char
    }
    return value.trim() === '' ? 'empty' : 'nonEmpty'
  }
  if (rest.startsWith('`')) {
    const end = rest.indexOf('`', 1)
    const body = end < 0 ? rest.slice(1) : rest.slice(1, end)
    if (body.includes('${')) return 'dynamic'
    return body.trim() === '' ? 'empty' : 'nonEmpty'
  }
  return 'dynamic'
}

/**
 * Collect static `text:` evidence from prompt registration sites.
 *
 * This answers "does the source PROVE any non-empty prompt text?", which is the
 * missing half of `scanPromptNames`. A plugin such as dsh-context registers
 * `prompt-prefix` / `prompt-suffix` sections whose text is
 * `jd(Ad(config.promptPrefix))` with an empty default: the registration exists,
 * but the actual contribution is an empty string. The Host therefore combines
 * this static hint with the live `systemPrompt.assemble()` result; only a
 * non-empty assembled text (or a statically non-empty literal when assembly is
 * unavailable) makes a plugin a real prompt source.
 *
 * Dynamic expressions are counted as `dynamic` and never prove a contribution
 * by themselves: they become "possible source" UI hints only.
 *
 * @param source - raw Host module source text, or an array of module texts.
 * @returns `{ sites, empty, nonEmpty, dynamic }` counts.
 */
export function scanPromptTextEvidence(source) {
  const sources = Array.isArray(source) ? source : [source]
  const raws = sources.filter((item) => typeof item === 'string' && item !== '')
  const result = { sites: 0, empty: 0, nonEmpty: 0, dynamic: 0 }
  if (raws.length === 0) return result
  for (const raw of raws) {
    const code = stripNonCode(raw)
    if (code === '') continue
    MARKER_PATTERNS.prompt.lastIndex = 0
    if (!MARKER_PATTERNS.prompt.test(code) && !hasPromptInject(raw)) continue
    const sites = new Set()
    // Explicit `systemPrompt.section/context({ ... })` and the minified alias
    // `.section/.context({ ... })` in a module that proved the service.
    const sitePattern = /(?:systemPrompt\s*\.\s*|\.\s*)(section|context)\s*\(\s*\{/g
    for (const match of raw.matchAll(sitePattern)) {
      if (sites.has(match.index) || inComment(raw, match.index)) continue
      sites.add(match.index)
      result.sites += 1
      const window = raw.slice(match.index, match.index + 1600)
      const textField = /\btext\s*:\s*/.exec(window)
      if (textField === null) {
        result.dynamic += 1
        continue
      }
      const kind = promptTextKind(window.slice(textField.index + textField[0].length))
      result[kind] += 1
    }
  }
  return result
}

/**
 * Apply a user override on top of an automatic result.
 *
 * `result` MUST be the automatic verdict: clearing an override (undefined kind)
 * cannot reverse an already-overridden result, because the original confidence
 * and reasons are no longer recoverable. The Host always passes a fresh
 * `classify(...)` result here, and tests do the same.
 * @param result - output of `classify`.
 * @param overrideKind - `once` / `global` / `targeted`, or empty to clear.
 * @returns the effective result; confidence is 1 only for a real override.
 */
export function applyOverride(result, overrideKind) {
  const kind = kindOf(overrideKind)
  const base = result !== null && typeof result === 'object' ? result : classify({})
  if (kind === undefined) return { ...base, overridden: false }
  const original = KIND_META[kindOf(base.kind) ?? 'global'].label
  return {
    ...base,
    kind,
    confidence: 1,
    overridden: true,
    reasons: [
      `已手动指定为「${KIND_META[kind].label}」（自动判定原为「${original}」${Math.round((base.confidence ?? 0) * 100)}%）`,
      ...(Array.isArray(base.reasons) ? base.reasons : []),
    ],
  }
}

/** Stable order inside one drawer: most confident first, then by name. */
function byConfidence(a, b) {
  const left = typeof a?.confidence === 'number' ? a.confidence : 0
  const right = typeof b?.confidence === 'number' ? b.confidence : 0
  if (right !== left) return right - left
  return String(a?.name ?? '').localeCompare(String(b?.name ?? ''))
}

/**
 * Split rows into the three drawers, sorted for display.
 * @param rows - flat rows with a `kind` and `confidence`.
 * @returns `{ once, global, targeted }`, each a fresh array.
 */
export function groupRows(rows) {
  const drawers = { once: [], global: [], targeted: [] }
  for (const row of Array.isArray(rows) ? rows : []) {
    const kind = kindOf(row?.kind) ?? 'global'
    drawers[kind].push(row)
  }
  for (const kind of KINDS) drawers[kind].sort(byConfidence)
  return drawers
}

/**
 * Counts for drawer headers and the panel summary.
 *
 * An unrecognized kind is counted in `global`, exactly where `groupRows` files
 * it, so header counts and the summary can never disagree.
 * @param rows - flat rows.
 * @returns totals plus disabled/overridden counts.
 */
export function summarize(rows) {
  const list = Array.isArray(rows) ? rows : []
  const summary = { total: list.length, once: 0, global: 0, targeted: 0, disabled: 0, overridden: 0 }
  for (const row of list) {
    const kind = kindOf(row?.kind) ?? 'global'
    summary[kind] += 1
    if (row?.enabled === false) summary.disabled += 1
    if (row?.overridden === true) summary.overridden += 1
  }
  return summary
}

/**
 * Choose the entry a single switch should toggle.
 *
 * Most packages own exactly one Loader row. When a package owns several, the
 * first enabled row (else the first row) is the representative one, and the UI
 * lists every row separately underneath.
 * @param entries - `[{ entryId, enabled }]`.
 * @returns the representative entry, or undefined.
 */
export function primaryEntry(entries) {
  const list = Array.isArray(entries) ? entries.filter((entry) => typeof entry?.entryId === 'string') : []
  if (list.length === 0) return undefined
  return list.find((entry) => entry.enabled === true) ?? list[0]
}

/**
 * Validate and normalize a per-session plugin assignment list.
 * @param value - stored value, possibly corrupt.
 * @param known - a predicate or a Set of currently installed package names.
 * @returns a sorted, de-duplicated array of known names.
 */
export function normalizeAssignment(value, known) {
  const lookup = typeof known === 'function'
    ? known
    : known !== null && typeof known === 'object' && typeof known.has === 'function'
      ? (name) => known.has(name)
      : () => true
  const names = []
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string' || item === '') continue
    if (lookup(item) !== true) continue
    if (!names.includes(item)) names.push(item)
  }
  names.sort()
  return names
}
