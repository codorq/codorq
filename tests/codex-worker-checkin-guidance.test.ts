import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = new URL('..', import.meta.url).pathname

test('Codex worker check-in guidance uses MCP liveness, not shell sleep or pkill markers', () => {
  const files = [
    'templates/skills/codorq-codex/SKILL.md',
    'templates/skills/codorq-worker/SKILL.md'
  ]
  const combined = files
    .map((file) => readFileSync(join(repoRoot, file), 'utf8'))
    .join('\n')

  assert.doesNotMatch(combined, /\bsleep\s+600\b/)
  assert.doesNotMatch(combined, /\bpkill\b/)
  assert.match(combined, /workspace_my_work/)
  assert.match(combined, /session_(?:start|heartbeat)/)
})

test('Codex check-in guidance hydrates MCP tools before declaring Codorq unavailable', () => {
  const files = [
    'templates/skills/codorq-codex/SKILL.md',
    'templates/skills/codorq-mcp/SKILL.md',
    'docs/agents/AGENT_GUIDELINES.md',
    'docs/user/TOOLS_REFERENCE.md'
  ]
  const contents = Object.fromEntries(
    files.map((file) => [file, readFileSync(join(repoRoot, file), 'utf8')])
  )
  const combined = Object.values(contents).join('\n')

  assert.match(
    contents['templates/skills/codorq-codex/SKILL.md'],
    /If the Codorq MCP tools \(`mcp__codorq__\*`\) are initially missing/
  )
  assert.match(combined, /tool(?:-list)? hydration/)
  assert.match(combined, /retry (?:the Codorq MCP call \()?`workspace_my_work`/)
  assert.match(combined, /report (?:a clear )?tooling (?:problem|gap) and (?:stop|wait for direction)/)
  assert.match(combined, /Do not substitute `npm run dev -- c`, direct HTTP MCP calls, raw SQL, raw socket calls, or local CLI recovery/)
  assert.match(combined, /Manual first-registration prompt example: "I am acting as dev and reviewer\. Please register me with those roles in the example-workspace workspace\."/)
})

test('Codorq MCP pane-binding guidance uses process-scoped tmux pane evidence', () => {
  const content = readFileSync(join(repoRoot, 'templates/skills/codorq-mcp/SKILL.md'), 'utf8')
  const firstRegistration = content.match(/^First registration only.*$/m)?.[0]

  assert.ok(firstRegistration)
  assert.match(firstRegistration, /process pane id\*\* from native process ancestry/)
  assert.match(firstRegistration, /inherited `\$TMUX_PANE` only as a hint/)
  assert.match(firstRegistration, /Never use bare `tmux display-message -p '#\{pane_id\}'`/)
})

test('Codorq shipped guidance keeps review and QA handoffs out of generic ready', () => {
  const files = [
    'docs/agents/ROLE_GUIDES.md',
    'docs/agents/AGENT_GUIDELINES.md',
    'templates/skills/codorq/SKILL.md',
    'templates/skills/codorq-lead/SKILL.md',
    'templates/skills/codorq-reviewer/SKILL.md',
    'templates/skills/codorq-worker/SKILL.md',
    'templates/skills/codorq-qa/SKILL.md'
  ]
  const contents = Object.fromEntries(
    files.map((file) => [file, readFileSync(join(repoRoot, file), 'utf8')])
  )

  assert.match(
    contents['docs/agents/ROLE_GUIDES.md'],
    /`ready` is worker\/dev-ready backlog, not review-ready work\./
  )
  assert.match(
    contents['docs/agents/AGENT_GUIDELINES.md'],
    /reviewer-bound work must use `ready_for_review`, QA-bound work must use `ready_for_qa`/
  )
  // The rule is the same for every role, so it is stated once in the canonical contract that each
  // role skill declares as its prerequisite, rather than four times in four skill bodies.
  assert.match(
    contents['templates/skills/codorq/SKILL.md'],
    /`ready` is implementation backlog only\./
  )
  assert.match(
    contents['templates/skills/codorq/SKILL.md'],
    /never hand review-bound work back as generic `ready`/
  )
  for (const role of ['lead', 'reviewer', 'worker', 'qa']) {
    assert.match(
      contents[`templates/skills/codorq-${role}/SKILL.md`],
      /canonical bootstrap contract/,
      `codorq-${role}: must declare the canonical contract as its prerequisite`
    )
  }
})


test('Codorq shipped guidance keeps task titles primary and backend ids secondary in operator-facing output', () => {
  const files = [
    'docs/agents/ROLE_GUIDES.md',
    'docs/agents/FAMILY_GUIDELINES.md',
    'templates/skills/codorq/SKILL.md',
    'templates/skills/codorq-lead/SKILL.md',
    'templates/skills/codorq-reviewer/SKILL.md',
    'templates/skills/codorq-worker/SKILL.md',
    'templates/skills/codorq-qa/SKILL.md'
  ]
  const contents = Object.fromEntries(
    files.map((file) => [file, readFileSync(join(repoRoot, file), 'utf8')])
  )

  assert.match(
    contents['docs/agents/ROLE_GUIDES.md'],
    /Lead with the full task title and keep the task id only in parentheses or a secondary field/
  )
  assert.match(
    contents['docs/agents/FAMILY_GUIDELINES.md'],
    /my-project \| Verify deployed hooks and bound PreCompact latency\/output \(11111111\) \| cx-example-1 \[dev\] \| in_progress/
  )
  assert.match(
    contents['docs/agents/FAMILY_GUIDELINES.md'],
    /web-app \| Render embed tab type behind feature flag \(22222222\) \| cx-example-alpha \[frontend_dev\] \| ready_for_review/
  )
  // Title-first output is not role-specific, so the canonical contract owns it and each role skill
  // inherits it by declaring the contract as its prerequisite.
  assert.match(
    contents['templates/skills/codorq/SKILL.md'],
    /Lead with the task title, keeping the id in parentheses/
  )
  assert.match(
    contents['templates/skills/codorq/SKILL.md'],
    /Refer to agents by `displayName` first/
  )
  for (const role of ['lead', 'reviewer', 'worker', 'qa']) {
    assert.match(
      contents[`templates/skills/codorq-${role}/SKILL.md`],
      /canonical bootstrap contract/,
      `codorq-${role}: must declare the canonical contract as its prerequisite`
    )
  }
})

// The operator typed `c - kot docs_dev, maintenance_dev na tem codorq ws` and the agent answered
// with repository research and setup instructions instead of applying the roles it had just been
// given, leaving a default dev registration in place (task 6f9d3f6a). Explicit intent in the
// check-in line is startup data, and it is data in whatever language the operator writes it.
test('an explicit workspace/role check-in is applied to the bound pane, not researched', () => {
  const files = [
    'templates/skills/codorq-codex/SKILL.md',
    'docs/agents/AGENT_GUIDELINES.md'
  ]
  const contents = Object.fromEntries(
    files.map((file) => [file, readFileSync(join(repoRoot, file), 'utf8')])
  )
  const combined = Object.values(contents).join('\n')

  // Both phrasings of the same instruction, so a fixture cannot pass on the English one alone.
  assert.match(combined, /c - kot docs_dev, maintenance_dev na tem codorq ws/)
  assert.match(combined, /c — as docs_dev and maintenance_dev on this codorq ws/)
  assert.match(combined, /in any language|language it is written in does not change that/)

  // Roles land on the identity the pane already has.
  assert.match(contents['templates/skills/codorq-codex/SKILL.md'], /apply it to the pane-bound identity with `agent_update`, never a second `agent_register`/)
  assert.match(contents['docs/agents/AGENT_GUIDELINES.md'], /apply the named roles with `agent_update`/)
  assert.match(contents['docs/agents/AGENT_GUIDELINES.md'], /A second `agent_register` for a bound pane mints a duplicate identity/)

  // The check-in still ends in a queue refresh, in the same turn.
  assert.match(contents['templates/skills/codorq-codex/SKILL.md'], /then run `workspace_my_work` in the same turn/)
  assert.match(contents['docs/agents/AGENT_GUIDELINES.md'], /Run `workspace_my_work` in the same turn/)

  // And it is not answered with the two things that actually happened.
  assert.match(contents['templates/skills/codorq-codex/SKILL.md'], /Never reply with repository research or operator setup steps/)
  assert.match(contents['docs/agents/AGENT_GUIDELINES.md'], /Do not answer such a check-in by searching the repository, reading guidance files, or handing the operator shell\/environment instructions/)

  // A genuinely unregistered pane keeps the documented bootstrap path.
  assert.match(contents['docs/agents/AGENT_GUIDELINES.md'], /A plain `c` from an unregistered terminal is allowed to bootstrap safely/)
  assert.match(contents['docs/agents/AGENT_GUIDELINES.md'], /still follows § Plain `c` Onboarding above — that path is unchanged/)
})
