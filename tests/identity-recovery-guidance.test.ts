import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildWorkspaceStartupPrompt } from '../web/src/utils.js'

const repoRoot = new URL('..', import.meta.url).pathname
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')

// The generated family rules are template literals inside the CLI entry point, which cannot be
// imported without running it, so the contract is checked against the builder's source text.
function builderSource(name: string): string {
  const source = read('src/index.ts')
  const start = source.indexOf(`function ${name}(): string {`)
  assert.notEqual(start, -1, `missing builder ${name}`)
  const end = source.indexOf('\nfunction ', start + 1)
  return source.slice(start, end === -1 ? undefined : end)
}

// After an MCP reconnect the transport is unbound and agent_register/session_start for the pane's
// own identity are refused with agent_attach_refused, so guidance that prescribes re-registering
// on every c either fails or mints a duplicate identity (task 91daf5b9).
test('shipped guidance atomically binds fresh Claude and recovers other pane identities without blind re-registration', () => {
  const canonical = read('templates/skills/codorq/SKILL.md')
  const mcp = read('templates/skills/codorq-mcp/SKILL.md')
  const antigravity = read('templates/skills/codorq-antigravity/SKILL.md')

  assert.match(canonical, /fresh Claude sessions? binds? (?:its )?pane identity atomically[^.]*`workspace_my_work`/i)
  assert.match(canonical, /trusted in-pane `identity-proof-mint` then single-use `identity_adopt`/)
  assert.match(canonical, /Public IDs(?: alone)?\s+cannot authorize\s+(?:`session_start` )?rebinding/)
  assert.match(canonical, /never (?:pass )?literal `\$\{TMUX_PANE\}`/)
  assert.match(canonical, /After `\/clear`,[^.]*`agent_attach_refused`[^.]*hook proof[^.]*`identity_adopt`, not a new register/)
  assert.doesNotMatch(canonical, /returns `\{ok: false\}`, re-register/)

  assert.doesNotMatch(mcp, /on every `c`[^.]*re-register/)
  assert.doesNotMatch(mcp, /re-register to \(re\)establish the binding/)
  assert.doesNotMatch(mcp, /The pane-binding `agent_register` above is the one exception/)
  assert.match(mcp, /Do not re-register on `c` to refresh it/)
  assert.match(mcp, /transport A[^.]*reconnects as B[^.]*trusted in-pane `identity-proof-mint` then single-use `identity_adopt`/)
  assert.match(mcp, /Authenticated adoption revokes A/)
  assert.match(mcp, /Plain `c` is also the onboarding entry after `\/clear`/)
  assert.match(mcp, /run `identity-proof-mint` from the current pane, adopt when it issues a proof/)
  assert.match(mcp, /only when proof minting explicitly returns `identity_continuity_unrecoverable`, and exactly once/)
  assert.doesNotMatch(mcp, /reconnect\), then `agent_register`/)

  // A numbered checklist ending in "Call agent_register" reads as the routine tmux check-in
  // procedure unless it is scoped to a first registration (finding 4159723e).
  const bindingStart = mcp.indexOf('## Terminal Pane Binding')
  const binding = mcp.slice(bindingStart, mcp.indexOf('\n## ', bindingStart + 1))
  const qualifier = binding.indexOf('First registration only (no pane-bound identity')
  assert.notEqual(qualifier, -1, 'the pane-binding checklist must be scoped to first registration')
  for (const match of binding.matchAll(/Call `agent_register`/g)) {
    assert.ok(match.index! > qualifier, 'every agent_register step must sit under the first-registration scope')
  }
  assert.doesNotMatch(binding, /Skip only when there is no `TMUX` env/)

  assert.doesNotMatch(antigravity, /During MCP recovery, re-register/)
  const wake = antigravity.slice(antigravity.indexOf('## Wake / `c`'))
  assert.match(wake, /Unbound\/refused own identity: run `identity-proof-mint`[\s\S]*Only explicit `identity_continuity_unrecoverable` permits one `agent_register`/)
})

test('generated Claude and Antigravity rules describe c as the sweep and the explicit re-onboarding entry', () => {
  for (const name of ['buildClaudeGuidance', 'buildAntigravityGuidanceBlock']) {
    const source = builderSource(name)
    assert.doesNotMatch(source, /Do not treat \\`c\\` as (?:a )?startup or recovery/, `${name}: must not forbid c recovery`)
    assert.match(source, /\\`c\\` is the normal execution sweep in a live session/, name)
    assert.match(source, /re-onboarding entry after \\`\/clear\\`/, name)
    assert.match(source, /only \\`identity_continuity_unrecoverable\\` permits exactly one replacement registration/, name)
    assert.match(source, /Never re-register on a routine \\`c\\`/, name)
  }
  const claude = builderSource('buildClaudeGuidance')
  assert.doesNotMatch(claude, /re-register with \\`agent_register\\` if runtime identity is missing or stale/)
  assert.match(claude, /Identity Recovery:/)
  assert.match(claude, /pass its \\`Identity Proof:\\` as \\`identityProof\\` on the first \\`workspace_my_work\\`/)
  assert.match(claude, /without a hook proof, use trusted in-pane \\`identity-proof-mint\\` then single-use \\`identity_adopt\\`/)
  assert.match(claude, /never literal \\`\\\$\{TMUX_PANE\}\\`/)
})

test('shipped and generated guidance never authenticates reconnects with public session and pane identifiers alone', () => {
  for (const text of [read('templates/skills/codorq/SKILL.md'), read('templates/skills/codorq-mcp/SKILL.md'), builderSource('buildClaudeGuidance'), builderSource('buildAntigravityGuidanceBlock')]) {
    assert.match(text, /identity-proof-mint/)
    assert.match(text, /single-use/)
    assert.match(text, /Public [\s\S]*?cannot authorize|public IDs.*cannot authorize/)
    assert.doesNotMatch(text, /session_start[^.\n]*may replace A|transport through `session_start`|proofless client reconnect retries|proof, retry/)
  }
})

test('web startup prompt adopts an already bound identity before registering', () => {
  const prompt = buildWorkspaceStartupPrompt('ws-1', 'Workspace', 'dev', 'ws-1-dev-slot')
  assert.match(prompt, /adopt it with identity_adopt instead of registering again/)
  assert.match(prompt, /register only when the pane has no bound identity/)
  assert.doesNotMatch(prompt, /Register your live terminal session in Codorq/)
})

test('lead failover is limited to a missing lead and identity recovery never takes a stale lock', () => {
  const lead = read('templates/skills/codorq-lead/SKILL.md')
  const family = read('docs/agents/FAMILY_GUIDELINES.md')

  assert.doesNotMatch(lead, /or a genuine `stale_locked`\/`missing` state/)
  assert.doesNotMatch(lead, /If `stale_locked`: `workspace_clear_lead`, then `workspace_claim_lead`/)
  assert.match(lead, /allowed only when `leadState` is `missing`/)
  assert.match(lead, /Rebind your own identity with `identity_adopt`/)
  assert.match(lead, /a `stale_locked` lock needs the operator's authorization before `workspace_clear_lead`/)

  assert.doesNotMatch(family, /failover is required for continuity/)
  assert.match(family, /only\* when `leadState` is `missing` and the operator explicitly instructed it/)
})

test('commit discipline requires the task commit before ready_for_review', () => {
  const canonical = read('templates/skills/codorq/SKILL.md')
  const lead = read('templates/skills/codorq-lead/SKILL.md')

  assert.match(canonical, /commit \(before `ready_for_review`\)/)
  assert.doesNotMatch(lead, /## Commit Policy After Review/)
  assert.doesNotMatch(lead, /moves to `ready_for_qa`, create a dedicated commit/)
  assert.match(lead, /The implementer commits on the task branch before `ready_for_review`/)
  assert.match(lead, /A review pass adds no new commit/)
})

test('new-workspace wording never permits duplicate or no-pane registration in an occupied pane', () => {
  const mcp = read('templates/skills/codorq-mcp/SKILL.md')
  const cheatsheet = read('docs/user/TMUX_OPERATOR_CHEATSHEET.md')
  const guidelines = read('docs/agents/AGENT_GUIDELINES.md')
  const normalize = (value: string) => value.replace(/\s+/g, ' ')

  assert.doesNotMatch(mcp, /`agent_register` only with no pane-bound identity, an expired unreclaimable one, or a new workspace\./)
  assert.match(mcp, /\*\*never\*\* in an occupied pane for a different workspace/)
  assert.match(mcp, /genuinely fresh non-terminal MCP-only launch/)
  assert.match(mcp, /never an unbound reconnect or missing pane hint/)
  assert.match(mcp, /A different workspace never permits dropping `primaryPaneId`, duplicate registration, foreign adoption, or wrong-scope role edits/)
  assert.match(mcp, /authenticates MCP; wake requires verified pane ownership/)
  assert.match(mcp, /\(\.\.\/\.\.\/\.\.\/docs\/agents\/AGENT_GUIDELINES\.md#one-live-session-per-agent-id\)/)
  assert.doesNotMatch(mcp, /\(\.\.\/\.\.\/docs\/agents\/AGENT_GUIDELINES\.md/)
  assert.match(mcp, /in repo, or `docs\/agents\/AGENT_GUIDELINES\.md#one-live-session-per-agent-id` when installed/)
  assert.match(normalize(mcp), /Dead-incumbent takeover .* requires proven exit, never live migration or unregister loops\./)

  assert.match(guidelines, /^## One Live Session Per Agent Id$/m)
  assert.match(cheatsheet, /\(\.\.\/agents\/AGENT_GUIDELINES\.md#one-live-session-per-agent-id\)/)
  assert.match(
    normalize(cheatsheet),
    /two-step operator-approved exact-session takeover \(`session-takeover-request` → Cockpit approval → `session-takeover`\) documented in \[One Live Session Per Agent Id\]\(\.\.\/agents\/AGENT_GUIDELINES\.md#one-live-session-per-agent-id\)/
  )
  assert.match(
    normalize(cheatsheet),
    /Dead-incumbent same-identity takeover requires the incumbent process to be provably gone and is \*\*not\*\* a live cross-workspace migration mechanism; never run unregister\/register loops or drop pane evidence to force a different workspace\./
  )
})
