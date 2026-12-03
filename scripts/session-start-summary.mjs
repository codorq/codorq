#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAgentId, reconcileAgentIdWithPaneEvidence } from './lib/resolve-agent-id.mjs'
import { boundIdentityAfterMint, extractRegistrationRefusal, formatBoundIdentityLine, formatBoundIdentityGuidance, formatIdentityProofLine, formatIdentityRecoveryLine } from './lib/format-bound-identity.mjs'
import { readChannelStateCandidates } from './lib/channel-state-candidates.mjs'
import { resolveCurrentTmuxPane } from './lib/current-tmux-pane.mjs'
import { formatAgentContinuationBlock, OPERATOR_OUTPUT_REMINDER } from './lib/format-checkpoint.mjs'
import { writeCaptureLog } from './lib/capture-hook.mjs'
import { buildContextResetReceipt } from './lib/context-reset-receipt.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const rootDir = join(__dirname, '..')
const distEntry = join(rootDir, 'dist', 'index.js')

const args = process.argv.slice(2)
const agent = readFlag(args, '--agent') || process.env.MEMORY_START_AGENT || 'codex'
const scope = process.env.MEMORY_START_SCOPE || 'insights'
const tags = process.env.MEMORY_START_TAGS || 'start,summary,auto'
const maxChars = Number(process.env.MEMORY_START_MAX_CHARS || '700')
const detailFull = readFlag(args, '--detail') === 'full'
const codorqAgentId = process.env.CODORQ_AGENT_ID || null
const codorqAgentRoles = (process.env.CODORQ_AGENT_ROLES || '').split(',').map(r => r.trim()).filter(Boolean)

if (!existsSync(distEntry)) {
  process.exit(0)
}

const stdinText = await readStdin()
const payload = parseMaybeJson(stdinText)
const currentSessionId = pickValue(payload, [
  'sessionId',
  'session_id',
  'conversationId',
  'conversation_id'
])
const previousSessionId = pickValue(payload, [
  'previousSessionId',
  'previous_session_id',
  'previousConversationId',
  'previous_conversation_id'
])
const projectPath = pickValue(payload, ['projectPath', 'project_path', 'cwd', 'workspace'])
// Slice 6: SessionStart source (startup|resume|clear|compact). On `compact` we re-inject
// this agent's own latest structured checkpoint so post-compact continuation is lossless.
const sessionSource = pickValue(payload, ['source', 'trigger', 'session_source', 'hookSource'])
const autoSyncEnabled = process.env.CODORQ_AUTO_SYNC_CLAUDE_MEMORY !== '0'
const effectiveProjectPath = typeof projectPath === 'string' && projectPath.trim()
  ? projectPath.trim()
  : (process.env.PWD || process.cwd())

if (autoSyncEnabled) {
  runClaudeMemorySync(effectiveProjectPath)
}

let summary = process.env.MEMORY_START_SUMMARY || pickValue(payload, [
  'summary',
  'previousSummary',
  'handoffSummary',
  'startSummary'
])

if (!summary) {
  summary = summarizeFromPayloadMessages(payload, maxChars)
}

if (!summary && previousSessionId) {
  summary = summarizeFromSavedContext(previousSessionId, maxChars)
}

const sourcePart = previousSessionId ? ` (from ${previousSessionId})` : ''
const note = summary && summary.trim() ? `Previous session summary${sourcePart}: ${clip(summary.trim(), maxChars)}` : null

const payloadWorkspaceId = pickValue(payload, ['workspaceId', 'workspace_id'])
const effectiveProjectPathForResolution = typeof projectPath === 'string' && projectPath.trim()
  ? projectPath.trim()
  : process.cwd()
const pathResolution = resolveWorkspaceFromProjectPath(effectiveProjectPathForResolution)
const pathWorkspaceId = pathResolution.workspaceId
// Equal claims on the project path are not settled by the payload hint (see session-channel-presence).
let workspaceId = pathResolution.ambiguousWorkspaceIds ? null : (pathWorkspaceId || payloadWorkspaceId)
const workspaceResolutionSource = pathWorkspaceId ? 'cwd' : (workspaceId ? 'payload' : null)
if (pathResolution.ambiguousWorkspaceIds) {
  console.log(`Workspace: ambiguous - ${effectiveProjectPathForResolution} belongs equally to workspaces ${pathResolution.ambiguousWorkspaceIds.join(', ')}. No identity was bound; start the agent with an explicit workspace.`)
}

const resolvedAgentId = resolveAgentId(codorqAgentId, agent, workspaceId, currentSessionId, { workspaceCache: false })

// The env/cache-derived resolvedAgentId can be a stale pane occupant (a prior agent's
// CODORQ_AGENT_ID baked into this pane's shell env before this pane was reclaimed by a
// different agent). Cross-check it against live channel-state self-reports for this
// exact pane before trusting it: a live occupant wins over the stale value, and a
// genuine multi-claimant conflict degrades to "ambiguous" instead of asserting either.
const currentTmuxPane = (process.env.TMUX || process.env.TMUX_PANE) ? resolveCurrentTmuxPane({ spawnSync }) : ''
let effectiveAgentId = resolvedAgentId
let identityAmbiguous = false
if (currentTmuxPane) {
  const stateDir = process.env.CODORQ_CHANNEL_STATE_DIR || join(homedir(), '.codorq', 'channel-state')
  const candidates = readChannelStateCandidates({ stateDir, familyHint: agent, workspaceIdHint: workspaceId })
  const reconciled = reconcileAgentIdWithPaneEvidence(resolvedAgentId, candidates, { tmuxPane: currentTmuxPane })
  effectiveAgentId = reconciled.agentId
  identityAmbiguous = reconciled.ambiguous
}

if (workspaceId) {
  try {
    const bootstrapArgs = [distEntry, 'workspace-bootstrap', '--workspace', workspaceId, '--lite']
    const agentIdForBootstrap = effectiveAgentId || (typeof currentSessionId === 'string' && currentSessionId.trim() ? currentSessionId : null)
    if (agentIdForBootstrap) bootstrapArgs.push('--agent-id', agentIdForBootstrap)
    const bootstrapResult = spawnSync(process.execPath, bootstrapArgs, {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    })
    if (bootstrapResult.status === 0) {
      const parsed = JSON.parse(bootstrapResult.stdout)
      if (parsed.ok && parsed.bootstrap) {
        const b = parsed.bootstrap
        const leadAgentId = typeof b.workspace?.leadAgentId === 'string' ? b.workspace.leadAgentId : null
        const isLead = codorqAgentRoles.includes('lead') || (!!effectiveAgentId && effectiveAgentId === leadAgentId)
        const shouldEnrich = isLead || detailFull
        const summaryTask = b.brief?.currentSummaryTask
        const registrationError = process.env.CODORQ_SESSION_START_REGISTRATION_ERROR
        const proofResult = b.me && !identityAmbiguous ? mintIdentityProof(b.workspace?.id, b.me.id) : null
        const me = boundIdentityAfterMint(b.me, { registrationError, proofResult })
        const assigned = me ? (b.tasks?.assignedToMe || []) : []

        console.log('\n--- Durable Workspace Context ---')
        console.log(`Workspace: ${b.workspace?.title} (${b.workspace?.id})${workspaceResolutionSource ? ` [${workspaceResolutionSource}]` : ''}`)
        const identityOpts = {
          ambiguous: identityAmbiguous,
          registrationError,
          candidateMintRefusal: b.me && !me && !identityAmbiguous ? { agentId: b.me.id, reason: proofResult?.reason || 'unavailable' } : null,
          mintCommand: `node ${distEntry} identity-proof-mint --workspace ${b.workspace?.id} --agent-id <agentId> --tmux-pane "$TMUX_PANE" --session ${currentSessionId || '<session id>'}`
        }
        console.log(formatBoundIdentityLine(me, identityOpts))
        console.log(OPERATOR_OUTPUT_REMINDER)
        console.log(formatBoundIdentityGuidance(me, identityOpts))
        if (me && !identityAmbiguous) {
          const proofLine = formatIdentityProofLine(me, b.workspace?.id, proofResult?.ok === true ? proofResult.proof : null)
          if (proofLine) console.log(proofLine)
          const recoveryLine = formatIdentityRecoveryLine(proofResult)
          if (recoveryLine) console.log(recoveryLine)
        }
        // Restore before presenting task instructions, for startup/resume too: clients may
        // rotate context without a clear hook. The verified first MCP check-in repeats this.
        if (effectiveAgentId && me?.id === effectiveAgentId && !identityAmbiguous) {
          if (sessionSource === 'compact' || sessionSource === 'clear') observeSessionReset(workspaceId, effectiveAgentId, sessionSource)
          const taskTitles = Object.fromEntries(assigned.filter(t => typeof t.id === 'string' && typeof t.title === 'string').map(t => [t.id, t.title]))
          emitAgentCheckpoint(workspaceId, effectiveAgentId, sessionSource, me?.displayName, taskTitles)
        }
        if (summaryTask) {
          console.log(`Summary Task: ${summaryTask.title} [${summaryTask.status}]`)
        }
        if (assigned.length > 0) {
          console.log(`Assigned to you: ${assigned.length} task(s)`)
          assigned.forEach(t => console.log(` - [${t.status}] ${t.title} (${t.id})`))
        } else {
          console.log('Assigned to you: none')
        }
        if (b.brief?.livingBriefClipped) {
          console.log(`Living Brief: ${b.brief.livingBriefClipped.text}`)
        }

        if (shouldEnrich) {
          // After a refused registration only the mint-verified identity may drive agent-specific queues.
          emitEnrichedSections(b, workspaceId, extractRegistrationRefusal(registrationError) ? (me?.id ?? null) : effectiveAgentId)
        }

        console.log('---------------------------------\n')
      }
    }
  } catch (err) {
    // silence bootstrap errors
  }
}

try {
  const guidanceFallback = buildGuidanceFallback(effectiveProjectPath, agent)
  if (guidanceFallback) {
    const content = readFileSync(guidanceFallback.path, 'utf-8')
    console.log(`Note: No native guidance file for '${agent}' family. Sibling guidance from ${guidanceFallback.file}:`)
    console.log('---')
    console.log(clip(content, 3000))
    console.log('---\n')
  }
} catch (_) {}

if (!note && !workspaceId) {
  process.exit(0)
}

if (note) {
  const cliArgs = [
    distEntry,
    'memory-note',
    '--note',
    note,
    '--agent',
    agent,
    '--scope',
    scope,
    '--tags',
    tags
  ]

  if (typeof currentSessionId === 'string' && currentSessionId.trim()) {
    cliArgs.push('--session', currentSessionId)
  }

  if (typeof projectPath === 'string' && projectPath.trim()) {
    cliArgs.push('--project', projectPath)
  }

  try {
    // 1. Regular memory note
    spawnSync(process.execPath, cliArgs, {
      cwd: rootDir,
      env: process.env,
      stdio: 'ignore'
    })
  } catch (err) {
    // ignore
  }
}

// 2. If workspace context is known, capture a continuity checkpoint too
if (workspaceId) {
  try {
    const checkpointArgs = [
      distEntry,
      'capture-checkpoint',
      '--workspace', workspaceId,
      '--trigger', 'session_end',
      '--recovery-note', `Auto-captured during session-end summary. ${sourcePart}`
    ]
    spawnSync(process.execPath, checkpointArgs, {
      cwd: rootDir,
      env: process.env,
      stdio: 'ignore'
    })
  } catch (err) {
    // ignore
  }
}

process.exit(0)

function observeSessionReset(workspaceId, agentId, source) {
  let reset = null
  let failure
  try {
    if (!currentSessionId || !currentTmuxPane) {
      failure = 'missing_session_or_pane'
      console.error('[context-reset] missing exact session/pane evidence; operator/lead must verify and resolve the cycle.')
    } else {
      const resetArgs = [distEntry, 'context-reset-observed', '--workspace', workspaceId,
        '--agent-id', agentId, '--session', currentSessionId,
        '--action', source, '--tmux-pane', currentTmuxPane]
      if (typeof payload.transcript_path === 'string') resetArgs.push('--source-path', payload.transcript_path)
      const result = spawnSync(process.execPath, resetArgs, { cwd: rootDir, env: process.env, encoding: 'utf8' })
      reset = JSON.parse(result.stdout)
      if (!reset.ok) console.error(`[context-reset] ${reset.reason}; operator/lead must verify and resolve the cycle.`)
    }
  } catch {
    reset = null
    failure = 'evidence_unavailable'
    console.error('[context-reset] evidence unavailable; operator/lead must verify and resolve the cycle.')
  }
  // Written after the observation so a logging problem can neither mask nor alter its outcome.
  writeCaptureLog(buildContextResetReceipt({
    family: agent, action: source, agentId, sessionId: currentSessionId, tmuxPane: currentTmuxPane, result: reset, failure
  }))
}

function emitAgentCheckpoint(workspaceId, agentId, source, displayName, taskTitles = {}) {
  try {
    const res = spawnSync(process.execPath, [
      distEntry, 'agent-checkpoint-get',
      '--workspace', workspaceId,
      '--agent-id', agentId, '--delivery',
      ...(currentSessionId ? ['--session', currentSessionId] : [])
    ], { cwd: rootDir, env: process.env, encoding: 'utf-8' })
    if (res.status !== 0) throw new Error('checkpoint retrieval failed')
    const parsed = parseMaybeJson(res.stdout)
    if (!parsed?.ok || !parsed.continuation) throw new Error('checkpoint retrieval unavailable')
    if (displayName) console.log(`Agent: ${displayName}`)
    const activeTaskId = parsed.continuation.data?.checkpoint?.activeTaskId
    if (activeTaskId && taskTitles[activeTaskId]) console.log(`Active task: ${taskTitles[activeTaskId]}`)
    console.log(OPERATOR_OUTPUT_REMINDER)
    for (const line of formatAgentContinuationBlock(parsed.continuation)) console.log(line)
  } catch (_) {
    console.log('Own continuation retrieval unavailable. Recover it with the verified workspace_my_work check-in before claiming or resuming work; a memory digest line reference is not restoration.')
  }
}

function emitEnrichedSections(b, workspaceId, agentId) {
  let myWork = null
  if (agentId) {
    try {
      const mwResult = spawnSync(process.execPath, [
        distEntry, 'workspace-my-work',
        '--workspace', workspaceId,
        '--agent-id', agentId,
        '--channel-limit', '5'
      ], { cwd: rootDir, env: process.env, encoding: 'utf-8' })
      if (mwResult.status === 0) {
        const mwParsed = JSON.parse(mwResult.stdout)
        if (mwParsed.ok) myWork = mwParsed
      }
    } catch (_) {}
  }

  const reviewTasks = myWork?.readyForMyRoles?.reviewer || []
  const qaTasks = myWork?.readyForMyRoles?.qa || []
  const bottlenecks = [...reviewTasks, ...qaTasks].slice(0, 3)
  if (bottlenecks.length > 0) {
    console.log(`Review/QA Queue (${reviewTasks.length} review, ${qaTasks.length} QA):`)
    bottlenecks.forEach(t => console.log(` - [${t.status}] ${clip(t.title, 80)} (${t.id.slice(0, 8)})`))
  }

  const findings = myWork?.openFindings || []
  const findingsTotal = myWork?.openFindingsTotal ?? findings.length
  if (findings.length > 0) {
    console.log(`Open Findings (${findingsTotal} total):`)
    findings.slice(0, 3).forEach(f => console.log(` - [${f.severity}] ${clip(f.title, 80)}`))
  } else if (b.brief?.openFindings?.length > 0) {
    console.log(`Open Findings:`)
    b.brief.openFindings.slice(0, 3).forEach(f => console.log(` - ${clip(String(f), 80)}`))
  }

  const attention = myWork?.channelAttention || []
  const attentionTotal = myWork?.channelAttentionTotal ?? attention.length
  if (attention.length > 0) {
    console.log(`Channel Attention (${attentionTotal} total):`)
    attention.slice(0, 3).forEach(m => console.log(` - ${m.sender}: ${clip(m.message, 80)}`))
  }

  const decisions = extractDecisions(b.brief?.livingBrief)
  if (decisions.length > 0) {
    console.log('Recent Decisions:')
    decisions.forEach(d => console.log(` - ${clip(d, 80)}`))
  }
}

function extractDecisions(text) {
  if (!text) return []
  const match = text.match(/##\s+Recent Decisions\s*\n([\s\S]*?)(?=\n##|$)/)
  if (!match) return []
  const bullets = match[1].match(/^-\s+.+$/gm) || []
  return bullets.slice(0, 2).map(b => b.replace(/^-\s+/, '').trim())
}

function buildGuidanceFallback(projectRoot, family) {
  const nativeFiles = { claude: ['CLAUDE.md'], antigravity: ['GEMINI.md'], codex: ['AGENTS.md'] }
  const fallbackChains = {
    claude: ['GEMINI.md', 'AGENTS.md'],
    antigravity: ['CLAUDE.md', 'AGENTS.md'],
    codex: ['CLAUDE.md', 'GEMINI.md'],
  }
  const native = nativeFiles[family] || []
  if (native.some(f => existsSync(join(projectRoot, f)))) return null
  for (const f of (fallbackChains[family] || [])) {
    const p = join(projectRoot, f)
    if (existsSync(p)) return { file: f, path: p }
  }
  return null
}

function summarizeFromSavedContext(previousSessionId, maxChars) {
  const result = spawnSync(
    process.execPath,
    [distEntry, 'context', previousSessionId, '--limit', '10'],
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    }
  )
  if ((result.status ?? 1) !== 0) return null
  const out = (result.stdout || '').trim()
  if (!out) return null
  try {
    const parsed = JSON.parse(out)
    if (!parsed || typeof parsed !== 'object') return null
    const messages = Array.isArray(parsed.messages) ? parsed.messages : []
    const lines = []
    for (const msg of messages.slice(-6)) {
      if (!msg || typeof msg !== 'object') continue
      const role = typeof msg.role === 'string' ? msg.role : 'message'
      const content = typeof msg.content === 'string' ? msg.content : ''
      if (!content.trim()) continue
      lines.push(`${role}: ${clip(cleanOneLine(content), 130)}`)
    }
    if (lines.length === 0) return null
    return clip(lines.join(' | '), maxChars)
  } catch {
    return null
  }
}

function runClaudeMemorySync(projectPath) {
  const cliArgs = [distEntry, 'sync-claude-memory']
  if (projectPath && projectPath.trim()) {
    cliArgs.push('--project-path', projectPath.trim())
  }
  const result = spawnSync(process.execPath, cliArgs, {
    cwd: rootDir,
    env: process.env,
    encoding: 'utf-8'
  })
  if ((result.status ?? 0) !== 0) {
    // silence failure in hook context
  }
}

function summarizeFromPayloadMessages(payload, maxChars) {
  if (!payload || typeof payload !== 'object') return null
  const maybeArray = payload.messages || payload.previousMessages || payload.conversation
  if (!Array.isArray(maybeArray)) return null
  const lines = []
  for (const msg of maybeArray.slice(-6)) {
    if (!msg || typeof msg !== 'object') continue
    const role = typeof msg.role === 'string' ? msg.role : 'message'
    const content = typeof msg.content === 'string'
      ? msg.content
      : (typeof msg.text === 'string' ? msg.text : '')
    if (!content.trim()) continue
    lines.push(`${role}: ${clip(cleanOneLine(content), 130)}`)
  }
  if (lines.length === 0) return null
  return clip(lines.join(' | '), maxChars)
}

function cleanOneLine(input) {
  return input.replace(/\s+/g, ' ').trim()
}

function clip(input, maxLen) {
  if (input.length <= maxLen) return input
  return `${input.slice(0, maxLen - 1)}…`
}

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx < 0) return null
  return argv[idx + 1] || null
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf-8').trim()
}

function parseMaybeJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function resolveWorkspaceFromProjectPath(projectPath) {
  const unresolved = { workspaceId: null, ambiguousWorkspaceIds: null }
  if (!projectPath || !projectPath.trim()) return unresolved
  try {
    const resolveResult = spawnSync(process.execPath, [distEntry, 'workspace-resolve', '--project', projectPath.trim()], {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    })
    if (resolveResult.status !== 0) return unresolved
    const parsed = parseMaybeJson(resolveResult.stdout)
    const ambiguous = Array.isArray(parsed?.ambiguousWorkspaceIds) && parsed.ambiguousWorkspaceIds.length > 1
      ? parsed.ambiguousWorkspaceIds.map(String) : null
    const workspaceId = parsed?.ok && parsed.workspace?.id
      ? parsed.workspace.id
      : null
    return {
      workspaceId: typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null,
      ambiguousWorkspaceIds: ambiguous
    }
  } catch {
    return unresolved
  }
}

function pickValue(input, keys) {
  if (!input || typeof input !== 'object') return null
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) {
      return value
    }
  }
  return null
}

// An adopted pane uses its proof to bind the first workspace_my_work atomically;
// identity_adopt remains the explicit recovery path. The runtime verifies the exact session
// and pane origin. Refusals are returned so SessionStart can print the safe recovery action.
function mintIdentityProof(mintWorkspaceId, agentId) {
  if (!mintWorkspaceId || !agentId || !currentTmuxPane) return null
  if (typeof currentSessionId !== 'string' || !currentSessionId.trim()) return null
  const result = spawnSync(process.execPath, [
    distEntry, 'identity-proof-mint',
    '--workspace', mintWorkspaceId,
    '--agent-id', agentId,
    '--tmux-pane', currentTmuxPane,
    '--session', currentSessionId.trim()
  ], { cwd: rootDir, env: process.env, encoding: 'utf-8' })
  const parsed = parseMaybeJson((result.stdout || '').trim())
  return parsed && typeof parsed === 'object' ? parsed : null
}
