import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = new URL('..', import.meta.url).pathname
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')

test('Agent guidelines forbid routing non-executable tasks as actionable work', () => {
  const content = read('docs/agents/AGENT_GUIDELINES.md')
  assert.match(
    content,
    /Do not assign a task to an agent as actionable work while it is still `draft`, has `executionReady=false`, or has `requiredRoles` that the target agent cannot satisfy/,
    'AGENT_GUIDELINES.md must forbid assigning draft / executionReady=false / role-mismatched tasks as actionable work'
  )
  assert.match(
    content,
    /Non-executable draft planning artifacts must remain distinct from actionable tasks/,
    'AGENT_GUIDELINES.md must distinguish non-executable draft artifacts from actionable tasks'
  )
})

test('Agent guidelines describe the assigned-but-non-executable failure mode', () => {
  const content = read('docs/agents/AGENT_GUIDELINES.md')
  assert.match(
    content,
    /the worker should not start it/,
    'AGENT_GUIDELINES.md troubleshooting note must tell the worker not to start a draft / role-mismatched assignment'
  )
  assert.match(content, /treat it as a routing error/, 'troubleshooting note must name the routing-error failure mode')
  assert.match(content, /the lead must fix the routing/, 'troubleshooting note must put the fix on the lead')
})

test('Lead skill requires making work executable before direct assignment', () => {
  const content = read('templates/skills/codorq-lead/SKILL.md')
  assert.match(
    content,
    /non-executable planning placeholders in `draft`\. Never assign a placeholder as actionable work/,
    'lead skill must keep non-executable placeholders in draft'
  )
  assert.match(
    content,
    /Before a direct assignment, use the correct executable stage \(`ready`, `ready_for_review`, or `ready_for_qa`\)/,
    'lead skill must preserve implementation, review and QA stages before direct assignment'
  )
  assert.match(content, /open the summary gate/, 'lead skill must open the applicable summary gate')
  assert.match(
    content,
    /set `executionReady=true` when the active summary gate uses it/,
    'lead skill must retain conditional execution readiness before direct assignment'
  )
  assert.match(
    content,
    /align `requiredRoles` with the target agent/,
    'lead skill must require requiredRoles to align with the target agent'
  )
  assert.match(
    content,
    /Never turn review or QA into generic `ready` to force dispatch/,
    'lead skill must not demote a review or QA handoff to generic implementation readiness'
  )
})

test('Worker skill tells the worker not to start a mis-routed assignment', () => {
  const content = read('templates/skills/codorq-worker/SKILL.md')
  assert.match(
    content,
    /A `draft` task or one with incompatible `requiredRoles` is a routing error — do not start it/,
    'worker skill must instruct workers not to start draft / role-mismatched assignments'
  )
})
