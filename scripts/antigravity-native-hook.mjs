#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { writeCaptureLog } from './lib/capture-hook.mjs'
import { resolveNativeAntigravityProject, nativeAntigravityClientFingerprint } from './lib/antigravity-native-project.mjs'
import { resolveCurrentTmuxPaneEvidence } from './lib/current-tmux-pane.mjs'

// A native hook may lack terminal env. Its own process chain must contain agy below the pane
// root, not a shared tool daemon or another pane's process. No caller-supplied pid/pane overrides.
/** @param {{ pid?: number, ppid?: number, probe?: (command: string, args: string[], options?: any) => { status?: number | null, stdout?: string | Buffer | null } }} [options] */
export function nativeAntigravityOwner({ pid = process.pid, ppid = process.ppid, probe = spawnSync } = {}) {
  const safeProbe = (command, args, options) => {
    try { return probe(command, args, options) } catch { return { status: 1, stdout: '' } }
  }
  const pane = resolveCurrentTmuxPaneEvidence({ env: {}, pid, ppid, allowMissingTmuxEnv: true, spawnSync: safeProbe })
  if (!pane.paneId || pane.reason) return { ok: false, reason: pane.reason || 'no_owned_pane' }
  const root = safeProbe('tmux', ['display-message', '-p', '-t', pane.paneId, '#{pane_pid}'], { encoding: 'utf8', timeout: 2000 })
  const rootPid = Number(String(root.stdout || '').trim())
  if (root.status !== 0 || !Number.isSafeInteger(rootPid) || rootPid <= 1) return { ok: false, reason: 'pane_evidence_unavailable' }
  const table = safeProbe('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 2000 })
  if (table.status !== 0) return { ok: false, reason: 'process_table_unavailable' }
  const rows = new Map()
  for (const line of String(table.stdout || '').split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    if (row) rows.set(Number(row[1]), { ppid: Number(row[2]), command: row[3].trim() })
  }
  let clientPid = null
  const visited = new Set()
  for (let cursor = pid; cursor > 1 && !visited.has(cursor);) {
    if (cursor === rootPid) {
      // tmux can exec agy directly, making the client itself the pane root.
      if (!clientPid && /^(?:agy|antigravity)(?:\.exe)?$/.test(basename(rows.get(rootPid)?.command || ''))) clientPid = rootPid
      return clientPid ? { ok: true, primaryPaneId: pane.paneId, clientPid } : { ok: false, reason: 'not_in_antigravity_client' }
    }
    visited.add(cursor)
    const row = rows.get(cursor)
    if (!row) return { ok: false, reason: 'caller_ancestry_unverifiable' }
    if (!clientPid && /^(?:agy|antigravity)(?:\.exe)?$/.test(basename(row.command))) clientPid = cursor
    cursor = row.ppid
  }
  return { ok: false, reason: 'no_owned_pane' }
}

function shellQuote(value) {
  const str = String(value)
  if (/^[a-zA-Z0-9._:/=-]+$/.test(str)) return str
  return `'${str.replace(/'/g, `'\\''`)}'`
}

// The presence child's own refusal codes, mapped to a fixed receipt reason. Matching reads the
// child's stderr, but only the matched code is kept; the last match is the one that ended it.
const PRESENCE_FAILURE_CODES = [
  ['provider_process_unverified', /\] provider_process_unverified:/],
  ['workspace_path_ambiguous', /\] workspace_path_ambiguous:/],
  ['workspace_unresolved', /\] workspace_unresolved:/],
  ['post_response_workspace_mismatch', /\] post_response_workspace_mismatch:/],
  ['post_response_no_owner', /\] post_response_no_owner:/],
  ['registration_threw', /\] registration resolution threw:/],
  ['registration_refused', /\] ERROR: Refusing to bind pane /]
]

export function presenceFailureReason(stderr) {
  let reason = 'unclassified'
  for (const line of String(stderr || '').split('\n')) {
    for (const [code, pattern] of PRESENCE_FAILURE_CODES) if (pattern.test(line)) reason = code
  }
  // The identity guard's refusal of a second live transport is the common case worth naming.
  if (reason === 'registration_refused' && /is already live on session /.test(String(stderr))) return 'registration_refused_live_identity'
  return reason
}

export function normalizeNativeAntigravityPayload(payload, projectPath) {
  if (!payload || typeof payload.conversationId !== 'string' || !payload.conversationId.trim()) return null
  // Only the native fields consumed by our adapters pass through. Alternate
  // workspace/identity aliases cannot override the verified project or owner.
  return { conversationId: payload.conversationId.trim(), sessionId: payload.conversationId.trim(), projectPath, cwd: projectPath,
    invocationNum: payload.invocationNum,
    ...(typeof payload.modelName === 'string' ? { model: payload.modelName } : {}),
    ...(typeof payload.transcriptPath === 'string' ? { transcriptPath: payload.transcriptPath } : {}) }
}

/**
 * Runtime dependencies are injectable for deterministic fixtures only. The CLI
 * never accepts caller PID/pane/project overrides from arguments or payload.
 * @param {any} payload
 * @param {string} mode
 * @param {{owner?: {ok: boolean, primaryPaneId?: string, clientPid?: number, reason?: string}, cwd?: string, env?: NodeJS.ProcessEnv, probe?: Function, rootDir?: string, platform?: string, canonicalDirectory?: Function, readlink?: Function, resolveProject?: Function, diagnostic?: Function, now?: Function, exists?: Function}} [runtime]
 */
export function runNativeAntigravityHook(payload, mode, {
  owner, env = process.env, probe = spawnSync,
  rootDir = dirname(dirname(fileURLToPath(import.meta.url))),
  platform = process.platform, canonicalDirectory, readlink, resolveProject = resolveNativeAntigravityProject,
  diagnostic, now = Date.now, exists = existsSync
} = {}) {
  const startedAt = now()
  const deadline = startedAt + 20000
  owner ??= nativeAntigravityOwner({ probe })
  const hash = value => typeof value === 'string' ? createHash('sha256').update(value).digest('hex').slice(0, 16) : null
  const receipt = {
    trigger: 'antigravity_native_hook', mode: ['start', 'turn', 'stop'].includes(mode) ? mode : 'invalid',
    hookPid: process.pid, hookParentPid: process.ppid, clientPid: owner.ok ? owner.clientPid : null,
    paneId: owner.ok ? owner.primaryPaneId : null, ownerVerified: owner.ok,
    conversationHash: hash(payload?.conversationId),
    counterType: payload?.invocationNum === null ? 'null' : typeof payload?.invocationNum,
    counter: Number.isSafeInteger(payload?.invocationNum) && payload.invocationNum >= 0 ? payload.invocationNum : null,
    nodeVersion: process.version, executableHash: hash(process.execPath), stages: [],
    injected: false, startupContextEmitted: false, proofEmitted: false
  }
  const finish = (output, outcome) => {
    receipt.outcome = outcome
    receipt.durationMs = Math.max(0, now() - startedAt)
    receipt.injected = Boolean(output.injectSteps?.length)
    try {
      if (diagnostic) diagnostic(receipt)
      else {
        writeCaptureLog(receipt, env.CODORQ_CAPTURE_LOG_DIR || join(env.CODORQ_DIR || join(homedir(), '.codorq'), 'logs', 'capture'))
        console.error(JSON.stringify(receipt))
      }
    } catch { /* Diagnostics never expose an exception containing payload or child output. */ }
    return output
  }
  const refuse = (reason, recoveryHint = '') => finish(mode === 'start'
    ? { injectSteps: [{ ephemeralMessage: `Codorq onboarding remains unverified: ${reason}. This does not disable Codorq MCP: if your Codorq MCP tools are connected, keep using them (workspace_my_work first) and follow any identity or transport refusal they return. Restore native own-client evidence; do not register a duplicate or guess a pane.${recoveryHint}` }] }
    : mode === 'stop' ? { decision: 'stop' } : {}, reason)
  // Reason text comes only from fixed local enums, never an arbitrary owner/payload error.
  const ownerReasons = new Set(['no_owned_pane', 'tmux_unavailable', 'pane_evidence_unavailable', 'process_table_unavailable', 'not_in_antigravity_client', 'caller_ancestry_unverifiable'])
  if (!owner.ok) return refuse(ownerReasons.has(owner.reason) ? owner.reason : 'owner_unverified')
  if (!normalizeNativeAntigravityPayload(payload, '')) return refuse('missing_conversation_id')
  if (!['start', 'turn', 'stop'].includes(mode)) return refuse('invalid_mode')
  const scopeStarted = now()
  const scope = resolveProject(payload, owner, { probe, platform, canonicalDirectory, readlink })
  receipt.stages.push({ stage: 'project_resolution', durationMs: Math.max(0, now() - scopeStarted), ok: scope.ok })
  const scopeReasons = new Set(['no_owned_client', 'client_identity_unavailable', 'client_cwd_unavailable', 'client_identity_changed', 'invalid_workspace_paths', 'ambiguous_workspace_paths', 'workspace_client_mismatch'])
  if (!scope.ok) return refuse(scopeReasons.has(scope.reason) ? scope.reason : 'project_unverified')
  receipt.projectHash = hash(scope.projectPath)
  receipt.projectSource = scope.source
  const normalized = normalizeNativeAntigravityPayload(payload, scope.projectPath)
  const hookEnv = { ...env, TMUX_PANE: owner.primaryPaneId, CODORQ_SESSION_ID: normalized.sessionId, PWD: scope.projectPath }
  // Identity hints from an earlier occupant cannot select a replacement/foreign owner.
  delete hookEnv.CODORQ_AGENT_ID
  delete hookEnv.CODORQ_AGENT_WARM_START_FROM
  const run = (stage, args, input = JSON.stringify(normalized)) => {
    const began = now()
    if (began >= deadline) {
      receipt.stages.push({ stage, ok: false, durationMs: 0, timeout: true, error: 'deadline_exhausted', exitCode: null })
      return { ok: false, stdout: '' }
    }
    let result
    try {
      result = probe(process.execPath, args, {
        cwd: scope.projectPath, env: hookEnv, input, encoding: 'utf8', timeout: Math.max(1, deadline - began), maxBuffer: 1024 * 1024
      })
    } catch (error) { result = { status: null, error } }
    const errorCode = result.error?.code
    const timeout = errorCode === 'ETIMEDOUT'
    const ok = result.status === 0 && !result.error && now() < deadline
    const stdout = String(result.stdout || '').trim()
    receipt.stages.push({ stage, ok, durationMs: Math.max(0, now() - began),
      exitCode: Number.isInteger(result.status) ? result.status : null,
      timeout: timeout || now() >= deadline,
      error: result.error ? (timeout ? 'timeout' : errorCode === 'ENOENT' ? 'executable_missing' : 'child_error') : null,
      stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(String(result.stderr || '')),
      ...(stage === 'presence' && !ok ? { reason: presenceFailureReason(result.stderr) } : {}) })
    return { ok, stdout }
  }
  // Resolve through the local workspace registry before any presence/registration
  // side effect. A path with no registered workspace must not start an unbound watcher.
  const resolved = run('workspace_resolution', [join(rootDir, 'dist', 'index.js'), 'workspace-resolve', '--project', scope.projectPath], '')
  if (!resolved.ok) return refuse('workspace_resolution_failed')
  let workspace
  try { workspace = JSON.parse(resolved.stdout) } catch { /* Child text is never diagnostic content. */ }
  if (workspace?.ok !== true || typeof workspace.workspace?.id !== 'string' || !workspace.workspace.id.trim()) return refuse('workspace_unresolved')
  normalized.workspaceId = workspace.workspace.id.trim()
  receipt.workspaceHash = hash(normalized.workspaceId)
  // The registry lookup can take time; a reused/exited client PID must not
  // authorize presence after the snapshot that selected the workspace.
  if (scope.clientFingerprint && nativeAntigravityClientFingerprint(owner, probe) !== scope.clientFingerprint) return refuse('client_identity_changed')
  const script = (stage, name, args = []) => run(stage, [join(rootDir, 'scripts', name), ...args])
  const presence = script('presence', 'session-channel-presence.mjs', ['--agent', 'antigravity', '--mode', 'start', '--watch-pid', String(owner.clientPid)])
  if (!presence.ok) return refuse('presence_failed')
  // PreInvocation is per model call, not SessionStart. Only numeric zero may
  // inject startup context/proof; later/unknown counters follow the turn path.
  if (mode === 'start' && normalized.invocationNum === 0) {
    const summary = script('startup_summary', 'session-start-summary.mjs', ['--agent', 'antigravity'])
    if (!summary.ok || !summary.stdout) {
      const summaryStage = receipt.stages.at(-1)
      const reason = summaryStage?.timeout ? 'startup_summary_timed_out' : 'startup_summary_failed'
      const distEntry = join(rootDir, 'dist', 'index.js')
      const recoveryHint = exists(distEntry)
        ? ` Verified local recovery (presence succeeded for workspaceId=${normalized.workspaceId}, primaryPaneId=${owner.primaryPaneId}, sessionId=${normalized.sessionId}): first resolve your canonical agentId with \`node ${shellQuote(distEntry)} pane-agent-resolve --workspace ${shellQuote(normalized.workspaceId)} --family antigravity --tmux-pane ${shellQuote(owner.primaryPaneId)}\`, then mint a single-use proof with \`node ${shellQuote(distEntry)} identity-proof-mint --workspace ${shellQuote(normalized.workspaceId)} --agent-id <agentId> --tmux-pane ${shellQuote(owner.primaryPaneId)} --session ${shellQuote(normalized.sessionId)}\`, call identity_adopt, and then call workspace_my_work with workspaceId, agentId, and cursor="full".`
        : ''
      return refuse(reason, recoveryHint)
    }
    receipt.startupContextEmitted = true
    receipt.proofEmitted = /^Identity Proof: pass identityProof=\S+ to your first workspace_my_work call /m.test(summary.stdout)
    return finish({ injectSteps: [{ ephemeralMessage: summary.stdout }] }, receipt.proofEmitted ? 'startup_injected' : 'startup_context_unverified')
  }
  script('context_heartbeat', 'context-measurement-heartbeat.mjs', ['--agent', 'antigravity'])
  script('conversation_capture', 'conversation-capture-hook.mjs', ['--agent', 'antigravity'])
  const inbox = script('inbox', 'channel-inbox-check.mjs', ['--agent', 'antigravity', '--max', '8'])
  // Stop is a turn boundary, not client exit; presence belongs to the PID watcher.
  if (mode === 'stop') return finish({ decision: 'stop' }, receipt.stages.every(stage => stage.ok) ? 'stop' : 'turn_stage_failed')
  return finish(inbox.ok && inbox.stdout ? { injectSteps: [{ ephemeralMessage: inbox.stdout }] } : {},
    receipt.stages.every(stage => stage.ok) ? (inbox.stdout ? 'inbox_injected' : 'turn_complete') : 'turn_stage_failed')
}

// Agy may start the hook through a symlinked install path (macOS /var is /private/var). Node gives
// import.meta.url the resolved path while argv[1] keeps the alias, so compare real paths too.
/** @param {string | undefined} [entryPath] @param {string} [moduleUrl] */
export function isDirectHookInvocation(entryPath = process.argv[1], moduleUrl = import.meta.url) {
  if (!entryPath) return false
  if (pathToFileURL(entryPath).href === moduleUrl) return true
  try { return realpathSync(entryPath) === realpathSync(fileURLToPath(moduleUrl)) } catch { return false }
}

if (isDirectHookInvocation()) {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  let payload
  try { payload = JSON.parse(input) } catch { payload = null }
  const mode = process.argv.includes('start') ? 'start' : process.argv.includes('stop') ? 'stop' : 'turn'
  console.log(JSON.stringify(runNativeAntigravityHook(payload, mode)))
}
