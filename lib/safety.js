/**
 * Pure helpers for the update safety gates (tag health, orphan lib cleanup,
 * peerDependency checks, boot-log failure detection). No plugin side effects.
 *
 * Alpha tags stay eligible: nothing here filters the prerelease channel.
 * `requiredPaths` refuses a checkout that would boot a broken web UI; it does
 * not block alphas that still ship those paths.
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** Prefix of the version tags the harness publishes (e.g. dsh-v0.2.2-alpha.2). */
export const TAG_PREFIX = 'dsh-v'

/** Paths that must exist in the target tag or the web UI can fail to boot. */
export const DEFAULT_REQUIRED_PATHS = ['packages/client/ui-context-menu/package.json']

/** Package roots whose disappeared `lib/` output may be deleted after checkout. */
export const DEFAULT_ORPHAN_LIB_ROOTS = ['packages', 'apps']

/** git 的 `GIT_CONFIG_*` 系列环境变量。
 *  git 用 COUNT + KEY_n/VALUE_n 往配置里注入键值；PARAMETERS 是它内部传给
 *  子进程的编码串。这组变量一旦自相矛盾（COUNT 说是 N 条但 KEY 缺失、
 *  VALUE 缺失、KEY 为空、COUNT 不是十进制数），git 会对**任何**命令报
 *  `missing config key GIT_CONFIG_KEY_0` / `bogus count` 并拒绝执行——
 *  连 `git --version` 之外的一切都跑不了。 */
const GIT_ENV_INJECTION = /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/i

/** 剥离父进程里畸形的 `GIT_CONFIG_*` 注入。
 *
 *  为什么必须有：插件和后台 helper 都把 `process.env` 整个传给 git。
 *  某些 CLI 会设置这组变量却不留 KEY，于是**每一条** git 都失败，
 *  整个更新流程瘫痪，而报错完全看不出是环境问题。
 *
 *  判定从严——只要有一处不自洽就整组剥离：
 *    - 完全没设置 → 原样返回（零开销，最常见）
 *    - 自洽：COUNT 是十进制整数、每条 KEY 非空、每条 VALUE 都在 → 原样保留
 *      （用户/父进程有意注入的配置不能被抹掉）
 *    - 其余一律剥离
 *
 *  `GIT_CONFIG_PARAMETERS` 没有可自校验的格式，畸形时同样让 git 全线失败，
 *  而我们不会在 git hook 里运行 —— 出现即剥离。
 *
 *  上限 256 条：正常注入只有个位数；超大 COUNT 会让「按 count 清理」在模块
 *  加载时同步卡死 host（这里改成按实际存在的键删，不按 count 循环）。
 *
 *  @param env - 待传给 git 的环境变量表。
 *  @returns 可安全传给 git 的环境变量表。
 */
export function sanitizeGitEnv(env) {
  const injected = Object.keys(env).filter((key) => GIT_ENV_INJECTION.test(key))
  if (injected.length === 0) return env

  const strip = () => {
    const clean = { ...env }
    for (const key of injected) delete clean[key]
    return clean
  }

  // Windows 的环境变量名不区分大小写，git 也确实照吃小写写法；
  // 所以取值必须大小写不敏感，不能依赖 env[key] 的属性访问。
  const read = (name) => {
    const wanted = name.toLowerCase()
    const hit = injected.find((key) => key.toLowerCase() === wanted)
    return hit === undefined ? undefined : env[hit]
  }

  // PARAMETERS 无法自校验；只留 KEY/VALUE 而没有 COUNT 同样可疑。
  if (read('GIT_CONFIG_PARAMETERS') !== undefined) return strip()
  const rawCount = read('GIT_CONFIG_COUNT')
  if (rawCount === undefined) return strip()

  // 严格十进制：别让 parseInt 的宽容（"2x" → 2、" 2 " → 2）蒙混过关。
  const raw = String(rawCount)
  if (!/^\d+$/.test(raw)) return strip()
  const count = Number(raw)
  if (!Number.isSafeInteger(count) || count > 256) return strip()

  for (let i = 0; i < count; i += 1) {
    const key = read(`GIT_CONFIG_KEY_${i}`)
    // 合法的 git config key 一定形如 section.name：必须含点、且不含空白。
    // 否则 git 会以 "key does not contain a section" 拒绝执行。
    if (typeof key !== 'string' || !key.includes('.') || /\s/.test(key)) return strip()
    if (read(`GIT_CONFIG_VALUE_${i}`) === undefined) return strip()
  }
  return env
}

const GIT_ENV = {
  ...sanitizeGitEnv(typeof process === 'object' ? process.env : {}),
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
  LANG: 'C',
}

/** Parse `dsh-v0.1.0-rc.7` into comparable parts (undefined when not a tag). */
export function parseTag(tag) {
  if (typeof tag !== 'string' || !tag.startsWith(TAG_PREFIX)) return undefined
  const body = tag.slice(TAG_PREFIX.length)
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(body)
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** Compare two dsh-v* tags; returns >0 when a > b, 0 equal, <0 when a < b.
 * Non-tag inputs sort below every tag (defensive; callers filter anyway).
 * Prerelease ordering follows semver (alpha.2 < alpha.10 < the release). */
export function compareTags(a, b) {
  const pa = parseTag(a)
  const pb = parseTag(b)
  if (pa === undefined && pb === undefined) return 0
  if (pa === undefined) return -1
  if (pb === undefined) return 1
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  for (let index = 0; index < Math.max(pa.prerelease.length, pb.prerelease.length); index++) {
    const ra = pa.prerelease[index]
    const rb = pb.prerelease[index]
    if (ra === undefined) return -1
    if (rb === undefined) return 1
    if (ra === rb) continue
    const numericA = /^\d+$/.test(ra)
    const numericB = /^\d+$/.test(rb)
    if (numericA && numericB) return Number(ra) < Number(rb) ? -1 : 1
    if (numericA) return -1
    if (numericB) return 1
    return ra < rb ? -1 : 1
  }
  return 0
}

/** Highest dsh-v* tag, including alphas. Non-tags are ignored. */
export function latestEligibleTag(tags) {
  let latest
  if (!Array.isArray(tags)) return undefined
  for (const tag of tags) {
    if (parseTag(tag) === undefined) continue
    if (latest === undefined || compareTags(tag, latest) > 0) latest = tag
  }
  return latest
}

/** `dsh-v0.2.2-alpha.2` → `0.2.2-alpha.2` (the harness version peers pin against). */
export function harnessVersionFromTag(tag) {
  const parsed = parseTag(tag)
  if (parsed === undefined) return undefined
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`
  return parsed.prerelease.length === 0 ? core : `${core}-${parsed.prerelease.join('.')}`
}

function parseSemver(input) {
  if (typeof input !== 'string') return undefined
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(input.trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function semverTag(sem) {
  const core = `${sem.major}.${sem.minor}.${sem.patch}`
  const body = sem.prerelease.length === 0 ? core : `${core}-${sem.prerelease.join('.')}`
  return `${TAG_PREFIX}${body}`
}

/** >0 when a > b. Both arguments are full semver objects. */
function compareSemver(a, b) {
  return compareTags(semverTag(a), semverTag(b))
}

/**
 * Expand one range token into AND-comparators `{ op, sem }`.
 * Supports exact, ^, ~, comparison ops, `X` / `X.Y` / `X.Y.Z`, and `*`.
 * Returns undefined when the token is not a version range we understand.
 */
function expandRangeToken(token) {
  if (token === '*' || token === 'x' || token === 'X') {
    return [{ op: 'any', sem: { major: 0, minor: 0, patch: 0, prerelease: [] } }]
  }
  const wild = /^(>=|<=|>|<|\^|~|=|==)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(token)
  if (wild === null) return undefined
  const opRaw = wild[1] || ''
  const part = (value) => {
    if (value === undefined) return undefined
    if (value === 'x' || value === 'X' || value === '*') return 'x'
    return Number(value)
  }
  const major = part(wild[2])
  const minor = part(wild[3])
  const patch = part(wild[4])
  const prerelease = wild[5] === undefined ? [] : wild[5].split('.')
  if (major === 'x') {
    if (opRaw === '<' || opRaw === '>') return undefined
    return [{ op: 'any', sem: { major: 0, minor: 0, patch: 0, prerelease: [] } }]
  }
  const minorMissing = minor === undefined || minor === 'x'
  const patchMissing = minorMissing || patch === undefined || patch === 'x'
  const full = {
    major,
    minor: minorMissing ? 0 : minor,
    patch: patchMissing ? 0 : patch,
    prerelease: patchMissing ? [] : prerelease,
  }
  if (opRaw === '^') {
    let upper
    if (full.major > 0 || minorMissing) {
      upper = { major: full.major + 1, minor: 0, patch: 0, prerelease: [] }
    } else if (full.minor > 0 || patchMissing) {
      upper = { major: 0, minor: full.minor + 1, patch: 0, prerelease: [] }
    } else {
      upper = { major: 0, minor: 0, patch: full.patch + 1, prerelease: [] }
    }
    return [{ op: '>=', sem: full }, { op: '<', sem: upper }]
  }
  if (opRaw === '~') {
    const upper = minorMissing
      ? { major: full.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: full.major, minor: full.minor + 1, patch: 0, prerelease: [] }
    return [{ op: '>=', sem: full }, { op: '<', sem: upper }]
  }
  if (patchMissing) {
    const nextUpper = minorMissing
      ? { major: full.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: full.major, minor: full.minor + 1, patch: 0, prerelease: [] }
    if (opRaw === '' || opRaw === '=' || opRaw === '==') {
      return [
        { op: '>=', sem: { major: full.major, minor: full.minor, patch: 0, prerelease: [] } },
        { op: '<', sem: nextUpper },
      ]
    }
    if (opRaw === '<=') return [{ op: '<', sem: nextUpper }]
    if (opRaw === '>') return [{ op: '>=', sem: nextUpper }]
    return [{ op: opRaw, sem: full }]
  }
  const op = opRaw === '' || opRaw === '==' ? '=' : opRaw
  return [{ op, sem: full }]
}

function satisfiesOp(version, op, sem) {
  if (op === 'any') return true
  const diff = compareSemver(version, sem)
  if (op === '=') return diff === 0
  if (op === '>') return diff > 0
  if (op === '>=') return diff >= 0
  if (op === '<') return diff < 0
  if (op === '<=') return diff <= 0
  return false
}

/** node-semver rule: a prerelease only matches a set that pins the same tuple. */
function prereleaseAllowed(version, comparators) {
  if (version.prerelease.length === 0) return true
  if (comparators.some((item) => item.op === 'any')) return true
  return comparators.some((item) => item.sem.prerelease.length > 0
    && item.sem.major === version.major
    && item.sem.minor === version.minor
    && item.sem.patch === version.patch)
}

function satisfiesComparatorSet(version, expr) {
  const normalized = expr.replace(/(>=|<=|>|<|==|=|\^|~)\s+/g, '$1').trim()
  if (normalized === '') return false
  const comparators = []
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(normalized)
  if (hyphen !== null) {
    const [, left, right] = hyphen
    if (/^(>=|<=|>|<|=|\^|~)/.test(left) || /^(>=|<=|>|<|=|\^|~)/.test(right)) return false
    const leftExp = left === '*' || left === 'x' || left === 'X'
      ? [{ op: 'any', sem: { major: 0, minor: 0, patch: 0, prerelease: [] } }]
      : expandRangeToken(`>=${left}`)
    const rightExp = right === '*' || right === 'x' || right === 'X'
      ? [{ op: 'any', sem: { major: 0, minor: 0, patch: 0, prerelease: [] } }]
      : expandRangeToken(`<=${right}`)
    if (leftExp === undefined || rightExp === undefined) return false
    comparators.push(...leftExp, ...rightExp)
  } else {
    const tokens = normalized.split(/\s+/).filter((part) => part !== '')
    if (tokens.length === 0) return false
    for (const token of tokens) {
      const expanded = expandRangeToken(token)
      if (expanded === undefined) return false
      comparators.push(...expanded)
    }
  }
  if (!prereleaseAllowed(version, comparators)) return false
  return comparators.every((item) => satisfiesOp(version, item.op, item.sem))
}

/**
 * Whether `version` satisfies an npm-style range. `*`, `x`, and `workspace:*`
 * always match. Unknown ranges do not — callers treat that as a conflict.
 * Prerelease versions (alphas) do not satisfy a stable range such as `^0.2.0`.
 */
export function semverSatisfies(version, range) {
  const ver = parseSemver(version)
  if (ver === undefined) return false
  if (typeof range !== 'string') return false
  const raw = range.trim()
  if (raw === '' || raw === '*' || raw === 'x' || raw === 'X' || raw === 'latest') return true
  if (raw.startsWith('workspace:')) return true
  return raw.split(/\s*\|\|\s*/).some((part) => part.trim() !== '' && satisfiesComparatorSet(ver, part.trim()))
}

/**
 * Packages whose version tracks the harness release itself.
 *
 * Verified against the repo: every `@deepseek-ai/dsh-*` workspace package (402 of
 * them) and the `@deepseek-ai/dsh` CLI carry the harness version, so a plugin
 * pinning `@deepseek-ai/dsh-client-runtime@0.2.1` really is pinned to an old
 * harness and deserves a warning. Bare `dsh` / `deepseek-harness` / `harness` are
 * the legacy spellings of the same thing.
 *
 * Everything else runs on its own version line — `@deepseek-ai/cordis` 4.x,
 * `@deepseek-ai/schemastery` 3.x, `@deepseek-ai/cosmokit` 1.x, and third-party
 * `dsh-better-sidebar` 0.33.x / `dsh-context` 0.88.x / `dshmarket` 1.8x. Testing
 * those ranges against a harness tag can only ever fail. Matching on "the name
 * contains dsh/harness/deepseek" was exactly the bug that turned every update
 * into a wall of bogus "these plugins will break" warnings.
 *
 * Note `^dsh-` must NOT be included: that prefix is third-party plugin
 * territory (dsh-better-sidebar, dsh-context), not harness territory.
 */
const HARNESS_SYNCED_PEER = /^@deepseek-ai\/dsh(?:-|$)|^@deepseek-ai\/deepseek-harness$|^dsh$|^deepseek-harness$|^harness$/i

/** peerDependencies of one manifest that do not accept `targetVersion`.
 *  Only harness-synced packages are compared against the tag.
 *
 *  Independently versioned peers (cordis, schemastery, cosmokit, third-party
 *  `dsh-*` plugins) are deliberately NOT checked at all: their ranges say
 *  nothing about which harness tag is safe, so flagging them produced a wall of
 *  false conflicts on every update. There is no second validation pass. */
export function peerConflictsInManifest(manifest, targetVersion) {
  const peers = manifest && manifest.peerDependencies
  if (peers === null || typeof peers !== 'object') return []
  const parsed = parseSemver(targetVersion)
  if (parsed === undefined) return []
  // prerelease（如 0.2.3-alpha.1）按 node-semver 规则不满足任何「稳定版 range」，
  // 即使该 range 的本意明显包含这个版本（如 >=0.1.7-rc.1 <0.3.0-0）。这会产生大量
  // 假阳性，导致回退到 alpha 时误报一堆 peer 冲突。用去掉 prerelease 的稳定版本
  // 二次确认：只有稳定版也不满足，才算真正的冲突。
  const stableVersion = parsed.prerelease.length === 0
    ? targetVersion
    : `${parsed.major}.${parsed.minor}.${parsed.patch}`
  const conflicts = []
  for (const [name, range] of Object.entries(peers)) {
    if (typeof range !== 'string') continue
    if (!HARNESS_SYNCED_PEER.test(name)) continue
    if (!semverSatisfies(targetVersion, range) && !semverSatisfies(stableVersion, range)) {
      conflicts.push({ name, range, target: targetVersion })
    }
  }
  return conflicts
}

export function peerConflictMessages(conflicts, tag) {
  // 两类条目分开描述：`pinned` 是 profile 把某个 dsh 包钉死在旧版本（装完仍是旧的），
  // 其余是插件声明的 peer range 不接受目标版本。同一句话概括会让用户不知道该怎么办。
  const lines = conflicts.slice(0, 40).map((item) => (
    item.kind === 'pinned'
      ? `• ${item.profile} / ${item.plugin}: 钉在 ${item.range}，本次目标是 ${item.target}`
      : `• ${item.profile} / ${item.plugin}: ${item.dependency}@${item.range} 不满足 ${item.target}`
  ))
  const body = lines.join('\n')
  return {
    zh: `目标 ${tag} 与已安装插件的 peerDependency 或版本钉死项冲突（WorkBuddy 一类插件常把 harness / dsh 包钉在旧版本；被钉死的包更新后仍是旧版本，DSH 启动时会把依赖它的插件行禁用）。继续更新可能导致这些插件无法激活：\n${body}`,
    en: `Target ${tag} conflicts with installed plugins' peerDependencies or exact version pins (WorkBuddy-style pins on harness/dsh packages; a pinned package stays old after the update, and DSH disables the plugin rows that need it on boot). Continuing can leave those plugins unable to activate:\n${body}`,
    conflicts: conflicts.slice(0, 40),
  }
}

function readJson(file) {
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 1_000_000) return undefined
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function walkPluginManifests(dir, depth, out, visited = new Set()) {
  if (depth < 0 || !existsSync(dir)) return
  let realDir
  try { realDir = realpathSync(dir) } catch { return }
  if (visited.has(realDir)) return
  visited.add(realDir)
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue
    const subDir = join(dir, ent.name)
    if (ent.isSymbolicLink()) {
      try {
        if (!statSync(subDir).isDirectory()) continue
      } catch {
        continue
      }
    }
    const pkg = join(subDir, 'package.json')
    if (existsSync(pkg)) out.push(pkg)
    if (depth > 0) walkPluginManifests(subDir, depth - 1, out, visited)
  }
}

/** A dependency specifier that pins one exact version. Ranges (`^`, `~`, `*`)
 *  float to the target on the next install; only an exact pin survives it. */
const EXACT_VERSION_SPEC = /^=?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

/**
 * Harness-synced packages the profile has pinned to an exact version that is
 * not the one being installed.
 *
 * Reports only the ROOT cause: an entry in the profile's own manifest. A
 * transitive copy is always a consequence of one of these roots, so listing it
 * too ballooned the report to dozens of near-duplicate lines on the real
 * profiles here (22 vs 3) without adding an action the user could take.
 *
 * Why `!= targetVersion` is the right test rather than a peerDependency range:
 * `pnpm install` floats ranges to the new version but leaves exact pins exactly
 * where they were. So an exact pin at the old version is a package that will
 * still be old after a successful update — the real cause of the
 * `disabling profile plugin row` lines in the boot log.
 *
 * @param profileDir - installed profile directory.
 * @param targetVersion - harness version being installed (e.g. `0.2.3-alpha.3`).
 * @returns `{ profile, plugin, dependency, version }` entries, capped at 20.
 */
export function pinnedHarnessPackages(profileDir, targetVersion) {
  if (typeof profileDir !== 'string' || profileDir === '') return []
  if (typeof targetVersion !== 'string' || targetVersion === '') return []
  const profileJson = readJson(join(profileDir, 'package.json'))
  if (profileJson === undefined) return []
  const declared = profileJson.dependencies
  if (declared === null || typeof declared !== 'object') return []
  const pinned = []
  for (const [name, spec] of Object.entries(declared)) {
    if (pinned.length >= 20) break
    if (!HARNESS_SYNCED_PEER.test(name)) continue
    if (typeof spec !== 'string' || !EXACT_VERSION_SPEC.test(spec.trim())) continue
    const version = spec.trim().replace(/^=/, '')
    if (version === targetVersion) continue
    pinned.push({ name, version })
  }
  return pinned
}

/**
 * Scan each profile's ENABLED bundles for harness peer conflicts with the
 * target tag. A plugin that is installed but not enabled (present in
 * `dependencies` but absent from `dsh.profile.bundles`) cannot affect the
 * running DSH, so it must not block or warn about a version switch.
 * Returns `{ profile, plugin, dependency, range, target }`, plus one entry per
 * harness package the profile pins to another exact version (`kind: 'pinned'`,
 * see {@link pinnedHarnessPackages}) — that second family is invisible to a
 * peerDependency check yet is what actually took three MCP servers offline.
 * Missing directories yield `[]` — alphas are not blocked just because no
 * profile is installed.
 */
export function scanProfilePeerConflicts(targetTag, profilesDir) {
  const version = harnessVersionFromTag(targetTag)
  if (version === undefined || typeof profilesDir !== 'string' || profilesDir === '') return []
  if (!existsSync(profilesDir)) return []
  let profiles
  try { profiles = readdirSync(profilesDir, { withFileTypes: true }) } catch { return [] }
  const conflicts = []
  for (const ent of profiles) {
    if (!ent.isDirectory()) continue
    if (conflicts.length >= 40) break
    const profileDir = join(profilesDir, ent.name)
    const profilePkg = join(profileDir, 'package.json')
    const profileJson = readJson(profilePkg)
    if (profileJson === undefined) continue
    // Only bundles listed in dsh.profile.bundles are actually enabled.
    // A bare dependency that is not a bundle is installed but inactive.
    const enabled = new Set(
      Array.isArray(profileJson.dsh?.profile?.bundles) ? profileJson.dsh.profile.bundles : [],
    )
    if (enabled.size === 0) continue
    const seen = new Set()
    const files = []
    walkPluginManifests(join(profileDir, 'plugins'), 2, files)
    // Scan only enabled bundles' own package.json under node_modules.
    for (const dep of enabled) {
      const depPkg = join(profileDir, 'node_modules', dep, 'package.json')
      if (existsSync(depPkg)) files.push(depPkg)
    }
    for (const file of files) {
      if (seen.has(file) || conflicts.length >= 40) continue
      seen.add(file)
      const json = readJson(file)
      if (json === undefined) continue
      // A plugin manifest is relevant only if its declared name is an enabled
      // bundle. Profiles may keep plugin dirs that are installed but disabled.
      if (typeof json.name === 'string' && json.name !== '' && !enabled.has(json.name)) continue
      for (const item of peerConflictsInManifest(json, version)) {
        conflicts.push({
          profile: ent.name,
          plugin: typeof json.name === 'string' && json.name !== '' ? json.name : ent.name,
          dependency: item.name,
          range: item.range,
          target: item.target,
        })
        if (conflicts.length >= 40) break
      }
    }
    // Exact pins in the profile manifest: an install cannot move these, so the
    // package stays on the old version after the update. Reported after the peer
    // entries so the direct, unambiguous pins stay at the top of the list.
    if (conflicts.length < 40) {
      for (const item of pinnedHarnessPackages(profileDir, version)) {
        conflicts.push({
          profile: ent.name,
          plugin: item.name,
          dependency: item.name,
          range: item.version,
          target: version,
          kind: 'pinned',
        })
        if (conflicts.length >= 40) break
      }
    }
  }
  return conflicts
}

/**
 * Bundles a target tag *newly introduces* that a profile has not enabled.
 *
 * The subtle part is "newly introduces". Comparing the target against the profile
 * alone is wrong: a healthy profile intentionally leaves lots of bundles off —
 * `dsh-headless` / `dsh-acp-app` / `dsh-sdk-app` are mutually exclusive run
 * shapes, and the IM connectors (feishu, dingtalk, notion, …) are opt-in. On this
 * machine 17 such bundles were already unenabled at alpha.2. Reporting all of
 * them, and worse auto-enabling all of them, would change how DSH boots.
 *
 * So the comparison is target-vs-current-revision: only packages the target ships
 * and the checkout (HEAD) does not are worth mentioning. A capability added by
 * this update, and nothing else.
 *
 * @param repoDir - harness checkout the target will be checked out from.
 * @param targetTag - tag about to be checked out.
 * @param profilesDir - directory holding the profiles.
 * @returns `{ profile, bundle }` entries, capped at 20.
 */
export function missingProfileBundles(repoDir, targetTag, profilesDir) {
  if (typeof repoDir !== 'string' || repoDir === '') return []
  if (typeof targetTag !== 'string' || parseTag(targetTag) === undefined) return []
  if (typeof profilesDir !== 'string' || profilesDir === '') return []
  if (!existsSync(profilesDir)) return []
  // Which bundle-looking packages does the target ship that HEAD does not?
  // (target-vs-HEAD, NOT target-vs-profile — see the doc comment.)
  let shipped
  try {
    const inTarget = shippedBundleNames(repoDir, targetTag)
    const inHead = shippedBundleNames(repoDir, 'HEAD')
    const known = new Set(inHead)
    shipped = inTarget.filter((name) => !known.has(name))
  } catch {
    return []
  }
  if (shipped.length === 0) return []
  let profiles
  try { profiles = readdirSync(profilesDir, { withFileTypes: true }) } catch { return [] }
  const missing = []
  for (const ent of profiles) {
    if (!ent.isDirectory()) continue
    if (missing.length >= 20) break
    const profileJson = readJson(join(profilesDir, ent.name, 'package.json'))
    if (profileJson === undefined) continue
    const enabled = new Set(
      Array.isArray(profileJson.dsh?.profile?.bundles) ? profileJson.dsh.profile.bundles : [],
    )
    for (const name of shipped) {
      if (missing.length >= 20) break
      if (enabled.has(name)) continue
      missing.push({ profile: ent.name, bundle: name })
    }
  }
  return missing
}

/** Workspace manifests in this repo. Only these two layouts exist, so every
 *  lookup below greps this narrow set instead of the whole tree. */
const MANIFEST_PATHS = ['packages/*/*/package.json', 'apps/*/package.json']

function gitOut(repoDir, args) {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8', timeout: 20_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  })
}

/**
 * Resolve a revision to a commit SHA.
 *
 * Every cache below is keyed on the SHA rather than the name, because 'HEAD' is
 * a moving reference: within one process a checkout changes what it means, and
 * keying on the name would serve results computed for the previous revision
 * (exactly the case of a failed update that is retried without a restart).
 */
function resolveRevision(repoDir, rev) {
  const key = `${repoDir}\u0000${String(rev)}`
  const cached = revisionCache.get(key)
  if (cached !== undefined) return cached
  let resolved
  try { resolved = gitOut(repoDir, ['rev-parse', '--verify', `${String(rev)}^{commit}`]).trim() } catch { resolved = String(rev) }
  revisionCache.set(key, resolved)
  return resolved
}

/**
 * `rev name → commit SHA`, per process.
 *
 * Resolving spawns a git process (~30 ms here). Callers ask about the same
 * handful of revisions thousands of times — once per bundle per profile — so
 * without this cache the process spawns alone dominated the 3.8 s a bundle plan
 * still took after the lookups themselves became O(1).
 */
const revisionCache = new Map()

function parseJson(text) {
  try { return JSON.parse(text) } catch { return undefined }
}

/**
 * Read several blobs of one revision with a single `git cat-file --batch`.
 *
 * The obvious per-file `git show` costs ~80 ms on this machine: fine for one
 * file, 4+ seconds for fifty of them. One batch process answers all of them in
 * roughly the time of a single call. Missing objects yield `undefined` in the
 * same position so callers can keep zip()-style order.
 *
 * @param repoDir - harness checkout.
 * @param rev - revision the blobs come from.
 * @param rels - repo-relative paths, in the order results should come back.
 * @returns one JSON-parsed body (or undefined) per input path.
 */
function readBlobs(repoDir, rev, rels) {
  if (!Array.isArray(rels) || rels.length === 0) return []
  let output
  try {
    output = execFileSync('git', ['-C', repoDir, 'cat-file', '--batch'], {
      encoding: 'utf8',
      input: rels.map((rel) => `${rev}:${rel}`).join('\n') + '\n',
      timeout: 20_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch {
    return rels.map(() => undefined)
  }
  const bodies = []
  let pos = 0
  while (pos < output.length && bodies.length < rels.length) {
    const headerEnd = output.indexOf('\n', pos)
    if (headerEnd < 0) break
    const header = output.slice(pos, headerEnd)
    pos = headerEnd + 1
    const parts = header.split(' ')
    // "<sha> blob <size>" / "<sha> missing" / "<sha> ambiguous"
    if (parts[1] !== 'blob') { bodies.push(undefined); continue }
    const size = Number(parts[2])
    if (!Number.isFinite(size)) { bodies.push(undefined); continue }
    bodies.push(parseJson(output.slice(pos, pos + size)))
    pos += size + 1
  }
  while (bodies.length < rels.length) bodies.push(undefined)
  return bodies
}

/**
 * Map `package name → repo-relative manifest path` for one revision.
 *
 * Built from a single `git grep -n '"name":'` over the workspace manifests
 * (~0.2 s for 450 files), then cached per commit. The previous approach asked
 * git once per bundle name, which cost 23 s per plan on the real repo — the
 * plan runs twice before every update, so the user paid that before anything
 * started.
 *
 * Only the *first* `"name"` of each manifest is kept: package.json always
 * declares its own name near the top, while nested occurrences belong to
 * objects such as `author` / `publishConfig`.
 */
const manifestNameIndexCache = new Map()

function manifestNameIndex(repoDir, rev) {
  const resolved = resolveRevision(repoDir, rev)
  const cacheKey = `${repoDir}\u0000${resolved}`
  const cached = manifestNameIndexCache.get(cacheKey)
  if (cached !== undefined) return cached
  const index = new Map()
  let matches = ''
  try {
    matches = gitOut(repoDir, ['grep', '-n', '"name":', resolved, '--', ...MANIFEST_PATHS])
  } catch {
    matches = ''
  }
  for (const line of matches.split(/\r?\n/)) {
    if (line === '') continue
    // "<rev>:<path>:<line>:<text>" — path may itself contain ':'.
    const first = line.indexOf(':')
    if (first < 0) continue
    const second = line.indexOf(':', first + 1)
    if (second < 0) continue
    const rel = line.slice(first + 1, second)
    if (index.has(rel)) continue
    const found = /"name"\s*:\s*"([^"]+)"/.exec(line.slice(second + 1))
    if (found !== null) index.set(rel, found[1])
  }
  const byName = new Map()
  for (const [rel, name] of index) if (!byName.has(name)) byName.set(name, rel)
  manifestNameIndexCache.set(cacheKey, byName)
  return byName
}

/**
 * Names of `@deepseek-ai/dsh-*` workspace packages that a revision ships as
 * profile bundles (a manifest carrying a `dsh.bundle` block).
 *
 * Performance matters: callers compare two revisions and this repo has 400+
 * workspace packages. One `git show` per package cost ~4.5 s, so `git grep`
 * first narrows the candidates to the handful of manifests that mention a
 * bundle patch, and the per-file read only runs for those. Results are cached
 * per (repo, revision) because one update asks about HEAD and the target twice.
 *
 * A recursive `git ls-tree` is NOT usable here: this repo's tracked-file listing
 * exceeds Node's default 1 MB `maxBuffer`, so `execFileSync` threw ENOBUFS and
 * every answer silently became "no bundles".
 */
const bundleNamesCache = new Map()

function shippedBundleNames(repoDir, rev) {
  const resolved = resolveRevision(repoDir, rev)
  const cacheKey = `${repoDir}\u0000${resolved}`
  const cached = bundleNamesCache.get(cacheKey)
  if (cached !== undefined) return cached
  // Bundles live in bundle/, connector/, experimental/, preset/ and subagent/,
  // so narrow by content (the patch field) rather than by directory.
  let candidates = []
  try {
    candidates = gitOut(repoDir, ['grep', '-l', '"patch":', resolved, '--', ...MANIFEST_PATHS])
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.slice(line.indexOf(':') + 1))
  } catch {
    candidates = []
  }
  const names = []
  for (const body of readBlobs(repoDir, resolved, candidates)) {
    // readBlobs already parses; parsing again would throw and silently yield [].
    const json = body
    if (json === undefined) continue
    if (!json || typeof json.name !== 'string') continue
    if (!json.name.startsWith('@deepseek-ai/dsh-')) continue
    if (!json.dsh || typeof json.dsh !== 'object' || !json.dsh.bundle) continue
    names.push(json.name)
  }
  bundleNamesCache.set(cacheKey, names)
  return names
}

/**
 * Profile bundles that an older target tag no longer ships.
 *
 * Switching back to an older tag drops packages that only exist in the newer
 * one. Those names usually stay in `dsh.profile.bundles`, so the next boot logs a
 * confusing `skipping profile bundle "<name>": cannot resolve` warning even
 * though the user did nothing wrong. Surfacing the names before the switch turns
 * a mystery startup warning into an expected consequence of the rollback.
 *
 * Only `@deepseek-ai/dsh-*` names are considered, and only when the current
 * checkout really ships that workspace package while the target tag does not.
 * npm-installed third-party plugins live outside the repo and are never reported.
 *
 * @param repoDir - harness checkout the target will be checked out from.
 * @param targetTag - tag about to be checked out.
 * @param profilesDir - directory holding the profiles.
 * @returns `{ profile, bundle }` entries, capped at 40.
 */
export function disappearingProfileBundles(repoDir, targetTag, profilesDir) {
  if (typeof repoDir !== 'string' || repoDir === '') return []
  if (typeof targetTag !== 'string' || parseTag(targetTag) === undefined) return []
  if (typeof profilesDir !== 'string' || profilesDir === '') return []
  if (!existsSync(profilesDir)) return []
  let profiles
  try { profiles = readdirSync(profilesDir, { withFileTypes: true }) } catch { return [] }
  const gone = []
  for (const ent of profiles) {
    if (!ent.isDirectory()) continue
    if (gone.length >= 40) break
    const profileJson = readJson(join(profilesDir, ent.name, 'package.json'))
    if (profileJson === undefined) continue
    const bundles = Array.isArray(profileJson.dsh?.profile?.bundles) ? profileJson.dsh.profile.bundles : []
    for (const name of bundles) {
      if (gone.length >= 40) break
      if (typeof name !== 'string' || !name.startsWith('@deepseek-ai/dsh-')) continue
      // 当前 revision 提供、而目标 revision 没有 → 回退后它就会消失。
      // 两边都用 git 查，不看工作目录：本函数在 checkout 之前调用，且工作树
      // 可能已经被切到旧版本，看磁盘会得出错误结论。
      const inHead = workspacePackageRelPath(repoDir, 'HEAD', name)
      if (inHead === undefined) continue
      if (workspacePackageRelPath(repoDir, targetTag, name) !== undefined) continue
      gone.push({ profile: ent.name, bundle: name })
    }
  }
  return gone
}

/**
 * Repo-relative manifest path of a workspace package present in `rev`.
 *
 * Reads the tree through git rather than the working directory: this runs
 * *before* the checkout, and the working directory may already be at the older
 * revision (or dirty). Querying the revision itself is the only reliable way to
 * answer "does this revision ship that package".
 *
 * Only `packages/<group>/<pkg>` and `apps/<app>` are considered, which is where
 * every workspace package in this repo lives.
 */
function workspacePackageRelPath(repoDir, rev, name) {
  if (typeof rev !== 'string' || rev === '') return undefined
  return manifestNameIndex(repoDir, rev).get(name)
}

/**
 * Rewrite a profile's `dsh.profile.bundles` list, preserving everything else.
 *
 * Only that one array is touched: dependencies, other `dsh` fields and the key
 * order of the manifest survive verbatim, and the file is written through a
 * temp file + rename so an interrupted update cannot leave a truncated
 * package.json behind (that file is how the profile boots).
 *
 * Formatting matches DSH's own `saveManifest` (2-space JSON + trailing newline)
 * so a later `dsh plugin` run sees no spurious diff.
 *
 * @param profileDir - absolute profile directory.
 * @param transform - receives the current list, returns the desired list.
 * @returns what changed, or undefined when the file is unreadable or unchanged.
 */
export function updateProfileBundles(profileDir, transform) {
  if (typeof profileDir !== 'string' || profileDir === '') return undefined
  const file = join(profileDir, 'package.json')
  const manifest = readJson(file)
  if (manifest === undefined) return undefined
  const current = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const next = transform(current.slice())
  if (!Array.isArray(next)) return undefined
  const added = next.filter((name) => !current.includes(name))
  const removed = current.filter((name) => !next.includes(name))
  if (added.length === 0 && removed.length === 0) return undefined
  manifest.dsh = manifest.dsh ?? {}
  manifest.dsh.profile = manifest.dsh.profile ?? {}
  manifest.dsh.profile.bundles = next
  const tmp = join(profileDir, `.package.json.dsh-update-${process.pid}.tmp`)
  // 保留原文件权限：把 0644 悄悄收紧成 0600 会让「别的工具/别的用户能否读」
  // 发生变化，而这里只是一次 bundle 列表编辑，不该顺带改权限。
  let mode
  try { mode = statSync(file).mode & 0o777 } catch { mode = undefined }
  try {
    writeFileSync(tmp, JSON.stringify(manifest, undefined, 2) + '\n', mode === undefined ? undefined : { mode })
    if (mode !== undefined) {
      try { chmodSync(tmp, mode) } catch { /* 平台不支持就交给 umask */ }
    }
    renameSync(tmp, file)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* temp cleanup best effort */ }
    throw error
  }
  return { added, removed }
}

/**
 * Drop bundles from a profile that the target revision no longer ships, so the
 * next boot no longer logs `skipping profile bundle "<name>"`.
 *
 * Deliberately conservative: only `@deepseek-ai/dsh-*` names are eligible (a
 * third-party bundle missing from the harness repo is not evidence of anything),
 * and a name is removed only when git confirms the current revision has it while
 * the target does not. Anything unexpected leaves the list untouched.
 *
 * @param repoDir - harness checkout that is about to be switched.
 * @param targetTag - tag being checked out.
 * @param profilesDir - directory holding the profiles.
 * @returns `{ profile, added, removed }` for profiles that actually changed.
 */
/**
 * Compute (without writing) the bundle-list edits a profile needs for a target.
 *
 * Split out from the writing step so the caller can decide *when* to touch the
 * user's file: the plan is produced before the checkout, and only applied after
 * the checkout (and its build) has succeeded. Writing before the switch would
 * leave a profile describing a version that was never installed whenever the
 * run is refused by a gate, fails to build, or is rolled back.
 *
 * @param repoDir - harness checkout that is about to be switched.
 * @param targetTag - tag being checked out.
 * @param profilesDir - directory holding the profiles.
 * @param mode - 'prune' drops bundles the target no longer ships; 'enable' adds
 *   bundles the target newly introduces. Prune is the safe, warning-removing
 *   direction; enable changes what the profile loads and should be user-visible.
 * @returns `{ profile, dir, added, removed }` entries (no file written).
 */
export function planProfileBundles(repoDir, targetTag, profilesDir, mode) {
  if (typeof targetTag !== 'string' || parseTag(targetTag) === undefined) return []
  if (mode !== 'prune' && mode !== 'enable') return []
  const items = mode === 'prune'
    ? disappearingProfileBundles(repoDir, targetTag, profilesDir)
    : missingProfileBundles(repoDir, targetTag, profilesDir)
  if (items.length === 0) return []
  const byProfile = new Map()
  for (const item of items) {
    if (!item.bundle.startsWith('@deepseek-ai/dsh-')) continue
    if (!byProfile.has(item.profile)) byProfile.set(item.profile, new Set())
    byProfile.get(item.profile).add(item.bundle)
  }
  const plan = []
  for (const [profile, selected] of byProfile) {
    const dir = join(profilesDir, profile)
    const manifest = readJson(join(dir, 'package.json'))
    if (manifest === undefined) continue
    const current = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
    const added = mode === 'enable' ? [...selected].filter((name) => !current.includes(name)) : []
    const removed = mode === 'prune' ? current.filter((name) => selected.has(name)) : []
    if (added.length === 0 && removed.length === 0) continue
    plan.push({ profile, dir, added, removed })
  }
  return plan
}

/**
 * Apply a {@link planProfileBundles} result, returning an undo record.
 *
 * The caller must keep the returned `undo` and call it if the surrounding
 * operation fails afterwards — that pairing is the whole point: a profile edit is
 * only meaningful once the version it describes is actually installed.
 *
 * @param plan - entries from {@link planProfileBundles}.
 * @returns `{ applied, undo }` where `undo()` restores the previous lists.
 */
export function applyProfileBundlePlan(plan) {
  const applied = []
  const previous = []
  for (const entry of plan) {
    try {
      // Snapshot first so a partially applied plan can still be undone.
      const manifest = readJson(join(entry.dir, 'package.json'))
      const before = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles.slice() : []
      previous.push({ dir: entry.dir, bundles: before })
      const result = updateProfileBundles(entry.dir, (list) => {
        const drop = new Set(entry.removed)
        const kept = list.filter((name) => !drop.has(name))
        for (const name of entry.added) if (!kept.includes(name)) kept.push(name)
        return kept
      })
      if (result !== undefined) applied.push({ ...entry, added: result.added, removed: result.removed })
    } catch { /* 该 profile 写不进去：保持原状，不影响其它 profile */ }
  }
  // 持久化一份：默认更新路径结束时本进程会退出，helper 回滚时读这份还原。
  if (previous.length > 0) writeProfileUndoJournal(previous)
  const undo = () => {
    for (const snapshot of previous) {
      try {
        updateProfileBundles(snapshot.dir, (list) => {
          // Restore exactly what was there before.
          if (list.length === snapshot.bundles.length && list.every((n, i) => n === snapshot.bundles[i])) return list
          return snapshot.bundles.slice()
        })
      } catch { /* 还原失败只能留痕；调用方会写日志 */ }
    }
    clearProfileUndoJournal()
  }
  return { applied, undo }
}

/**
 * Where the "these profile edits may need undoing" snapshot lives.
 *
 * The in-memory undo only survives as long as this process does. The default
 * post-update path (`autoRestart` + boot-verify helper) ends with THIS process
 * exiting, and the helper can still decide the new build is unhealthy and roll
 * the git tree back — at that point an in-memory undo is gone. So the snapshot is
 * also written to a file the helper can read.
 */
/** Path of the marker the restart helper leaves when it gave up. */
function restartFailureMarkerPath() {
  return join(homedir(), '.dsh', 'restart-failed.json')
}

/**
 * Read a recent marker without consuming it. Stale or malformed markers are
 * removed here so they cannot resurface; a live marker stays on disk until the
 * UI acknowledges that it actually displayed the warning (see
 * clearRestartFailureMarker). That keeps a visible /status response which the
 * client discards (for example because the panel was closed mid-request) from
 * silently eating the one-shot warning.
 *
 * @returns `{ at, reason, command }` for a recent marker, else undefined.
 */
export function peekRestartFailureMarker(maxAgeMs = 30 * 60_000) {
  const path = restartFailureMarkerPath()
  let payload
  try {
    payload = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // Always consume unreadable/stale markers: they must not resurface.
    try { rmSync(path, { force: true }) } catch { /* read-only home: harmless */ }
    return undefined
  }
  const at = typeof payload?.at === 'string' ? payload.at : undefined
  const when = at !== undefined ? Date.parse(at) : NaN
  if (!Number.isFinite(when) || Date.now() - when > maxAgeMs) {
    try { rmSync(path, { force: true }) } catch { /* read-only home: harmless */ }
    return undefined
  }
  return {
    at,
    reason: typeof payload.reason === 'string' ? payload.reason : '',
    command: typeof payload.command === 'string' ? payload.command : '',
  }
}

/**
 * Remove the marker after the UI displayed it. When `expectedAt` is given,
 * only the marker written at that instant is removed, so a late acknowledgement
 * cannot erase a newer restart failure.
 */
export function clearRestartFailureMarker(expectedAt) {
  const path = restartFailureMarkerPath()
  if (typeof expectedAt === 'string' && expectedAt !== '') {
    try {
      const payload = JSON.parse(readFileSync(path, 'utf8'))
      if (payload?.at !== expectedAt) return false
    } catch {
      return false
    }
  }
  try {
    rmSync(path, { force: true })
    return true
  } catch { /* read-only home: harmless */
    return false
  }
}

/**
 * Read (and consume) the marker the restart helper leaves when it gave up.
 * Kept for callers that want the old read-and-delete behaviour in one step.
 *
 * @returns `{ at, reason, command }` for a recent marker, else undefined.
 */
export function takeRestartFailureMarker(maxAgeMs = 30 * 60_000) {
  const marker = peekRestartFailureMarker(maxAgeMs)
  try { rmSync(restartFailureMarkerPath(), { force: true }) } catch { /* read-only home: harmless */ }
  return marker
}

export function profileUndoJournalPath() {
  return join(homedir(), '.dsh', 'profile-bundles-undo.json')
}

/**
 * Persist an undo snapshot so a detached helper can restore it after this process
 * is gone.
 *
 * @param entries - `{ dir, bundles }[]` captured before the edit.
 * @returns the journal path, or undefined when it could not be written.
 */
export function writeProfileUndoJournal(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return undefined
  const path = profileUndoJournalPath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ at: new Date().toISOString(), entries }, undefined, 2) + '\n', { mode: 0o600 })
    return path
  } catch {
    return undefined
  }
}

/** Remove the undo journal — called once the update is known to be good. */
export function clearProfileUndoJournal() {
  try { rmSync(profileUndoJournalPath(), { force: true }) } catch { /* nothing to clear */ }
}

/**
 * Restore every profile bundle list recorded in the undo journal.
 *
 * Safe to call from a helper after a rollback: a missing or unreadable journal is
 * simply "nothing to do".
 *
 * @returns `{ restored, errors }` — profile dirs actually reverted.
 */
export function restoreProfileUndoJournal() {
  const path = profileUndoJournalPath()
  let payload
  try {
    payload = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { restored: [], errors: [] }
  }
  const entries = Array.isArray(payload?.entries) ? payload.entries : []
  const restored = []
  const errors = []
  for (const entry of entries) {
    if (typeof entry?.dir !== 'string' || !Array.isArray(entry.bundles)) continue
    try {
      updateProfileBundles(entry.dir, (list) => {
        if (list.length === entry.bundles.length && list.every((name, i) => name === entry.bundles[i])) return list
        return entry.bundles.slice()
      })
      restored.push(entry.dir)
    } catch (error) {
      errors.push(`${entry.dir}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  clearProfileUndoJournal()
  return { restored, errors }
}

export function resolveProfilesDir(config, env = process.env, home = homedir()) {
  if (config && typeof config.profilesDir === 'string' && config.profilesDir !== '') return config.profilesDir
  if (env && typeof env.DSH_UPDATE_PROFILES_DIR === 'string' && env.DSH_UPDATE_PROFILES_DIR !== '') {
    return env.DSH_UPDATE_PROFILES_DIR
  }
  return join(home, '.dsh', 'profiles')
}

export function resolveRequiredPaths(config, env = process.env) {
  if (config && Array.isArray(config.requiredPaths)) {
    return config.requiredPaths.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
  }
  if (env && env.DSH_UPDATE_REQUIRED_PATHS !== undefined) {
    return String(env.DSH_UPDATE_REQUIRED_PATHS).split(',').map((item) => item.trim()).filter((item) => item !== '')
  }
  return [...DEFAULT_REQUIRED_PATHS]
}

export function resolveOrphanLibRoots(config) {
  if (config && Array.isArray(config.orphanLibRoots)) {
    return config.orphanLibRoots.filter((item) => typeof item === 'string' && /^[A-Za-z0-9._-]+$/.test(item))
  }
  return [...DEFAULT_ORPHAN_LIB_ROOTS]
}

export function resolvePeerConflictPolicy(config) {
  const value = config && config.peerConflictPolicy
  if (value === 'block' || value === 'ignore' || value === 'confirm') return value
  return 'confirm'
}

export function resolveBootHealthWindowMs(config) {
  const value = config && config.bootHealthWindowMs
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 120_000) return value
  return 15_000
}

/** Relative path safe to join onto the repo and to pass to `git cat-file`. */
export function isSafeRepoRelPath(input) {
  if (typeof input !== 'string' || input === '' || input.length > 240) return false
  if (input.includes('\\') || input.includes('\0') || input.includes(':')) return false
  if (input.startsWith('/') || input.startsWith('~') || input.endsWith('/')) return false
  if (/^[a-zA-Z]:/.test(input)) return false
  const parts = input.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('..'))) return false
  return true
}

/** Git rev / tag we are willing to interpolate into `rev:path`. */
export function isSafeRev(rev) {
  return typeof rev === 'string'
    && rev !== ''
    && rev.length <= 200
    && !rev.startsWith('-')
    && /^[A-Za-z0-9._^/~-]+$/.test(rev)
    && !rev.includes('..')
}

/** True when `rev:relPath` exists in the repo (blob or tree). */
export function revisionHasPath(repoDir, rev, relPath) {
  if (!isSafeRepoRelPath(relPath) || !isSafeRev(rev)) return false
  try {
    execFileSync('git', ['-C', repoDir, 'cat-file', '-e', `${rev}:${relPath}`], {
      stdio: 'ignore',
      env: GIT_ENV,
      timeout: 30_000,
      // Windows：不设这个，每条 git 都会弹一个 cmd 控制台窗口。
      windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

export function missingRequiredPaths(repoDir, rev, paths) {
  const missing = []
  const invalid = []
  const list = Array.isArray(paths) ? paths : []
  for (const item of list) {
    if (!isSafeRepoRelPath(item)) {
      invalid.push(String(item))
      continue
    }
    if (!revisionHasPath(repoDir, rev, item)) missing.push(item)
  }
  return { missing, invalid }
}

export function tagHealthMessages(tag, missing) {
  const list = missing.join(', ')
  const contextMenu = missing.some((item) => item.includes('ui-context-menu') || item.includes('contextMenus'))
  if (contextMenu) {
    return {
      zh: `已拒绝检出 ${tag}：目标 tag 中不存在 ${list}。该版本没有 contextMenus 服务（没有 packages/client/ui-context-menu，也就没有 provide("contextMenus")）。若磁盘上仍留着上一版 gitignore 的 lib/，旧产物还会注入 contextMenus，Web UI 会停在 “Failed to load plugins / N entries did not activate”。默认拒绝检出。只有在你明确接受 Web UI 损坏时才应覆盖。`,
      en: `Refusing to check out ${tag}: missing ${list}. This tag does not ship the contextMenus service (no packages/client/ui-context-menu, so nothing calls provide("contextMenus")). Stale gitignored lib/ from the previous checkout can still inject contextMenus, and the web UI then sticks on “Failed to load plugins / N entries did not activate”. Override only if you accept a broken web UI.`,
    }
  }
  return {
    zh: `已拒绝检出 ${tag}：目标 tag 缺少必要路径 ${list}。继续更新可能导致 Web UI 无法加载插件。`,
    en: `Refusing to check out ${tag}: required path(s) missing (${list}). Checking out would risk a broken web UI.`,
  }
}

/** Package directory (not the `lib` child) under an allowed root, no traversal. */
export function isWhitelistedPackageRel(rel, roots) {
  if (typeof rel !== 'string') return false
  const norm = rel.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (norm === '' || norm.startsWith('/') || norm.includes('\0') || norm.includes(':')) return false
  if (/^[a-zA-Z]:/.test(norm)) return false
  const parts = norm.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('..'))) return false
  if (!Array.isArray(roots) || !roots.includes(parts[0])) return false
  if (parts.length < 2) return false
  return true
}

export function isSafeLibRel(rel, roots) {
  if (typeof rel !== 'string' || !rel.endsWith('/lib')) return false
  return isWhitelistedPackageRel(rel.slice(0, -'/lib'.length), roots)
}

/** Package dirs whose package.json existed before and does not exist now. */
export function orphanPackageLibRels(oldDirs, newDirs, roots) {
  const next = new Set(Array.isArray(newDirs) ? newDirs : [])
  const allow = Array.isArray(roots) ? roots : []
  const out = []
  if (!Array.isArray(oldDirs)) return out
  for (const dir of oldDirs) {
    if (typeof dir !== 'string' || next.has(dir)) continue
    if (!isWhitelistedPackageRel(dir, allow)) continue
    out.push(`${dir}/lib`)
  }
  return out
}

export function packageDirsFromListing(text) {
  if (typeof text !== 'string' || text === '') return []
  const dirs = []
  for (const line of text.split(/\r?\n/)) {
    const path = line.trim().replace(/\\/g, '/')
    if (!path.endsWith('/package.json')) continue
    const dir = path.slice(0, -'/package.json'.length)
    if (dir === '' || dir.includes('..') || dir.startsWith('/')) continue
    dirs.push(dir)
  }
  return dirs
}

export function listPackageDirs(repoDir, rev) {
  if (!isSafeRev(rev)) return []
  try {
    // maxBuffer 必须显式放大：本仓库的 tracked 文件清单超过 Node 默认的 1MB，
    // 默认值会让 execFileSync 抛 ENOBUFS，被下面的 catch 吞成 `[]`，于是
    // checkout 时把「列不出来」当成「旧树没有包」，orphan lib/ 清理被静默跳过
    // （实测过：修复前这里对真实仓库恒定返回空数组）。
    const output = execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '--name-only', rev], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: GIT_ENV,
      timeout: 60_000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    })
    return packageDirsFromListing(output)
  } catch {
    return []
  }
}

function isLexicalInside(root, abs) {
  const rel = relative(root, abs)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Delete `<package>/lib` for packages present in `oldDirs` but not `newDirs`,
 * and only under `roots` (default packages/ and apps/). Symlinks are unlinked,
 * never followed. Paths that escape the repo are rejected and left untouched.
 */
export function removeOrphanLibsOnDisk(repoDir, oldDirs, newDirs, roots) {
  const removed = []
  const rejected = []
  const errors = []
  const root = resolve(repoDir)
  let realRoot = root
  try { realRoot = realpathSync(root) } catch { /* keep lexical root */ }
  for (const rel of orphanPackageLibRels(oldDirs, newDirs, roots)) {
    if (!isSafeLibRel(rel, roots)) {
      rejected.push(rel)
      continue
    }
    const abs = resolve(root, rel)
    if (!isLexicalInside(root, abs)) {
      rejected.push(rel)
      continue
    }
    if (!existsSync(abs)) continue
    let stat
    try { stat = lstatSync(abs) } catch (error) {
      errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (stat.isSymbolicLink()) {
      try {
        rmSync(abs, { recursive: false, force: true })
        removed.push(rel)
      } catch (error) {
        errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`)
      }
      continue
    }
    if (!stat.isDirectory()) {
      rejected.push(rel)
      continue
    }
    let real
    try { real = realpathSync(abs) } catch (error) {
      errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (!isLexicalInside(realRoot, real)) {
      rejected.push(rel)
      continue
    }
    try {
      rmSync(abs, { recursive: true, force: true })
      removed.push(rel)
    } catch (error) {
      errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { removed, rejected, errors }
}

/**
 * Boot-log signals that mean the new web UI did not come up healthy.
 * Matches the harness failure mode: plugins stuck on a missing service.
 */
export function bootLogFailureReason(text) {
  if (typeof text !== 'string' || text === '') return undefined
  for (const line of text.split(/\r?\n/)) {
    // Helper notes share the log file. Only the harness process output counts.
    if (line.includes('[dsh-update]')) continue
    // "0 entries did not activate" is a clean boot summary; any other hit is a failure.
    if (/did not activate/i.test(line) && !/\b0 entries did not activate/i.test(line)) return 'did not activate'
    if (/failed to load plugins/i.test(line)) return 'Failed to load plugins'
    if (/HARNESS/i.test(line) && /plugin/i.test(line) && /fail/i.test(line)) return 'HARNESS plugin load failure'
  }
  return undefined
}

const NPM_HARNESS_PATH_RE = /(?:^|\/)node_modules\/@deepseek-ai\/dsh(?:-cli)?(?:\/|$)/
const HARNESS_ROOT_PKG_NAMES = new Set(['@deepseek-ai/dsh-root', 'deepseek-harness'])
const HARNESS_CLI_PKG_NAMES = new Set(['@deepseek-ai/dsh', '@deepseek-ai/dsh-cli'])
const HARNESS_ORIGIN_RE = /[:/]deepseek-harness(?:\.git)?$/i

/**
 * Whether `argv1` (or its resolved realpath) points inside an npm-installed
 * `@deepseek-ai/dsh` or `@deepseek-ai/dsh-cli` package rather than a git checkout.
 */
export function isNpmInstalledHarness(argv1 = process.argv[1]) {
  if (typeof argv1 !== 'string' || argv1 === '') return false
  const norm = (value) => String(value).replace(/\\/g, '/')
  if (NPM_HARNESS_PATH_RE.test(norm(argv1))) return true
  try {
    const real = realpathSync(argv1)
    if (NPM_HARNESS_PATH_RE.test(norm(real))) return true
  } catch { /* ignore unresolvable entry path */ }
  return false
}

/**
 * Verify that `repoDir` is a git checkout belonging to deepseek-harness
 * (official or fork) and not an npm-installed copy or unrelated repository.
 */
export function verifyHarnessRepo(repoDir, opts = {}) {
  const isNpmInstall = opts && opts.isNpmInstall === true
  if (typeof repoDir !== 'string' || repoDir === '' || !existsSync(join(repoDir, '.git'))) {
    if (isNpmInstall) {
      return {
        ok: false,
        code: 'npm-install',
        error: `not a git checkout (installed via npm): ${repoDir}`,
      }
    }
    return {
      ok: false,
      code: 'not-git',
      error: `not a git checkout: ${repoDir}`,
    }
  }
  if (opts && opts.allowUnverifiedRepo === true) return { ok: true }

  const rootPkg = readJson(join(repoDir, 'package.json'))
  if (rootPkg && typeof rootPkg.name === 'string' && HARNESS_ROOT_PKG_NAMES.has(rootPkg.name)) {
    return { ok: true }
  }
  const cliPkg = readJson(join(repoDir, 'apps', 'cli', 'package.json'))
  if (cliPkg && typeof cliPkg.name === 'string' && HARNESS_CLI_PKG_NAMES.has(cliPkg.name)) {
    return { ok: true }
  }
  const origin = opts && typeof opts.originUrl === 'string' ? opts.originUrl.trim() : ''
  if (origin !== '' && HARNESS_ORIGIN_RE.test(origin)) {
    return { ok: true }
  }

  if (isNpmInstall) {
    return {
      ok: false,
      code: 'npm-install',
      error: `current dsh is installed via npm; please upgrade with: npm install -g @deepseek-ai/dsh@latest (target ${repoDir} is not a deepseek-harness checkout)`,
    }
  }
  return {
    ok: false,
    code: 'not-harness-repo',
    error: `target directory is not a deepseek-harness source repository: ${repoDir}`,
  }
}

/**
 * Redact embedded URL credentials (e.g. `https://token@host` or
 * `http://user:pass@host`) while preserving the URL scheme.
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return text
  return text.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1***@')
}
