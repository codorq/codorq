import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const HOOK_AGENTS = ['claude', 'codex', 'antigravity'] as const
export type HookAgent = (typeof HOOK_AGENTS)[number]

type JsonObject = Record<string, unknown>
type JsonHookCommand = {
  type?: string
  command?: string
}
type JsonHookEntry = {
  matcher?: string
  hooks?: JsonHookCommand[]
}

/**
 * Seconds we ask the agent CLI to allow the SessionEnd hook. Deliberately duplicated from
 * scripts/lib/session-end-budget.mjs rather than imported: src/ does not otherwise reach into
 * scripts/, and the hook scripts need the value at runtime with no build step. The two are pinned
 * equal by a test, so drift fails rather than silently re-timing the hook (task 8231cc5b).
 */
export const SESSION_END_HOOK_TIMEOUT_SECONDS = 10

type HookExpectation = {
  event: string
  command: string
  /**
   * Seconds the agent CLI should allow this hook. Claude Code applies a 1.5s default to SessionEnd
   * and cancels the hook when it runs out, which surfaced to the operator as
   * `SessionEnd hook ... failed: Hook cancelled` (task 8231cc5b). Only set where the default is
   * genuinely too small; the hook's own internal deadline is always strictly shorter than this.
   */
  timeoutSeconds?: number
}

export type HookAgentDoctor = {
  agent: HookAgent
  configPath: string
  configExists: boolean
  scriptsOk: boolean
  hooksOk: boolean
  checks: Array<{
    event: string
    command: string
    scriptExists: boolean
    configured: boolean
  }>
  notes: string[]
}

export type HooksDoctorReport = {
  ok: boolean
  rootDir: string
  agents: HookAgentDoctor[]
}

export type HooksInstallAgentResult = {
  agent: HookAgent
  configPath: string
  changed: boolean
  backupPath: string | null
  checks: Array<{
    event: string
    command: string
    configured: boolean
  }>
  notes: string[]
}

export type HooksInstallReport = {
  ok: boolean
  rootDir: string
  dryRun: boolean
  agents: HooksInstallAgentResult[]
}

export type HooksRemoveReport = HooksInstallReport

type HookPaths = {
  claude: HookExpectation[]
  antigravity: HookExpectation[]
  codexNotify: string
  configPaths: {
    claude: string
    antigravity: string
    codex: string
  }
}

function hookPaths(rootDir: string): HookPaths {
  const resolvedRootDir = resolve(rootDir)
  const hooksDir = join(resolvedRootDir, 'scripts', 'hooks')
  return {
    claude: [
      { event: 'SessionStart', command: join(hooksDir, 'claude-session-start.sh') },
      // The only boundary that sees both the operator's prompt and the already-bound identity, which
      // is what a role named in a check-in needs to reach the roster before the agent's turn begins
      // (task 0e4b4de3).
      { event: 'UserPromptSubmit', command: join(hooksDir, 'claude-user-prompt-submit.sh') },
      { event: 'SessionEnd', command: join(hooksDir, 'claude-session-end.sh'), timeoutSeconds: SESSION_END_HOOK_TIMEOUT_SECONDS },
      { event: 'PreCompact', command: join(hooksDir, 'claude-precompact.sh') },
      { event: 'Stop', command: join(hooksDir, 'claude-post-response.sh') },
      // An API-error turn end fires StopFailure, never Stop (task cd44eb68).
      { event: 'StopFailure', command: join(hooksDir, 'claude-stop-failure.sh') }
    ],
    antigravity: [
      { event: 'PreInvocation', command: `node "${join(resolvedRootDir, 'scripts', 'antigravity-native-hook.mjs')}" --mode start` },
      { event: 'PostInvocation', command: `node "${join(resolvedRootDir, 'scripts', 'antigravity-native-hook.mjs')}" --mode turn` },
      { event: 'Stop', command: `node "${join(resolvedRootDir, 'scripts', 'antigravity-native-hook.mjs')}" --mode stop` }
    ],
    codexNotify: join(resolvedRootDir, 'scripts', 'codex-notify.mjs'),
    configPaths: {
      claude: join(homedir(), '.claude', 'settings.json'),
      antigravity: join(homedir(), '.gemini', 'config', 'hooks.json'),
      codex: join(homedir(), '.codex', 'config.toml')
    }
  }
}

export function parseJsonObjectOrNull(text: string): JsonObject | null {
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as JsonObject
  } catch {
    return null
  }
}

function ensureJsonObjectRecord(obj: JsonObject, key: string): JsonObject {
  const current = obj[key]
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    return current as JsonObject
  }
  const next: JsonObject = {}
  obj[key] = next
  return next
}

function eventEntriesOrEmpty(hooks: JsonObject, event: string): JsonHookEntry[] {
  const current = hooks[event]
  if (!Array.isArray(current)) return []
  const out: JsonHookEntry[] = []
  for (const item of current) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    out.push(item as JsonHookEntry)
  }
  return out
}

function removeJsonEventCommand(config: JsonObject, event: string, command: string): boolean {
  const hooks = config.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false
  const container = hooks as JsonObject
  const current = container[event]
  if (!Array.isArray(current)) return false
  let changed = false
  const nextEntries: JsonHookEntry[] = []
  for (const item of current) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as JsonHookEntry
    const nextHooks = Array.isArray(entry.hooks)
      ? entry.hooks.filter((hook) => {
          if (!hook || typeof hook !== 'object') return false
          const match = hook.type === 'command' && hook.command === command
          if (match) changed = true
          return !match
        })
      : []
    if (nextHooks.length > 0) {
      nextEntries.push({ ...entry, hooks: nextHooks })
    } else if (Array.isArray(entry.hooks)) {
      changed = true
    } else {
      nextEntries.push(entry)
    }
  }
  if (nextEntries.length > 0) {
    container[event] = nextEntries
  } else {
    delete container[event]
  }
  return changed
}

function removeJsonEventCommandsByPredicate(
  config: JsonObject,
  event: string,
  predicate: (command: string) => boolean
): boolean {
  const hooks = config.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false
  const container = hooks as JsonObject
  const current = container[event]
  if (!Array.isArray(current)) return false
  let changed = false
  const nextEntries: JsonHookEntry[] = []
  for (const item of current) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as JsonHookEntry
    const nextHooks = Array.isArray(entry.hooks)
      ? entry.hooks.filter((hook) => {
          if (!hook || typeof hook !== 'object') return false
          const command = typeof hook.command === 'string' ? hook.command : ''
          const match = hook.type === 'command' && predicate(command)
          if (match) changed = true
          return !match
        })
      : []
    if (nextHooks.length > 0) {
      nextEntries.push({ ...entry, hooks: nextHooks })
    } else if (Array.isArray(entry.hooks)) {
      changed = true
    } else {
      nextEntries.push(entry)
    }
  }
  if (nextEntries.length > 0) {
    container[event] = nextEntries
  } else {
    delete container[event]
  }
  return changed
}

export function jsonEventHasCommand(config: JsonObject, event: string, command: string): boolean {
  const hooks = config.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false
  const entries = eventEntriesOrEmpty(hooks as JsonObject, event)
  for (const entry of entries) {
    if (!Array.isArray(entry.hooks)) continue
    for (const hook of entry.hooks) {
      if (!hook || typeof hook !== 'object') continue
      if (hook.type === 'command' && hook.command === command) return true
    }
  }
  return false
}

export function ensureJsonEventCommand(
  config: JsonObject,
  event: string,
  command: string,
  timeoutSeconds?: number
): boolean {
  const hooks = ensureJsonObjectRecord(config, 'hooks')
  const current = hooks[event]
  const list: JsonHookEntry[] = Array.isArray(current)
    ? current.filter((item) => !!item && typeof item === 'object' && !Array.isArray(item)) as JsonHookEntry[]
    : []

  // An already-installed entry still needs the timeout applied: the hook was wired long before the
  // budget existed, so a repair run must fix the existing entry rather than only new ones.
  if (jsonEventHasCommand(config, event, command)) {
    if (timeoutSeconds === undefined) return false
    let changed = false
    for (const entry of list) {
      const commands = Array.isArray(entry.hooks) ? entry.hooks : []
      for (const item of commands) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const record = item as JsonObject
        if (record.command !== command) continue
        if (typeof record.timeout !== 'number' || record.timeout < timeoutSeconds) {
          record.timeout = timeoutSeconds
          changed = true
        }
      }
    }
    if (changed) hooks[event] = list
    return changed
  }

  list.push({
    matcher: '',
    hooks: [{ type: 'command', command, ...(timeoutSeconds === undefined ? {} : { timeout: timeoutSeconds }) }]
  })
  hooks[event] = list
  return true
}

function tomlQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function codexNotifyLine(commandParts: string[]): string {
  return `notify = [${commandParts.map(tomlQuote).join(', ')}]`
}

function stripTomlComment(line: string): string {
  let quote: '"' | '\'' | null = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === '"') {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (quote === '\'') {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '#') return line.slice(0, i)
  }
  return line
}

function parseTomlStringArray(value: string): string[] | null {
  const trimmed = value.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null
  const out: string[] = []
  let current = ''
  let quote: '"' | '\'' | null = null
  let escaped = false
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i]
    if (quote === '"') {
      if (escaped) {
        current += ch
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        out.push(current)
        current = ''
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (quote === '\'') {
      if (ch === quote) {
        out.push(current)
        current = ''
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === ',' || /\s/.test(ch)) continue
    return null
  }
  return quote ? null : out
}

function pathMatches(value: string, expected: string): boolean {
  if (value === expected) return true
  try {
    return realpathSync(value) === realpathSync(expected)
  } catch {
    return false
  }
}

function isTomlTableHeader(activeLine: string): boolean {
  return /^\[[^\]]+\]\s*$/.test(activeLine)
}

function topLevelNotifyLineIndex(lines: string[]): number | null {
  let inTopLevel = true
  for (let i = 0; i < lines.length; i += 1) {
    const active = stripTomlComment(lines[i]).trim()
    if (active.length === 0) continue
    if (isTomlTableHeader(active)) {
      inTopLevel = false
      continue
    }
    if (!inTopLevel) continue
    if (/^notify\s*=/.test(active)) return i
  }
  return null
}

function firstTomlTableLineIndex(lines: string[]): number | null {
  for (let i = 0; i < lines.length; i += 1) {
    const active = stripTomlComment(lines[i]).trim()
    if (isTomlTableHeader(active)) return i
  }
  return null
}

function renderTomlLines(lines: string[]): string {
  return `${lines.join('\n').replace(/\n*$/, '')}\n`
}

export function codexNotifyTomlConfigured(content: string, notifyScript: string): boolean {
  const lines = content.split(/\r?\n/)
  const index = topLevelNotifyLineIndex(lines)
  if (index === null) return false
  const active = stripTomlComment(lines[index]).trim()
  const match = /^notify\s*=\s*(.+)$/.exec(active)
  if (!match) return false
  const parts = parseTomlStringArray(match[1])
  if (!parts) return false
  return parts.some((part) => pathMatches(part, notifyScript))
}

export function upsertCodexNotifyToml(content: string, commandParts: string[]): {
  next: string
  changed: boolean
} {
  const line = codexNotifyLine(commandParts)
  const normalized = content || ''
  const lines = normalized.length > 0 ? normalized.split(/\r?\n/) : []
  const notifyIndex = topLevelNotifyLineIndex(lines)
  if (notifyIndex !== null) {
    lines[notifyIndex] = line
    const next = renderTomlLines(lines)
    return { next, changed: next !== normalized }
  }

  const tableIndex = firstTomlTableLineIndex(lines)
  if (tableIndex !== null) {
    lines.splice(tableIndex, 0, line)
    return { next: renderTomlLines(lines), changed: true }
  }

  const withGap = normalized.endsWith('\n') || normalized.length === 0
    ? normalized
    : `${normalized}\n`
  return { next: `${withGap}${line}\n`, changed: true }
}

function readJsonConfig(path: string): JsonObject | null {
  if (!existsSync(path)) return {}
  const parsed = parseJsonObjectOrNull(readFileSync(path, 'utf-8'))
  return parsed
}

function writeWithBackup(path: string, content: string): string | null {
  mkdirSync(dirname(path), { recursive: true })
  let backupPath: string | null = null
  if (existsSync(path)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupPath = `${path}.bak-${stamp}`
    copyFileSync(path, backupPath)
  }
  writeFileSync(path, content, 'utf-8')
  return backupPath
}

function doctorJsonAgent(
  agent: HookAgent,
  configPath: string,
  expectations: HookExpectation[]
): HookAgentDoctor {
  const notes: string[] = []
  const configExists = existsSync(configPath)
  const parsed = readJsonConfig(configPath)
  const checks = expectations.map((expectation) => ({
    event: expectation.event,
    command: expectation.command,
    scriptExists: existsSync(expectation.command),
    configured: parsed ? jsonEventHasCommand(parsed, expectation.event, expectation.command) : false
  }))
  if (!configExists) notes.push('Config file is missing.')
  if (parsed === null) notes.push('Config file is not valid JSON.')
  const scriptsOk = checks.every((item) => item.scriptExists)
  const hooksOk = checks.every((item) => item.configured)
  return {
    agent,
    configPath,
    configExists,
    scriptsOk,
    hooksOk,
    checks,
    notes
  }
}

function doctorCodexAgent(configPath: string, notifyScript: string): HookAgentDoctor {
  const notes = [
    'Codex CLI does not currently expose SessionStart/SessionEnd lifecycle hooks.',
    'Fallback is notify-command polling via scripts/codex-notify.mjs.'
  ]
  const configExists = existsSync(configPath)
  const scriptExists = existsSync(notifyScript)
  let configured = false
  if (configExists) {
    const content = readFileSync(configPath, 'utf-8')
    configured = codexNotifyTomlConfigured(content, notifyScript)
  } else {
    notes.push('Config file is missing.')
  }
  return {
    agent: 'codex',
    configPath,
    configExists,
    scriptsOk: scriptExists,
    hooksOk: configured,
    checks: [
      {
        event: 'notify',
        command: notifyScript,
        scriptExists,
        configured
      }
    ],
    notes
  }
}

// Antigravity uses named definitions at top level, not Claude's settings.hooks shape.
// Only this reserved definition is managed; unrelated definitions and MCP config are preserved.
function nativeHookConfigured(config: JsonObject | null, expectation: HookExpectation): boolean {
  const managed = config?.['codorq-runtime'] as JsonObject | undefined
  if (!managed || managed.enabled === false) return false
  const entries = managed[expectation.event]
  return Array.isArray(entries) && entries.some((entry) => entry?.command === expectation.command)
}

function hasStaleAntigravityHookCommand(config: JsonObject | null, expectations: HookExpectation[]): boolean {
  const managed = config?.['codorq-runtime'] as JsonObject | undefined
  if (!managed || typeof managed !== 'object' || Array.isArray(managed)) return false
  const expectedByEvent = new Map(expectations.map((e) => [e.event, e.command]))
  return Object.entries(managed).some(([event, entries]) => {
    const expected = expectedByEvent.get(event)
    if (!expected || !Array.isArray(entries)) return false
    return entries.some((entry) =>
      typeof entry?.command === 'string' &&
      entry.command.includes('/scripts/antigravity-native-hook.mjs') &&
      entry.command !== expected
    )
  })
}

function doctorAntigravityAgent(configPath: string, expectations: HookExpectation[]): HookAgentDoctor {
  const parsed = readJsonConfig(configPath)
  const checks = expectations.map((expectation) => ({
    event: expectation.event, command: expectation.command,
    scriptExists: existsSync(expectation.command.split('"')[1] || ''),
    configured: nativeHookConfigured(parsed, expectation)
  }))
  const notes = ['Native named hooks.json schema; PreInvocation bootstraps, PostInvocation/Stop report turn activity. Stop is not SessionEnd. Native SessionStart/SessionEnd/precompression remain unverified.']
  if (hasStaleAntigravityHookCommand(parsed, expectations)) {
    notes.push('Stale Antigravity hook configuration points to a different checkout; run hooks-install --agents antigravity to reconcile.')
  }
  return {
    agent: 'antigravity', configPath, configExists: existsSync(configPath), checks,
    scriptsOk: checks.every((check) => check.scriptExists), hooksOk: checks.every((check) => check.configured),
    notes
  }
}

function installAntigravityAgent(configPath: string, expectations: HookExpectation[], dryRun: boolean): HooksInstallAgentResult {
  const parsed = readJsonConfig(configPath)
  const notes: string[] = []
  if (!parsed) return { agent: 'antigravity', configPath, changed: false, backupPath: null, checks: expectations.map((e) => ({ ...e, configured: false })), notes: ['Native hooks file is invalid JSON; nothing changed.'] }
  const existing = parsed['codorq-runtime']
  const ownsDefinition = !existing || (typeof existing === 'object' && !Array.isArray(existing) &&
    Object.entries(existing as JsonObject).every(([key, value]) => key === 'enabled' ||
      (Array.isArray(value) && value.every((entry) => typeof entry?.command === 'string' && entry.command.includes('/scripts/antigravity-native-hook.mjs')))))
  if (!ownsDefinition) {
    return { agent: 'antigravity', configPath, changed: false, backupPath: null,
      checks: expectations.map((e) => ({ ...e, configured: false })), notes: ['Reserved hook name belongs to another owner; nothing changed.'] }
  }
  const before = JSON.stringify(parsed)
  if (expectations.length) {
    const managed: JsonObject = { enabled: true }
    for (const e of expectations) managed[e.event] = [{ type: 'command', command: e.command, timeout: 30 }]
    parsed['codorq-runtime'] = managed
  } else delete parsed['codorq-runtime']
  // Remove only old Codorq Antigravity commands from the misplaced MCP hooks container.
  // Do not transfer user hooks or credentials. Invalid legacy config is preserved verbatim.
  const legacyPath = join(dirname(configPath), 'mcp_config.json')
  const legacy = readJsonConfig(legacyPath)
  let legacyChanged = false
  if (legacy?.hooks && typeof legacy.hooks === 'object' && !Array.isArray(legacy.hooks)) {
    let changed = false
    for (const event of Object.keys(legacy.hooks)) {
      const hooks = legacy.hooks as JsonObject
      const entries = hooks[event]
      if (!Array.isArray(entries)) continue
      hooks[event] = entries.flatMap((entry) => {
        if (!entry || !Array.isArray(entry.hooks)) return [entry]
        const retained = entry.hooks.filter((hook: JsonHookCommand) => {
          const managed = hook?.type === 'command' && typeof hook.command === 'string' &&
            /\/(?:codorq(?:-[^\/]+)?|memorybridge-mcp)\/scripts\/hooks\/antigravity-(?:session-start|session-end|precompact|post-response)\.sh(?:["']?\s|["']?$)/.test(hook.command)
          if (managed) changed = true
          return !managed
        })
        if (retained.length === entry.hooks.length) return [entry]
        return retained.length ? [{ ...entry, hooks: retained }] : []
      })
    }
    if (changed) {
      legacyChanged = true
      notes.push('Removed only obsolete Codorq hook commands from MCP config; unrelated fields retained.')
      if (!dryRun) writeWithBackup(legacyPath, `${JSON.stringify(legacy, null, 2)}\n`)
    }
  }
  const nativeChanged = before !== JSON.stringify(parsed)
  const changed = nativeChanged || legacyChanged
  const backupPath = nativeChanged && !dryRun ? writeWithBackup(configPath, `${JSON.stringify(parsed, null, 2)}\n`) : null
  return { agent: 'antigravity', configPath, changed, backupPath,
    checks: expectations.map((e) => ({ ...e, configured: nativeHookConfigured(parsed, e) && existsSync(e.command.split('"')[1] || '') })), notes }
}

export function doctorHooks(rootDir: string): HooksDoctorReport {
  const paths = hookPaths(rootDir)
  const claude = doctorJsonAgent('claude', paths.configPaths.claude, paths.claude)
  const antigravity = doctorAntigravityAgent(paths.configPaths.antigravity, paths.antigravity)
  const codex = doctorCodexAgent(paths.configPaths.codex, paths.codexNotify)
  const agents = [claude, codex, antigravity]
  return {
    ok: agents.every((entry) => entry.scriptsOk && entry.hooksOk),
    rootDir,
    agents
  }
}

function installJsonAgent(
  agent: HookAgent,
  configPath: string,
  expectations: HookExpectation[],
  dryRun: boolean
): HooksInstallAgentResult {
  const notes: string[] = []
  const parsed = readJsonConfig(configPath)
  if (parsed === null) {
    return {
      agent,
      configPath,
      changed: false,
      backupPath: null,
      checks: expectations.map((expectation) => ({
        event: expectation.event,
        command: expectation.command,
        configured: false
      })),
      notes: ['Config file is invalid JSON.']
    }
  }

  let changed = false
  for (const expectation of expectations) {
    const commandBasename = expectation.command.split('/').pop() || expectation.command
    if (
      removeJsonEventCommandsByPredicate(
        parsed,
        expectation.event,
        (command) => command.includes('/memorybridge-mcp/scripts/hooks/') && command.endsWith(commandBasename)
      )
    ) {
      changed = true
    }
    if (!existsSync(expectation.command)) {
      notes.push(`Missing hook script: ${expectation.command}`)
      continue
    }
    if (ensureJsonEventCommand(parsed, expectation.event, expectation.command, expectation.timeoutSeconds)) {
      changed = true
    }
  }

  let backupPath: string | null = null
  if (changed && !dryRun) {
    const content = `${JSON.stringify(parsed, null, 2)}\n`
    backupPath = writeWithBackup(configPath, content)
  }

  return {
    agent,
    configPath,
    changed,
    backupPath,
    checks: expectations.map((expectation) => ({
      event: expectation.event,
      command: expectation.command,
      configured: jsonEventHasCommand(parsed, expectation.event, expectation.command)
    })),
    notes
  }
}

function installCodexAgent(
  configPath: string,
  notifyScript: string,
  dryRun: boolean
): HooksInstallAgentResult {
  const notes = [
    'Installed notify fallback for Codex (no native lifecycle hooks).'
  ]
  if (!existsSync(notifyScript)) {
    return {
      agent: 'codex',
      configPath,
      changed: false,
      backupPath: null,
      checks: [{ event: 'notify', command: notifyScript, configured: false }],
      notes: [...notes, `Missing script: ${notifyScript}`]
    }
  }

  const before = existsSync(configPath) ? readFileSync(configPath, 'utf-8') : ''
  const { next, changed } = upsertCodexNotifyToml(before, [process.execPath, notifyScript])
  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeWithBackup(configPath, next)
  }

  const configured = codexNotifyTomlConfigured(next, notifyScript)
  return {
    agent: 'codex',
    configPath,
    changed,
    backupPath,
    checks: [{ event: 'notify', command: notifyScript, configured }],
    notes
  }
}

export function installHooks(
  rootDir: string,
  opts: {
    dryRun?: boolean
    agents?: HookAgent[]
  } = {}
): HooksInstallReport {
  const dryRun = opts.dryRun === true
  const selected = new Set(opts.agents ?? HOOK_AGENTS)
  const paths = hookPaths(rootDir)
  const agents: HooksInstallAgentResult[] = []

  if (selected.has('claude')) {
    agents.push(installJsonAgent('claude', paths.configPaths.claude, paths.claude, dryRun))
  }
  if (selected.has('codex')) {
    agents.push(installCodexAgent(paths.configPaths.codex, paths.codexNotify, dryRun))
  }
  if (selected.has('antigravity')) {
    agents.push(installAntigravityAgent(paths.configPaths.antigravity, paths.antigravity, dryRun))
  }

  return {
    ok: agents.every((entry) => entry.checks.every((check) => check.configured)),
    rootDir,
    dryRun,
    agents
  }
}

function removeJsonAgent(
  agent: HookAgent,
  configPath: string,
  expectations: HookExpectation[],
  dryRun: boolean
): HooksInstallAgentResult {
  const notes: string[] = []
  const parsed = readJsonConfig(configPath)
  if (parsed === null) {
    return {
      agent,
      configPath,
      changed: false,
      backupPath: null,
      checks: expectations.map((expectation) => ({
        event: expectation.event,
        command: expectation.command,
        configured: false
      })),
      notes: ['Config file is invalid JSON.']
    }
  }

  let changed = false
  for (const expectation of expectations) {
    if (removeJsonEventCommand(parsed, expectation.event, expectation.command)) {
      changed = true
    }
  }

  let backupPath: string | null = null
  if (changed && !dryRun) {
    const content = `${JSON.stringify(parsed, null, 2)}\n`
    backupPath = writeWithBackup(configPath, content)
  }

  return {
    agent,
    configPath,
    changed,
    backupPath,
    checks: expectations.map((expectation) => ({
      event: expectation.event,
      command: expectation.command,
      configured: parsed ? jsonEventHasCommand(parsed, expectation.event, expectation.command) : false
    })),
    notes
  }
}

function removeCodexAgent(
  configPath: string,
  notifyScript: string,
  dryRun: boolean
): HooksInstallAgentResult {
  const before = existsSync(configPath) ? readFileSync(configPath, 'utf-8') : ''
  const lines = before.length > 0 ? before.split(/\r?\n/) : []
  const notifyIndex = topLevelNotifyLineIndex(lines)
  let next = before
  if (notifyIndex !== null) {
    lines.splice(notifyIndex, 1)
    next = renderTomlLines(lines)
  }
  const changed = next !== before
  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeWithBackup(configPath, next)
  }
  return {
    agent: 'codex',
    configPath,
    changed,
    backupPath,
    checks: [{ event: 'notify', command: notifyScript, configured: codexNotifyTomlConfigured(next, notifyScript) }],
    notes: ['Removed Codex notify fallback when present.']
  }
}

export function removeHooks(
  rootDir: string,
  opts: {
    dryRun?: boolean
    agents?: HookAgent[]
  } = {}
): HooksRemoveReport {
  const dryRun = opts.dryRun === true
  const selected = new Set(opts.agents ?? HOOK_AGENTS)
  const paths = hookPaths(rootDir)
  const agents: HooksInstallAgentResult[] = []

  if (selected.has('claude')) {
    agents.push(removeJsonAgent('claude', paths.configPaths.claude, paths.claude, dryRun))
  }
  if (selected.has('codex')) {
    agents.push(removeCodexAgent(paths.configPaths.codex, paths.codexNotify, dryRun))
  }
  if (selected.has('antigravity')) {
    agents.push(installAntigravityAgent(paths.configPaths.antigravity, [], dryRun))
  }

  return {
    ok: true,
    rootDir,
    dryRun,
    agents
  }
}
