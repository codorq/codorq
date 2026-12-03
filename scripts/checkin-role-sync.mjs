#!/usr/bin/env node
// Applies a role the operator named in a check-in to the identity this pane is already bound to.
//
// The SessionStart hook registers an identity before the prompt exists, so it cannot see
// `c - kot reviewer` and registers the default `dev`. By the time the agent reads the instruction
// the roster already says implementer, and the agent's own correction is a second write that may
// never come. This runs on UserPromptSubmit, which is the first boundary that can see both the
// prompt and the bound identity, and closes the gap before the agent's turn begins (task 0e4b4de3).
//
// It acts only on an initial operator role declaration. The parser ignores role words in
// free prose; runtime deliveries carry codorq-wake: and never rewrite the roster.
// Reject unrelated prompts before spawning the parser.
//
// Best-effort otherwise: an unresolvable identity, a missing build, or a failed update leaves the
// identity exactly as it was. The one case that is never silent is a check-in that DID name a role
// and could not be applied, because silence there hides that the fix did not happen.

import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { resolveAgentId } from './lib/resolve-agent-id.mjs'
import { resolveCurrentTmuxPane } from './lib/current-tmux-pane.mjs'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const distEntry = process.env.CODORQ_CHECKIN_ROLE_SYNC_DIST || join(rootDir, 'dist', 'index.js')

// Kept in step with CHECK_IN_PREFIX in src/agents/onboarding.ts; the parser applies the same rule
// again, so a drift here cannot make the hook act on something the parser would refuse.
const CHECK_IN_PREFIX = /^\s*c(?=$|[\s,:;.\-–—])/i

const args = process.argv.slice(2)
const readFlag = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

const family = readFlag('--agent') || process.env.MEMORY_START_AGENT || 'claude'

function readPayload() {
  try {
    const raw = readFileSync(0, 'utf-8')
    return raw.trim() ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

/** The prompt text, under whichever key the harness used. */
function readPromptText(payload) {
  for (const key of ['prompt', 'user_prompt', 'userPrompt', 'message', 'text']) {
    const value = payload?.[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

function runDistJson(argv) {
  const result = spawnSync(process.execPath, [distEntry, ...argv], {
    cwd: rootDir,
    env: process.env,
    encoding: 'utf-8'
  })
  if ((result?.status ?? 1) !== 0) return null
  try {
    return JSON.parse((result.stdout || '').trim())
  } catch {
    return null
  }
}

/**
 * The identity to correct.
 *
 * `CODORQ_AGENT_ID` is the launch environment, and a pane that warm-reclaimed carries the RETIRED id
 * there: updating that id fails and the live identity silently stays `dev` (finding 30d32c48). Live
 * pane evidence is therefore asked first, exactly as session-channel-presence.mjs does, and the env
 * is the fallback for a pane tmux cannot resolve.
 */
function resolveTargetAgentId(workspaceId, sessionId) {
  const tmuxPane = resolveCurrentTmuxPane({ spawnSync })
  if (tmuxPane && workspaceId) {
    const resolved = runDistJson([
      'pane-agent-resolve',
      '--workspace', workspaceId,
      '--family', family,
      '--tmux-pane', tmuxPane
    ])
    if (resolved?.ok === true && typeof resolved.agentId === 'string' && resolved.agentId.trim()) {
      return resolved.agentId.trim()
    }
  }
  return resolveAgentId(process.env.CODORQ_AGENT_ID, family, workspaceId, sessionId)
}

function main() {
  const payload = readPayload()
  const prompt = readPromptText(payload)
  // Cheapest possible rejection: no spawn, no file read, for every prompt that is not a check-in.
  if (!prompt || (!CHECK_IN_PREFIX.test(prompt) && !/^\s*CODORQ_AGENT_ROLES\s*=/i.test(prompt))) return
  if (!existsSync(distEntry)) return

  const parsed = runDistJson(['checkin-role-parse', '--text', prompt, '--require-checkin-prefix'])
  if (!parsed?.ok || !Array.isArray(parsed.roles) || parsed.roles.length === 0) return

  // Granting `lead` is an authority decision, and this path is automatic rather than typed at a
  // command line. It is refused here and left to the lead; the operator can still grant it
  // deliberately through agent_update or the CLI.
  const roles = parsed.roles.filter((role) => role !== 'lead')
  if (roles.length === 0) {
    console.log('[codorq] check-in named only the lead role; this hook does not grant lead. Ask the lead to assign it.')
    return
  }

  const workspaceId = process.env.CODORQ_WORKSPACE_ID
  const sessionId = payload?.session_id || payload?.sessionId || process.env.CODORQ_SESSION_ID
  const agentId = resolveTargetAgentId(workspaceId, sessionId)
  const requested = roles.join(',')
  if (!agentId) {
    console.log(`[codorq] check-in named role(s) ${requested} but this pane's identity could not be resolved; apply them yourself with agent_update.`)
    return
  }

  const updated = runDistJson(['agent-update', '--id', agentId, '--roles', requested])
  if (!updated?.ok) {
    // Never silent: a check-in that named a role and did not get it must say so, or the agent
    // believes the roster agrees when it does not.
    console.log(`[codorq] check-in named role(s) ${requested} but updating ${agentId} failed; apply them yourself with agent_update.`)
    return
  }
  if (updated.changed !== true) return

  const applied = Array.isArray(updated.roles) ? updated.roles.join(', ') : requested
  // Printed because UserPromptSubmit stdout reaches the model's context: the agent must know its
  // roster row already says this, so it does not issue a redundant correcting write.
  console.log(`[codorq] check-in named role(s) ${requested}; ${agentId} now registered as ${applied}.`)
}

main()
