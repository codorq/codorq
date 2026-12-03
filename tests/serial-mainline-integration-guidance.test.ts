import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = new URL('..', import.meta.url).pathname
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')

test('Lead skill states the serial batch mainline integration lane', () => {
  const content = read('templates/skills/codorq-lead/SKILL.md')
  assert.match(
    content,
    /QA PASS on Git work is `tested`, not delivered; only you close it `done`/,
    'lead skill must state that QA pass alone is not delivery completion and the lead owns done'
  )
  assert.match(
    content,
    /never the operator's shared\/dirty checkout/,
    'lead skill must forbid integrating onto the shared operator checkout'
  )
  assert.match(
    content,
    /Integrate all compatible reviewed and QA-accepted candidates as one batch, serially in one clean dedicated integration worktree/,
    'lead skill must integrate accepted candidates serially, as one batch, in one clean integration worktree'
  )
  assert.match(content, /keep each task's commits/, 'lead skill must keep per-task provenance inside the batch')
  assert.match(content, /serial does not mean one CI per leaf/, 'lead skill must not turn the serial lane into one CI per leaf')
  assert.doesNotMatch(content, /one accepted candidate at a time/, 'lead skill must not keep the one-candidate gate')
})

test('Role guides give the lead the same serial mainline integration duty', () => {
  const content = read('docs/agents/ROLE_GUIDES.md')
  assert.match(
    content,
    /run mainline integration as a serial batch lane/,
    'ROLE_GUIDES.md Lead section must state the serial integration lane duty'
  )
  assert.match(
    content,
    /keeping each task's commits and provenance/,
    'ROLE_GUIDES.md Lead section must keep per-task provenance inside the batch'
  )
  assert.match(
    content,
    /serial does not mean one CI per leaf/,
    'ROLE_GUIDES.md Lead section must not turn the serial lane into one CI per leaf'
  )
})

test('Worker skill and agent guidelines agree that QA pass is not delivery completion', () => {
  const workerSkill = read('templates/skills/codorq-worker/SKILL.md')
  assert.match(
    workerSkill,
    /Start every implementation worktree from the current canonical clean main commit/,
    'worker skill must require worktrees to start from canonical main'
  )
  assert.match(
    workerSkill,
    /QA PASS makes Git work `tested`: you or a lead-named owner claim the integration lane,\s+integrate/,
    'worker skill must state that QA pass is not delivery completion and integration is owed'
  )

  const guidelines = read('docs/agents/AGENT_GUIDELINES.md')
  assert.match(
    guidelines,
    /Reaching `ready_for_review` or passing QA is not delivery completion/,
    'AGENT_GUIDELINES.md must mirror the QA-pass-is-not-completion rule'
  )
  assert.match(
    guidelines,
    /the next task begins only from that resulting verified main commit/,
    'AGENT_GUIDELINES.md must state the next task begins from the verified promoted main commit'
  )
})

test('Shipped execution workflow docs also state that a QA-passed candidate is not delivery completion', () => {
  assert.match(
    read('docs/user/GETTING_STARTED.md'),
    /A QA-passed task is not delivery completion/,
    'GETTING_STARTED.md First Execution Loop must not end at QA pass'
  )
  assert.match(
    read('docs/agents/MULTI_AGENT_PLAN_EXECUTION.md'),
    /`done` is not delivery completion/,
    'MULTI_AGENT_PLAN_EXECUTION.md Standard Execution Flow must not end at done'
  )
  assert.match(
    read('docs/user/TOOLS_REFERENCE.md'),
    /### Mainline integration pass \(lead, after QA pass\)/,
    'TOOLS_REFERENCE.md executable recipes must include the mainline integration pass'
  )
  assert.match(
    read('README.md'),
    /QA pass is not delivery completion/,
    'README.md First Workflow must not end at review and QA'
  )
})
