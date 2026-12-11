/**
 * dsh-plugin-doctor — boot-time compatibility check for installed DSH plugins.
 *
 * The problem this exists for: DSH ships, plugins lag. A plugin declares the kernel
 * surface it was built against (`engines.dsh`, `peerDependencies`), and when the host
 * moves past that the plugin does not fail loudly — it just stops being able to
 * register what it used to, or a dependency it expected is gone. The user sees "some
 * feature quietly does nothing".
 *
 * So the doctor does not guess whether a plugin "still works". It compares DECLARED
 * requirements against what is actually installed, which is a question with a definite
 * answer:
 *
 *   engines.dsh            → running DSH version out of range         = incompatible
 *   peerDependencies       → a required package is not installed      = dependency-missing
 *                          → installed version out of range           = needs-update
 *
 * Everything else is `ok`. That is deliberately conservative: a plugin with no declared
 * requirement is reported as ok rather than as a guess.
 *
 * The scan runs synchronously once on load — that is the "every DSH start" requirement,
 * and doing it synchronously means the first page render already carries the result —
 * and again whenever the profile's plugin set may have changed. `plugin_health` reads
 * the cached report or forces a fresh one.
 *
 * Two output surfaces, one computed value:
 *   - the `plugin_health` tool (model-facing text/report);
 *   - a `globalThis.__DSH_PLUGIN_DOCTOR__` payload injected into every served Web page
 *     through `webserver/index-inject`, which the Client half paints as a red dot on
 *     the sidebar's Plugins entry. No RPC surface, no polling, no extra Host service.
 *
 * @module dsh-plugin-doctor
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve as resolveAbsolute } from 'node:path'

export const name = 'plugin-doctor'

/** `tools` registers the report tool; nothing else is required. */
export const inject = ['tools']

/**
 * Name of the page global the Client half reads. Kept in sync with `client.js`.
 * @type {string}
 */
export const CLIENT_GLOBAL = '__DSH_PLUGIN_DOCTOR__'

/** Payload revision; the Client half ignores a payload it does not understand. */
export const CLIENT_PAYLOAD_VERSION = 1

/**
 * Precedence when several declarations fail at once: the worst entry sets the status.
 * `incompatible` (the kernel itself moved) outranks a missing dependency (the plugin
 * cannot load at all) outranks plain version drift (it loads, but against something
 * it was not built for).
 */
export const STATUS_PRECEDENCE = ['incompatible', 'dependency-missing', 'needs-update']

/** Severity rank of a status; lower is worse. */
const STATUS_RANK = { incompatible: 0, 'dependency-missing': 1, 'needs-update': 2, ok: 3 }

// ----------------------------------------------------------------------------- semver

/**
 * Strict `1.2.3[-rc.4][+build]` parse.
 * @param value - a version string, or a parsed version (returned unchanged).
 * @returns the parsed version, or undefined when the text is not a version.
 */
export function parseVersion(value) {
  if (value !== null && typeof value === 'object' && typeof value.major === 'number') return value
  if (typeof value !== 'string') return undefined
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? undefined : match[4].split('.'),
  }
}

/** Order the release triple only. */
function compareRelease(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  return 0
}

/**
 * Full semver precedence: release triple first, then prerelease identifiers.
 * @returns -1 / 0 / 1 as `left` sorts below / equal to / above `right`.
 */
export function compareVersions(left, right) {
  const release = compareRelease(left, right)
  if (release !== 0) return release
  if (left.prerelease === undefined && right.prerelease === undefined) return 0
  // A prerelease sorts below the release it precedes.
  if (left.prerelease === undefined) return 1
  if (right.prerelease === undefined) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const numericA = /^\d+$/.test(a)
    const numericB = /^\d+$/.test(b)
    if (numericA && numericB) {
      if (Number(a) !== Number(b)) return Number(a) < Number(b) ? -1 : 1
      continue
    }
    if (numericA !== numericB) return numericA ? -1 : 1
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

/**
 * Parse one side of a range. A missing or `x`/`*` field is a wildcard, so `1.2`
 * means `1.2.x` and `1` means `1.x`, which is how npm reads a bare partial version.
 * @returns `{ any, version, wildcardAt }` (wildcardAt 0..2 when a field is open, 3 when
 * the text names a full release), or undefined when the text is not a version at all.
 */
function parseBound(text) {
  const raw = text.trim().replace(/^v/, '')
  if (raw === '' || raw === '*' || raw === 'x' || raw === 'X') return { any: true }
  const match = /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw)
  if (match === null) return undefined
  const fields = [match[1], match[2], match[3]]
  const isWildcard = (field) => field === undefined || field === 'x' || field === 'X' || field === '*'
  const number = (field) => (isWildcard(field) ? 0 : Number(field))
  const first = fields.findIndex(isWildcard)
  return {
    any: false,
    wildcardAt: first === -1 ? 3 : first,
    version: {
      major: number(match[1]),
      minor: number(match[2]),
      patch: number(match[3]),
      prerelease: match[4] === undefined ? undefined : match[4].split('.'),
    },
  }
}

/** Does a full release triple equal a bound that may carry a prerelease? */
function equalWithinRange(candidate, bound) {
  if (compareRelease(candidate, bound) !== 0) return false
  // A bound without a prerelease addresses the release, so it also covers its
  // prereleases. That leniency is required here, not a shortcut: every shipped Desktop
  // build is a prerelease, so `engines.dsh: "^0.2.0"` must admit `0.2.2-rc.5` or the
  // whole report would be false alarms.
  return bound.prerelease === undefined || compareVersions(candidate, bound) === 0
}

/**
 * Is the candidate at or above the bound?
 *
 * Across release triples the prerelease part is ignored, so a prerelease build counts as
 * its own release (see {@link equalWithinRange}). Within one triple the prerelease part
 * decides whenever the bound names one — otherwise `>=0.2.1-rc.3` would admit `0.2.1-rc.2`.
 */
function atLeast(candidate, bound) {
  const release = compareRelease(candidate, bound)
  if (release !== 0) return release > 0
  return bound.prerelease === undefined || compareVersions(candidate, bound) >= 0
}

/** Mirror of {@link atLeast} for upper bounds. */
function atMost(candidate, bound) {
  const release = compareRelease(candidate, bound)
  if (release !== 0) return release < 0
  return bound.prerelease === undefined || compareVersions(candidate, bound) <= 0
}

/** Is the candidate strictly above the bound? Mirrors {@link atLeast}. */
function aboveBound(candidate, bound) {
  const release = compareRelease(candidate, bound)
  if (release !== 0) return release > 0
  // Same release triple: only a prerelease above a bound that names one.
  // `>1.2.3` against `1.2.3-rc.1` is false; `>1.2.3-rc.1` against `1.2.3-rc.2` is true.
  return bound.prerelease !== undefined && compareVersions(candidate, bound) > 0
}

/** Is the candidate strictly below the bound? Mirrors {@link atMost}. */
function belowBound(candidate, bound) {
  const release = compareRelease(candidate, bound)
  if (release !== 0) return release < 0
  return bound.prerelease !== undefined && compareVersions(candidate, bound) < 0
}

/**
 * One comparator applied to the candidate.
 *
 * Open fields in the bound are read the way npm reads them: `>1` means "above 1.x", i.e.
 * `>=2.0.0`, and `<=1.2` means "at most 1.2.x", i.e. `<1.3.0` — comparing against a
 * zero-padded 1.0.0 / 1.2.0 would invert both.
 */
function matchesComparator(candidate, operator, bound) {
  if (bound.any === true) return true
  const version = bound.version
  const open = bound.wildcardAt
  switch (operator) {
    case '^': {
      if (!atLeast(candidate, version)) return false
      if (open <= 1) return candidate.major === version.major
      if (open === 2) return candidate.major === version.major && candidate.minor === version.minor
      if (version.major > 0) return candidate.major === version.major
      if (version.minor > 0) return candidate.major === 0 && candidate.minor === version.minor
      return candidate.major === 0 && candidate.minor === 0 && candidate.patch === version.patch
    }
    case '~':
      if (!atLeast(candidate, version)) return false
      if (open <= 1) return candidate.major === version.major
      return candidate.major === version.major && candidate.minor === version.minor
    case '>':
      if (open === 1) return candidate.major > version.major
      if (open === 2) {
        return candidate.major > version.major
          || (candidate.major === version.major && candidate.minor > version.minor)
      }
      return aboveBound(candidate, version)
    case '>=':
      if (open === 1) return candidate.major >= version.major
      if (open === 2) {
        return candidate.major > version.major
          || (candidate.major === version.major && candidate.minor >= version.minor)
      }
      return atLeast(candidate, version)
    case '<':
      if (open === 1) return candidate.major < version.major
      if (open === 2) {
        return candidate.major < version.major
          || (candidate.major === version.major && candidate.minor < version.minor)
      }
      return belowBound(candidate, version)
    case '<=':
      if (open === 1) return candidate.major <= version.major
      if (open === 2) {
        return candidate.major < version.major
          || (candidate.major === version.major && candidate.minor <= version.minor)
      }
      return atMost(candidate, version)
    default: {
      // wildcardAt is the index of the first field the bound leaves open:
      // 1 → `1` matches 1.x, 2 → `1.2` matches 1.2.x, 3 → a full release.
      if (open === 0) return true
      if (open === 1) return candidate.major === version.major
      if (open === 2) return candidate.major === version.major && candidate.minor === version.minor
      return equalWithinRange(candidate, version)
    }
  }
}

/** One whitespace-delimited token of a range, with its operator. */
function satisfiesToken(candidate, token) {
  const text = token.trim()
  if (text === '') return true
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(\S+)$/.exec(text)
  // Unparseable tokens (a dist-tag such as `latest`, an `npm:` alias) express an install
  // location rather than a version range; they must never raise a false alarm.
  if (match === null) return true
  const bound = parseBound(match[2])
  if (bound === undefined) return true
  return matchesComparator(candidate, match[1] === undefined ? '=' : match[1], bound)
}

/**
 * Minimal semver range test, enough for `engines` and `peerDependencies` declarations.
 * Supports `||` alternatives, space-separated AND tokens, hyphen ranges, `^`, `~`,
 * comparison operators, exact and partial versions, and `*`. Installed-version text
 * that cannot be judged as a range (a path, an alias, a dist-tag) is treated as
 * satisfied rather than as a failure.
 * @param candidate - the installed/running version (string or parsed).
 * @param range - the declared range.
 * @returns true when the candidate satisfies the range.
 */
export function satisfies(candidate, range) {
  if (typeof range !== 'string') return true
  const text = range.trim()
  if (text === '') return true
  if (/^(file:|link:|workspace:|npm:|git|https?:|github:|portal:)/i.test(text)) return true
  const running = parseVersion(candidate)
  if (running === undefined) return true
  // npm accepts `>= 1.2.3` as well as `>=1.2.3`. Splitting on whitespace would leave a
  // bare `>=` token that is not a version — and a dropped comparator silently turns an
  // upper bound into an exact version — so the space after an operator is closed first.
  const normalized = text.replace(/(>=|<=|>|<|=|\^|~)\s+(?=[\d*vxX])/g, '$1')
  return normalized.split('||').some((alternative) => {
    const part = alternative.trim()
    if (part === '' || /^[*xX]$/.test(part)) return true
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(part)
    if (hyphen !== null) {
      const low = parseBound(hyphen[1])
      const high = parseBound(hyphen[2])
      if (low === undefined || high === undefined) return true
      return matchesComparator(running, '>=', low) && matchesComparator(running, '<=', high)
    }
    return part.split(/\s+/).filter((token) => token.length > 0)
      .every((token) => satisfiesToken(running, token))
  })
}

// ------------------------------------------------------------------------ filesystem

/** Read and parse a JSON file, or undefined when it is absent/unreadable/malformed. */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Read a text file, or undefined when it is absent/unreadable. */
function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/** A readable HTML/console placeholder for a value that could not be measured. */
const UNKNOWN = 'unknown'

function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Push a path onto a list once. */
function addUnique(list, value) {
  if (value !== undefined && !list.includes(value)) list.push(value)
}

// ---------------------------------------------------------------- running application

/**
 * What the process itself can say about its environment.
 *
 * `process.resourcesPath` is Electron main-process only; `process.execPath` always
 * points at the running executable, whose sibling `resources` directory holds the same
 * tree; `DSH_INSTALL_DIR` is set for shells the Host starts, not for the Host itself,
 * so it is only a bonus witness when present.
 * @returns `{ home, profileDir, profileName, resourcesPath, execPath, installDir }`.
 */
export function environment() {
  return {
    home: nonEmpty(process.env.DSH_HOME) ?? join(homedir(), '.dsh'),
    profileDir: nonEmpty(process.env.DSH_PROFILE_DIR),
    profileName: nonEmpty(process.env.DSH_PROFILE),
    resourcesPath: nonEmpty(process.resourcesPath),
    execPath: nonEmpty(process.execPath),
    installDir: nonEmpty(process.env.DSH_INSTALL_DIR),
  }
}

/**
 * Candidate root directories of the running installation, most specific first.
 *
 * An installation is a directory holding `package.json` and a `node_modules` with the
 * `@deepseek-ai/*` packages. `DSH_INSTALL_DIR` may name either that root or the kernel
 * package inside it, so both shapes are produced.
 * @param env - environment from {@link environment}.
 * @returns `{ dir, source }` candidates, unchecked.
 */
function applicationRoots(env) {
  const roots = []
  if (env.installDir !== undefined) {
    roots.push({ dir: env.installDir, source: 'DSH_INSTALL_DIR' })
    // <root>/node_modules/@deepseek-ai/dsh → <root>
    roots.push({ dir: resolveAbsolute(env.installDir, '..', '..', '..'), source: 'DSH_INSTALL_DIR' })
  }
  const resources = env.resourcesPath
    ?? (env.execPath === undefined ? undefined : join(dirname(env.execPath), 'resources'))
  if (resources !== undefined) {
    // The Desktop build ships the runtime as an unpacked package inside app.asar.
    roots.push({ dir: join(resources, 'app.asar', 'dsh'), source: 'resources/app.asar/dsh' })
    roots.push({ dir: join(resources, 'app', 'dsh'), source: 'resources/app/dsh' })
    roots.push({ dir: join(resources, 'app.asar'), source: 'resources/app.asar' })
  }
  return roots
}

/**
 * Locate the running installation and its version.
 *
 * The version is read from the kernel package (`@deepseek-ai/dsh`) when the tree carries
 * one, and otherwise from the application root manifest, which is released in lockstep
 * with the kernel. Whichever answered is reported, so a stale reading is visible rather
 * than silent.
 * @param env - environment from {@link environment}.
 * @returns `{ installRoot, version, versionFrom, moduleRoots }`.
 */
export function locateApplication(env) {
  const moduleRoots = []
  let installRoot
  let version
  let versionFrom
  for (const { dir, source } of applicationRoots(env)) {
    if (!existsSync(dir)) continue
    addUnique(moduleRoots, join(dir, 'node_modules'))
    // The candidate may BE the kernel package (DSH_INSTALL_DIR names it).
    const self = readJson(join(dir, 'package.json'))
    if (self?.name === '@deepseek-ai/dsh' && version === undefined) {
      installRoot = dir
      version = typeof self.version === 'string' ? self.version : undefined
      versionFrom = `${source}/package.json`
      addUnique(moduleRoots, resolveAbsolute(dir, '..', '..'))
      continue
    }
    if (installRoot === undefined) installRoot = dir
    const kernel = readJson(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    if (version === undefined && typeof kernel?.version === 'string') {
      version = kernel.version
      versionFrom = `${source}/node_modules/@deepseek-ai/dsh/package.json`
    }
    if (version === undefined && typeof self?.version === 'string') {
      version = self.version
      versionFrom = `${source}/package.json`
    }
  }
  return { installRoot, version, versionFrom, moduleRoots }
}

// ------------------------------------------------------------------------- the profile

/**
 * Read the profile's two declaration surfaces.
 *
 * - `package.json`: `dependencies` (what is installed) and `dsh.profile.bundles` (what
 *   the profile loads). These are the loaded plugins.
 * - `cordis.patch.yml`: `insert` rows add plugins the dependency list does not mention
 *   (the profile's own layer), and `disabled: true` rows turn plugins off. Both change
 *   what "installed and in use" means, so both are read.
 *
 * Selection is explicit or nothing: `DSH_PROFILE_DIR`, else the profile named by
 * `DSH_PROFILE` (Desktop's own default name when that is unset), else the only profile
 * that exists. Two unnamed profiles are ambiguous, and reporting another profile's
 * plugins as this one's would be worse than reporting that the profile is unknown.
 *
 * The YAML reader is deliberately a line scanner rather than a parser: only two shapes
 * are needed, and a patch layer the scanner cannot follow degrades to reporting less,
 * never to reporting wrong (an insert row without a `name` is dropped).
 * @param env - environment from {@link environment}.
 * @returns `{ dir, dependencies, bundles, inserts, disabled }` or undefined.
 */
export function loadProfile(env) {
  const known = (dir) => readJson(join(dir, 'package.json')) !== undefined
  const candidates = []
  if (env.profileDir !== undefined) candidates.push(env.profileDir)
  candidates.push(join(env.home, 'profiles', env.profileName ?? 'desktop'))
  const resolved = []
  for (const dir of candidates) {
    if (known(dir) && !resolved.includes(dir)) resolved.push(dir)
  }
  if (resolved.length === 0) {
    // No named profile answered: accept the only profile there is, and refuse a choice.
    const present = []
    try {
      for (const entry of readdirSync(join(env.home, 'profiles'), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const dir = join(env.home, 'profiles', entry.name)
        if (known(dir)) present.push(dir)
      }
    } catch {
      // No profiles directory at all.
    }
    if (present.length === 1) resolved.push(present[0])
  }
  const dir = resolved[0]
  if (dir === undefined) return undefined
  const manifest = readJson(join(dir, 'package.json'))
  const patch = parsePatchLayer(readText(join(dir, 'cordis.patch.yml')))
  return {
    dir,
    dependencies: manifest?.dependencies !== null && typeof manifest?.dependencies === 'object'
      ? manifest.dependencies
      : {},
    bundles: Array.isArray(manifest?.dsh?.profile?.bundles)
      ? manifest.dsh.profile.bundles.filter((value) => typeof value === 'string')
      : [],
    inserts: patch.inserts,
    disabled: patch.disabled,
  }
}

/**
 * Scan the patch layer for inserted rows and disabled ids.
 *
 * Recognised shapes:
 * ```yaml
 * - insert:
 *     - id: boot-animation
 *       name: dsh-boot-animation
 * - id: plugin-doctor
 *   disabled: true
 * ```
 * A list item at the indent of the first inserted row starts a new inserted row; deeper
 * items (a row's own `config` list) belong to the current row and are ignored.
 * @param text - the patch file's text, or undefined when absent.
 * @returns `{ inserts: [{id, name}], disabled: Set<string> }`.
 */
export function parsePatchLayer(text) {
  const disabled = new Set()
  if (typeof text !== 'string') return { inserts: [], disabled }
  /** Strip YAML quoting and a trailing ` #comment` that is not inside quotes. */
  const clean = (value) => {
    const withoutComment = /^(['"]).*\1/.test(value)
      ? value
      : value.replace(/\s+#.*$/, '').trim()
    return withoutComment.replace(/^(['"])(.*)\1$/, '$2')
  }
  const rows = []
  let inInsert = false
  let insertIndent
  let row
  // Indentation of the current row's own keys (`- id: x` puts them at indent + 2).
  // Anything deeper belongs to a nested `config` mapping and is not a row property.
  let keyIndent
  const note = (key, value) => {
    if (row === undefined) return
    const text = clean(value)
    if (key === 'id') row.id = text
    else if (key === 'name' && row.inserted === true) row.name = text
    // Key order inside a row is not fixed (`- disabled: true` before `id:` is legal), so
    // the flag is recorded and resolved once the whole file has been read.
    else if (key === 'disabled') row.disabled = text === 'true'
  }
  const readPair = (pairText, indent) => {
    const pair = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(pairText)
    if (pair === null || row === undefined) return
    if (keyIndent === undefined) keyIndent = indent
    if (indent !== keyIndent) return
    note(pair[1], pair[2])
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const item = /^(\s*)-\s+(.*)$/.exec(line)
    if (item !== null) {
      const indent = item[1].length
      const body = item[2].trim()
      if (indent === 0) {
        // A new top-level patch entry: only `insert` opens a block of rows.
        inInsert = /^insert\s*:/.test(clean(body))
        insertIndent = undefined
        keyIndent = undefined
        row = { id: undefined, inserted: inInsert }
        rows.push(row)
        readPair(body, indent + 2)
        continue
      }
      if (inInsert) {
        insertIndent ??= indent
        if (indent === insertIndent) {
          row = { id: undefined, name: undefined, inserted: true }
          insertIndent = indent
          keyIndent = undefined
          rows.push(row)
          readPair(body, indent + 2)
        }
        // A deeper list item is the current row's own config, not a new row.
      }
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent > 0) {
      readPair(line.trim(), indent)
      continue
    }
    // Back at column zero without a list item: the block is over.
    inInsert = false
    row = undefined
    keyIndent = undefined
  }
  for (const candidate of rows) {
    if (candidate.id === undefined || candidate.disabled === undefined) continue
    if (candidate.disabled) disabled.add(candidate.id)
    else disabled.delete(candidate.id)
  }
  return {
    inserts: rows.filter((entry) => entry.inserted === true
      && typeof entry.name === 'string' && entry.name.length > 0),
    disabled,
  }
}

// ----------------------------------------------------------------------- package lookup

/**
 * Resolve one installed package's manifest.
 *
 * Order: an explicit `link:`/`file:` spec in the profile (the linked checkout is the
 * truth, not a copy), then the plugin's own `node_modules`, then the profile's
 * `node_modules` (pnpm links live there), then the running installation's
 * `node_modules` (the kernel packages the host provides).
 * @param packageName - package name.
 * @param context - `{ profile, app, from }` resolution context.
 * @returns `{ manifest, dir, version, via }` or undefined when nothing is installed.
 */
export function resolvePackage(packageName, context) {
  const { profile, app, from } = context
  const sibling = (base) => join(base, 'node_modules', ...String(packageName).split('/'))
  const spec = profile?.dependencies?.[packageName]
  if (typeof spec === 'string' && /^(link:|file:)/.test(spec)) {
    const target = spec.slice(spec.indexOf(':') + 1)
    const dir = isAbsolute(target) ? resolveAbsolute(target) : resolveAbsolute(profile.dir, target)
    const manifest = readJson(join(dir, 'package.json'))
    if (manifest !== undefined) {
      return { manifest, dir, version: manifest.version, via: `link:${dir}` }
    }
  }
  const bases = []
  if (from !== undefined) bases.push(from)
  if (profile?.dir !== undefined) bases.push(profile.dir)
  for (const base of bases) {
    const dir = sibling(base)
    const manifest = readJson(join(dir, 'package.json'))
    if (manifest !== undefined) return { manifest, dir, version: manifest.version, via: dir }
  }
  for (const root of app.moduleRoots) {
    const dir = join(root, ...String(packageName).split('/'))
    const manifest = readJson(join(dir, 'package.json'))
    if (manifest !== undefined) return { manifest, dir, version: manifest.version, via: dir }
  }
  if (app.installRoot !== undefined) {
    const dir = sibling(app.installRoot)
    const manifest = readJson(join(dir, 'package.json'))
    if (manifest !== undefined) return { manifest, dir, version: manifest.version, via: dir }
  }
  return undefined
}

// ------------------------------------------------------------------------------- scan

/** An installed package that was not found on disk. */
const missingPackage = (name, note) => ({ manifest: undefined, dir: undefined, version: 'missing', via: note })

/**
 * Judge one plugin's declarations against what is installed.
 * @param packageName - the plugin's package name.
 * @param resolved - what {@link resolvePackage} found (or {@link missingPackage}).
 * @param context - `{ profile, app, dshVersion }`.
 * @returns `{ status, detail, reasons }`.
 */
function judge(packageName, resolved, context) {
  if (resolved.manifest === undefined) {
    return {
      status: 'dependency-missing',
      reasons: [`${packageName} 已登记但磁盘上找不到安装目录`],
    }
  }
  const reasons = []
  let status = 'ok'
  const worst = (candidate) => {
    if (STATUS_RANK[candidate] < STATUS_RANK[status]) status = candidate
  }
  const manifest = resolved.manifest

  const enginesRange = manifest?.engines?.dsh
  if (typeof enginesRange === 'string' && enginesRange.trim() !== '') {
    if (context.dshVersion === undefined) {
      reasons.push(`engines.dsh ${enginesRange}：运行中的 DSH 版本未知，未判断`)
    } else if (!satisfies(context.dshVersion, enginesRange)) {
      worst('incompatible')
      reasons.push(`engines.dsh ${enginesRange}，运行中的 DSH 是 ${context.dshVersion}`)
    }
  }

  const peers = manifest?.peerDependencies
  const peerMeta = manifest?.peerDependenciesMeta
  if (peers !== null && typeof peers === 'object') {
    // Peers are resolved from the plugin's own directory first: a `link:` checkout may
    // ship the peer in its own node_modules, and that copy is the one it will load.
    const peerContext = { ...context, from: resolved.dir }
    for (const [peerName, peerRange] of Object.entries(peers)) {
      if (typeof peerRange !== 'string') continue
      const optional = peerMeta?.[peerName]?.optional === true
      const peer = resolvePackage(peerName, peerContext)
      if (peer === undefined) {
        // An optional peer (typically a bundled browser module such as
        // `dsh-client-ui-primitives`, or React, which the host supplies itself) is
        // absent by design, so its absence is not a finding.
        if (optional) continue
        worst('dependency-missing')
        reasons.push(`peer 依赖 ${peerName} 未安装`)
        continue
      }
      const installed = peer.version
      if (!satisfies(installed, peerRange)) {
        worst('needs-update')
        reasons.push(`peer 依赖 ${peerName} 要求 ${peerRange}，实际安装 ${installed ?? UNKNOWN}`)
      }
    }
  }

  return {
    status,
    reasons: reasons.length > 0 ? reasons : ['声明的 engines / peer 要求都满足'],
  }
}

/**
 * Every Loader row id that can address one package.
 *
 * A profile patch disables a row by id, and that id is usually declared by the bundle's
 * OWN patch (`- id: plugin-doctor, name: dsh-plugin-doctor`), not by the profile — so the
 * package's patch is read to learn which id belongs to it. Without this the doctor would
 * count a plugin the user switched off, and would report its own row as enabled while it
 * is disabled.
 * @param packageName - the package name.
 * @param resolved - the resolved package (or a missing one).
 * @param insertNameById - id → package name rows contributed by the profile patch.
 * @returns the candidate row ids, the package name first.
 */
function rowIdsOf(packageName, resolved, insertNameById) {
  const ids = new Set([packageName])
  for (const [id, name] of insertNameById) {
    if (name === packageName) ids.add(id)
  }
  const patchPath = resolved?.manifest?.dsh?.bundle?.patch
  if (resolved?.dir !== undefined && typeof patchPath === 'string') {
    const patch = parsePatchLayer(readText(join(resolved.dir, patchPath)))
    for (const row of patch.inserts) {
      if (row.name === packageName) ids.add(row.id)
    }
  }
  return ids
}

/**
 * Scan the profile: which plugins it loads, what each of them declares, and whether
 * those declarations still hold against the running installation.
 * @param env - environment override (tests pass a fixed tree); defaults to the process.
 * @returns the report the tool renders and the Client half paints.
 */
export function scan(env = environment()) {
  const app = locateApplication(env)
  const profile = loadProfile(env)
  const entries = []
  if (profile === undefined) {
    return {
      dshVersion: app.version,
      dshVersionFrom: app.versionFrom,
      installRoot: app.installRoot,
      profileDir: undefined,
      scannedAt: new Date().toISOString(),
      problems: 0,
      entries,
      error: '找不到 profile 目录：没有可核验的插件清单',
    }
  }

  // Inventory, in load order: bundles the profile loads, then patch inserts, then any
  // remaining installed dependency. Bundles come first because that is the order the
  // Loader mounts them in.
  const insertNameById = new Map()
  for (const row of profile.inserts) insertNameById.set(row.id, row.name)
  const rows = []
  const seen = new Set()
  const push = (packageName, kind) => {
    if (seen.has(packageName)) return
    seen.add(packageName)
    rows.push({ packageName, kind })
  }
  for (const bundleName of profile.bundles) push(bundleName, 'bundle')
  for (const row of profile.inserts) push(row.name, 'insert')
  for (const dependencyName of Object.keys(profile.dependencies)) push(dependencyName, 'dependency')

  for (const { packageName, kind } of rows) {
    const context = { profile, app, dshVersion: app.version }
    const resolved = resolvePackage(packageName, context) ?? missingPackage(packageName, 'not installed')
    const verdict = judge(packageName, resolved, context)
    // A disabled plugin is listed but is not a problem: the user asked for it to be off.
    const disabled = [...rowIdsOf(packageName, resolved, insertNameById)]
      .some((id) => profile.disabled.has(id))
    const manifest = resolved.manifest
    entries.push({
      name: packageName,
      version: typeof resolved.version === 'string' ? resolved.version : UNKNOWN,
      status: verdict.status,
      detail: verdict.reasons.join('；'),
      kind,
      disabled,
      hasClient: manifest?.dsh?.client !== null && typeof manifest?.dsh?.client === 'object',
    })
  }

  // Only a row the profile actually loads can break a feature the user is using: the
  // bundles it names and the rows its patch inserts. An installed dependency that no
  // bundle pulls in is listed (kind `dependency`) but does not raise the count.
  const problems = entries.filter((entry) => entry.status !== 'ok' && !entry.disabled
    && (entry.kind === 'bundle' || entry.kind === 'insert')).length
  return {
    dshVersion: app.version,
    dshVersionFrom: app.versionFrom,
    installRoot: app.installRoot,
    profileDir: profile.dir,
    scannedAt: new Date().toISOString(),
    problems,
    entries,
    error: undefined,
  }
}

// --------------------------------------------------------------------------- the tool

const HEALTH_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    refresh: { type: 'boolean', description: 'Rescan instead of returning the report cached at boot.' },
    onlyProblems: { type: 'boolean', description: 'Return only plugins that are not ok.' },
  },
}

const HEALTH_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['dshVersion', 'dshVersionFrom', 'installRoot', 'profileDir', 'scannedAt', 'problems', 'entries'],
  properties: {
    dshVersion: { type: 'string' },
    dshVersionFrom: { type: 'string' },
    installRoot: { type: 'string' },
    profileDir: { type: 'string' },
    scannedAt: { type: 'string' },
    problems: { type: 'integer', description: 'Enabled plugins whose declared requirements no longer hold.' },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'version', 'status', 'detail', 'kind', 'disabled'],
        properties: {
          name: { type: 'string' },
          version: { type: 'string' },
          status: { type: 'string', description: 'ok | needs-update | incompatible | dependency-missing' },
          detail: { type: 'string', description: 'Why this status was chosen.' },
          kind: { type: 'string', description: 'bundle | insert | dependency — how the profile loads it.' },
          disabled: { type: 'boolean' },
          hasClient: { type: 'boolean', description: 'The package also ships a browser half.' },
        },
      },
    },
  },
}

const STATUS_MARK = {
  ok: 'OK  ',
  'needs-update': 'UPD ',
  incompatible: 'BAD ',
  'dependency-missing': 'MISS',
}

/** The tool's rendered body: one line per plugin, problems first. */
function renderReport(value) {
  const lines = [
    `DSH ${value.dshVersion} · ${value.entries.length} 个插件 · ${value.problems} 个需要处理`,
    `profile: ${value.profileDir}`,
    `安装位置: ${value.installRoot}`,
    `版本来源: ${value.dshVersionFrom}`,
  ]
  const rank = (entry) => STATUS_RANK[entry.status] ?? 9
  const ordered = [...value.entries].sort((left, right) => rank(left) - rank(right))
  for (const entry of ordered) {
    lines.push(
      `  ${STATUS_MARK[entry.status] ?? '?   '} ${entry.name}@${entry.version}`
      + `${entry.disabled === true ? ' [disabled]' : ''}`
      + `${entry.hasClient === true ? ' [client]' : ''} — ${entry.detail}`,
    )
  }
  return lines.join('\n')
}

/** Fold the report into the fixed-shape payload the page global carries. */
function clientPayload(report) {
  return {
    v: CLIENT_PAYLOAD_VERSION,
    dshVersion: report.dshVersion ?? UNKNOWN,
    problems: report.problems,
    scannedAt: report.scannedAt,
    // A scan that could not find the profile measured nothing; the page must say so
    // instead of painting an all-clear for a check that never ran.
    error: report.profileDir === undefined ? (report.error ?? 'profile not found') : undefined,
    entries: report.entries.map((entry) => ({
      name: entry.name,
      status: entry.status,
      disabled: entry.disabled,
    })),
  }
}

/**
 * Install the boot scan, the page payload and the report tool.
 *
 * Every registration is guarded: a defect in one of them must not throw out of `apply`,
 * because a throw there fails the plugin's whole fiber — the boot check would be missing
 * precisely when the user needs it, and nothing would say why.
 * @param ctx - the plugin context.
 */
function apply(ctx) {
  // Boot check. Synchronous on purpose: the page the user opens moments later is served
  // by the same process, and `webserver/index-inject` must already have a result.
  const state = { report: undefined }
  const rescan = () => {
    try {
      state.report = scan()
    } catch (error) {
      state.report = undefined
      ctx.logger?.warn?.(`plugin-doctor: scan failed: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const report = state.report
    if (report.problems > 0) {
      ctx.logger?.warn?.(`plugin-doctor: ${report.problems} plugin(s) are out of step with DSH ${report.dshVersion ?? UNKNOWN}`)
    }
  }
  const attempt = (label, run) => {
    try {
      return run()
    } catch (error) {
      ctx.logger?.warn?.(`plugin-doctor: ${label} not installed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  rescan()

  // The profile changed under us: a plugin was installed, enabled, disabled or removed.
  attempt('plugin-manager listener', () => ctx.on('plugin-manager/changed', rescan))
  attempt('config-reload listener', () => ctx.on('app-boot/config-reload', rescan))

  // One page global instead of a Host Remote: the value is computed here and serialized
  // into the boot HTML, so the Client half needs no RPC namespace of its own.
  attempt('page payload', () => ctx.on('webserver/index-inject', (table) => {
    if (!Array.isArray(table) || state.report === undefined) return
    table.push({ kind: 'global', name: CLIENT_GLOBAL, value: clientPayload(state.report) })
  }))

  attempt('plugin_health tool', () => ctx.tools.register({
    name: 'plugin_health',
    description: 'Check whether every installed plugin still matches the running DSH: each plugin\'s declared '
      + 'engines.dsh and peerDependencies against the version actually installed. Statuses: ok, needs-update '
      + '(a peer version drifted), incompatible (engines.dsh does not admit this DSH), dependency-missing '
      + '(a declared dependency is not installed). The scan runs at boot; pass refresh to rescan.',
    parameters: HEALTH_PARAMETERS,
    output: {
      schema: HEALTH_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: renderReport(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      if (args?.refresh === true || state.report === undefined) rescan()
      const report = state.report
      if (report === undefined) {
        throw new Error('plugin-doctor: 插件体检失败，无法读取 profile 或安装目录')
      }
      if (report.profileDir === undefined) {
        // Reporting "0 problems" here would be a false all-clear: nothing was measured.
        throw new Error(`plugin-doctor: ${report.error ?? '找不到 profile 目录，无法核验插件'}`)
      }
      const entries = args?.onlyProblems === true
        ? report.entries.filter((entry) => entry.status !== 'ok')
        : report.entries
      return {
        dshVersion: report.dshVersion ?? UNKNOWN,
        dshVersionFrom: report.dshVersionFrom ?? UNKNOWN,
        installRoot: report.installRoot ?? UNKNOWN,
        profileDir: report.profileDir ?? UNKNOWN,
        scannedAt: report.scannedAt,
        problems: report.problems,
        // `hasClient` is optional in the schema, so it is omitted rather than sent as
        // undefined when the package has no browser half.
        entries: entries.map((entry) => {
          const value = {
            name: entry.name,
            version: entry.version,
            status: entry.status,
            detail: entry.detail,
            kind: entry.kind,
            disabled: entry.disabled,
          }
          return entry.hasClient === true ? { ...value, hasClient: true } : value
        }),
      }
    },
  }))
}

export { apply }
