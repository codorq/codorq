import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = new URL('..', import.meta.url).pathname
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')

test('shipped family and role guidance matches Git and non-Git QA transitions', () => {
  // The destination rule is family-agnostic, so the canonical contract every family loads states it
  // once; three family copies were the duplication task 8a2bba59 removed.
  const canonical = read('templates/skills/codorq/SKILL.md')
  assert.match(canonical, /`non_git` → `done` needs independent or explicitly authorized current-round PASS (?:\+ accepted|plus an accepted) same-task result/)
  assert.match(canonical, /Git → `tested` → target integration (?:\+|and) selected delivery gates → `done`/)
  assert.match(canonical, /`RECIPIENT_GUIDE\.md`/)
  const recipient = read('templates/skills/codorq/RECIPIENT_GUIDE.md')
  assert.match(recipient, /passing Git task moves to `tested`; the lead owns integration and `done` closure/)
  assert.match(recipient, /explicitly `non_git` task with an accepted same-task result can move directly to `done`/)
  assert.match(recipient, /Do not\s+skip review or QA/)
  for (const family of ['codex', 'claude', 'antigravity']) {
    const content = read(`templates/skills/codorq-${family}/SKILL.md`)
    assert.match(content, /canonical bootstrap contract/, `codorq-${family} must defer to the canonical contract`)
    assert.doesNotMatch(content, /## Task Completion Destination/, `codorq-${family} must not restate the canonical destination rule`)
  }

  for (const doc of ['docs/agents/AGENT_GUIDELINES.md', 'docs/agents/MULTI_AGENT_PLAN_EXECUTION.md']) {
    const content = read(doc)
    assert.match(content, /qa_in_progress -> qa_failed \| tested \| done \| cancelled/)
    assert.match(content, /tested -> done \| in_progress \| cancelled/)
    assert.match(content, /done` only for non-Git work with an accepted same-task result/)
    assert.match(content, /valid reviewer move to `ready_for_qa` stamps the reviewed Git candidate|automatically snapshots that candidate as runtime-owned `reviewedCandidate`/)
  }
})

test('review, QA, and MCP guidance keeps candidate snapshots runtime-owned and gives a recovery action', () => {
  const reviewer = read('templates/skills/codorq-reviewer/SKILL.md')
  assert.match(reviewer, /automatically snapshots .* as `metadata\.reviewedCandidate`/)
  assert.match(reviewer, /Do not send that runtime-owned field/)

  const qa = read('templates/skills/codorq-qa/SKILL.md')
  assert.match(qa, /Git work; the runtime writes `metadata\.acceptedCandidate` for that accepted candidate/)
  assert.match(qa, /nonGitResultRef` names an accepted result for this task; the runtime validates the reference and does not write `acceptedCandidate`/)
  assert.match(qa, /remove it, verify the current QA result and candidate with `task_get`, then retry/)

  const mcp = read('templates/skills/codorq-mcp/SKILL.md')
  assert.match(mcp, /Git work moves to `tested` and the runtime writes `metadata\.acceptedCandidate`/)
  assert.match(mcp, /accepted same-task `nonGitResultRef`; the runtime validates that reference and does not create `acceptedCandidate`/)
  assert.match(mcp, /Never include either snapshot in `task_update` metadata/)
  assert.match(mcp, /remove that key and retry the valid stage transition/)

  const tool = read('src/mcp/server.ts')
  assert.match(tool, /Runtime-owned metadata such as reviewedCandidate and acceptedCandidate cannot be supplied by callers/)
  assert.match(tool, /If refused for a caller-written snapshot, remove that key and retry the valid stage transition/)

  const guards = read('src/core/delivery-guards.ts')
  assert.match(guards, /metadata\.reviewedCandidate is written by the runtime .*Remove it from metadata and retry task_update\(status: 'ready_for_qa'\)/)
  assert.match(guards, /metadata\.acceptedCandidate is written by the runtime .*Remove it from metadata, record qa_result_add/)
})
